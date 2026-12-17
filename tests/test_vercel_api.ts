import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { app, invalidateServerlessModelCache } from '../api/index.ts';

// Minimal valid 128x128 PNG generator for multipart upload tests
function makeMinimalPng(width = 128, height = 128): Buffer {
  // Valid PNG signature + IHDR + minimal IDAT + IEND (dimensions parsed from IHDR)
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR length
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type RGB
  return buf;
}

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('vercel.json routes API endpoints before SPA catch-all', () => {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');
  const cfg = JSON.parse(raw) as {
    buildCommand: string;
    outputDirectory: string;
    rewrites: Array<{ source: string; destination: string }>;
  };

  assert.equal(cfg.buildCommand, 'npm run build');
  assert.equal(cfg.outputDirectory, 'dist');
  assert.ok(Array.isArray(cfg.rewrites));

  const apiRewriteIdx = cfg.rewrites.findIndex((r) => r.source === '/api/(.*)');
  const spaCatchAllIdx = cfg.rewrites.findIndex((r) => r.source === '/(.*)');
  assert.ok(apiRewriteIdx >= 0, 'Missing /api/(.*) rewrite');
  assert.ok(spaCatchAllIdx > apiRewriteIdx, 'SPA catch-all must appear after API rewrites');
  assert.equal(cfg.rewrites[cfg.rewrites.length - 1].destination, '/index.html');
});

test('serverless endpoints return honest states when DEAPI_API_KEY is unset', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  delete process.env.DEAPI_API_KEY;
  invalidateServerlessModelCache();

  const { server, baseUrl } = await startTestServer();
  try {
    // Health (both /api/health and /health)
    for (const p of ['/api/health', '/health']) {
      const res = await fetch(`${baseUrl}${p}`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as Record<string, unknown>;
      assert.equal(data.status, 'degraded');
      assert.equal(data.deapi_configured, false);
      assert.equal(data.runtime, 'vercel-serverless');
    }

    // Providers (only DeAPI, no FFmpeg on Vercel)
    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as {
      default: string;
      providers: Array<{ id: string; is_available: boolean }>;
    };
    assert.equal(provJson.default, 'deapi');
    assert.equal(provJson.providers.length, 1);
    assert.equal(provJson.providers[0].id, 'deapi');
    assert.equal(provJson.providers[0].is_available, false);

    // Models must return 503 with empty models (never fake schemas)
    const modelsRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(modelsRes.status, 503);
    const modelsJson = (await modelsRes.json()) as {
      is_live: boolean;
      source: string;
      models: unknown[];
      error: string;
    };
    assert.equal(modelsJson.is_live, false);
    assert.equal(modelsJson.source, 'unconfigured');
    assert.deepEqual(modelsJson.models, []);
    assert.match(modelsJson.error, /DEAPI_API_KEY/);

    // Presets
    const presetsRes = await fetch(`${baseUrl}/api/presets`);
    assert.equal(presetsRes.status, 200);
    const presetsJson = (await presetsRes.json()) as { presets: unknown[] };
    assert.ok(presetsJson.presets.length >= 8);
  } finally {
    server.close();
    if (prevKey !== undefined) process.env.DEAPI_API_KEY = prevKey;
    else delete process.env.DEAPI_API_KEY;
  }
});

test('serverless DeAPI end-to-end flow: models -> POST /api/jobs -> poll -> SSRF-safe video stream', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevBase = process.env.DEAPI_BASE_URL;
  const prevFetch = globalThis.fetch;

  process.env.DEAPI_API_KEY = 'sk-dp-unit-secret-key';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  invalidateServerlessModelCache();

  // Intercept outbound calls to DeAPI & CDN while allowing local 127.0.0.1 test server calls
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('http://127.0.0.1:')) {
      return prevFetch(input, init);
    }

    if (url.startsWith('https://mock-deapi.example.com/api/v2/models')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              slug: 'Ltx2_5_22B_Dist_INT8',
              name: 'LTX-2.5 22B Distilled INT8',
              status: 'standard_model',
              inference_types: ['img2video'],
              info: {
                limits: { min_width: 256, max_width: 1280, min_height: 256, max_height: 1280, dimension_multiple: 32, min_frames: 25, max_frames: 241, min_fps: 24, max_fps: 24, min_steps: 4, max_steps: 20 },
                features: { supports_steps: true, supports_guidance: false, supports_negative_prompt: true },
                defaults: { width: 768, height: 448, frames: 97, fps: 24, steps: 8 },
              },
            },
          ],
          meta: { last_page: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://mock-deapi.example.com/api/v2/videos/animations') {
      return new Response(
        JSON.stringify({ data: { request_id: 'deapi-req-001' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://mock-deapi.example.com/api/v2/jobs/deapi-req-001') {
      return new Response(
        JSON.stringify({
          data: {
            status: 'done',
            progress: 100,
            result_url: 'https://cdn.example.com/clip1.mp4',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://cdn.example.com/clip1.mp4') {
      const payload = Buffer.from('mock-vercel-mp4-stream');
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) },
      });
    }

    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Live models succeed
    const modelsRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { is_live: boolean; models: Array<{ slug: string }> };
    assert.equal(modelsJson.is_live, true);
    assert.equal(modelsJson.models[0].slug, 'Ltx2_5_22B_Dist_INT8');

    // 2. Reject tiny image (<64px) with clear 422
    const tinyForm = new FormData();
    tinyForm.append('files', new Blob([new Uint8Array(makeMinimalPng(32, 32))], { type: 'image/png' }), 'tiny.png');
    tinyForm.append('provider', 'deapi');
    const tinyRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: tinyForm });
    assert.equal(tinyRes.status, 422);

    // 3. Submit valid two-photo walkthrough
    const validForm = new FormData();
    validForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'exterior.png');
    validForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'living.png');
    validForm.append('provider', 'deapi');
    validForm.append('preset', 'exterior_reveal');
    const createRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: validForm });
    assert.equal(createRes.status, 201);
    const { job_id } = (await createRes.json()) as { job_id: string };
    assert.ok(job_id.startsWith('v1.'));
    // Secret must never appear inside job token
    assert.ok(!job_id.includes('sk-dp-unit-secret-key'));

    // 4. Tampered job token rejected with 404
    const tamperedRes = await fetch(`${baseUrl}/api/jobs/${job_id}tamper`);
    assert.equal(tamperedRes.status, 404);

    // 5. Poll job returns completed with normalized jobId, videoUrl, result_urls, and 2 clip_urls
    const pollRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job_id)}`);
    assert.equal(pollRes.status, 200);
    const jobDetail = (await pollRes.json()) as {
      id: string;
      jobId: string;
      status: string;
      videoUrl: string | null;
      thumbnailUrl: string | null;
      clip_urls: string[];
      result_urls: string[];
      per_clip_progress: Array<{ status: string; remote_request_id: string; remote_result_url: string | null }>;
    };
    assert.equal(jobDetail.status, 'completed');
    assert.equal(jobDetail.jobId, jobDetail.id);
    assert.equal(jobDetail.videoUrl, 'https://cdn.example.com/clip1.mp4');
    assert.equal(jobDetail.thumbnailUrl, null);
    assert.equal(jobDetail.clip_urls.length, 2);
    assert.deepEqual(jobDetail.result_urls, [
      'https://cdn.example.com/clip1.mp4',
      'https://cdn.example.com/clip1.mp4',
    ]);
    assert.equal(jobDetail.per_clip_progress[0].remote_request_id, 'deapi-req-001');
    assert.equal(jobDetail.per_clip_progress[0].remote_result_url, 'https://cdn.example.com/clip1.mp4');

    // 6. Stream MP4 video inline through /api/jobs/:id/video and attachment with ?download=1
    const videoRes = await fetch(`${baseUrl}${jobDetail.clip_urls[0]}`);
    assert.equal(videoRes.status, 200);
    assert.equal(videoRes.headers.get('content-type'), 'video/mp4');
    assert.match(videoRes.headers.get('content-disposition') || '', /^inline;/);
    const videoBytes = await videoRes.text();
    assert.equal(videoBytes, 'mock-vercel-mp4-stream');

    const dlRes = await fetch(`${baseUrl}${jobDetail.clip_urls[0]}&download=1`);
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
  } finally {
    globalThis.fetch = prevFetch;
    server.close();
    if (prevKey !== undefined) process.env.DEAPI_API_KEY = prevKey;
    else delete process.env.DEAPI_API_KEY;
    if (prevBase !== undefined) process.env.DEAPI_BASE_URL = prevBase;
    else delete process.env.DEAPI_BASE_URL;
  }
});

test('serverless handles completed/cancelled status variants and VERCEL=1 large-video 307 redirect', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevBase = process.env.DEAPI_BASE_URL;
  const prevVercel = process.env.VERCEL;
  const prevFetch = globalThis.fetch;

  process.env.DEAPI_API_KEY = 'sk-dp-unit-secret-key';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  process.env.VERCEL = '1';
  invalidateServerlessModelCache();

  let pollMode: 'completed_alt' | 'cancelled' = 'completed_alt';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('http://127.0.0.1:')) {
      return prevFetch(input, init);
    }
    if (url.startsWith('https://mock-deapi.example.com/api/v2/models')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              slug: 'Ltx2_5_22B_Dist_INT8',
              name: 'LTX-2.5 22B Distilled INT8',
              status: 'standard_model',
              inference_types: ['img2video'],
              info: {
                limits: { min_width: 256, max_width: 1280, min_height: 256, max_height: 1280, dimension_multiple: 32, min_frames: 25, max_frames: 241, min_fps: 24, max_fps: 24 },
                features: { supports_steps: true },
                defaults: { width: 768, height: 448, frames: 97, fps: 24 },
              },
            },
          ],
          meta: { last_page: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-deapi.example.com/api/v2/videos/animations') {
      return new Response(
        JSON.stringify({ data: { request_id: 'deapi-req-large' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-deapi.example.com/api/v2/jobs/deapi-req-large') {
      if (pollMode === 'cancelled') {
        return new Response(
          JSON.stringify({
            data: {
              status: 'cancelled',
              progress: '0%',
              refunded: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            status: 'completed',
            progress: '100%',
            video_url: 'https://cdn.example.com/large-walkthrough.mp4',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://cdn.example.com/large-walkthrough.mp4') {
      return new Response(new Uint8Array(16), {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(6 * 1024 * 1024),
        },
      });
    }
    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  const { server, baseUrl } = await startTestServer();
  try {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'room.png');
    form.append('provider', 'deapi');
    const createRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: form });
    assert.equal(createRes.status, 201);
    const { job_id } = (await createRes.json()) as { job_id: string };

    // Alternate status='completed' + string progress='100%' + video_url normalized properly
    const pollOk = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job_id)}`);
    assert.equal(pollOk.status, 200);
    const okJson = (await pollOk.json()) as { status: string; videoUrl: string };
    assert.equal(okJson.status, 'completed');
    assert.equal(okJson.videoUrl, 'https://cdn.example.com/large-walkthrough.mp4');

    // On VERCEL=1, files > 3.8 MB redirect (307) directly to DeAPI CDN to avoid 4.5 MB Lambda cap
    const videoRedirectRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job_id)}/video?clip=0`, {
      redirect: 'manual',
    });
    assert.equal(videoRedirectRes.status, 307);
    assert.equal(videoRedirectRes.headers.get('location'), 'https://cdn.example.com/large-walkthrough.mp4');

    // Cancelled status from DeAPI surfaces clearly as failed job
    pollMode = 'cancelled';
    const pollCancelled = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job_id)}`);
    assert.equal(pollCancelled.status, 200);
    const cancelledJson = (await pollCancelled.json()) as { status: string; error: string };
    assert.equal(cancelledJson.status, 'failed');
    assert.match(cancelledJson.error, /JOB_CANCELLED/);
  } finally {
    globalThis.fetch = prevFetch;
    server.close();
    if (prevKey !== undefined) process.env.DEAPI_API_KEY = prevKey;
    else delete process.env.DEAPI_API_KEY;
    if (prevBase !== undefined) process.env.DEAPI_BASE_URL = prevBase;
    else delete process.env.DEAPI_BASE_URL;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
  }
});

test('per-clip endpoints (/jobs/clip + /jobs/finalize) survive /models 429 and expose structured Retry-After', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevBase = process.env.DEAPI_BASE_URL;
  const prevFetch = globalThis.fetch;

  process.env.DEAPI_API_KEY = 'sk-dp-unit-secret-key';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  invalidateServerlessModelCache();

  let animCallCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('http://127.0.0.1:')) {
      return prevFetch(input, init);
    }
    // Simulate /models endpoint hitting 429 so we verify clip submission still works cleanly
    if (url.startsWith('https://mock-deapi.example.com/api/v2/models')) {
      return new Response(
        JSON.stringify({ message: 'Too Many Attempts.' }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '50', 'X-RateLimit-Type': 'minute' } }
      );
    }
    if (url === 'https://mock-deapi.example.com/api/v2/videos/animations') {
      animCallCount += 1;
      if (animCallCount === 2) {
        return new Response(
          JSON.stringify({ message: 'Too Many Attempts.' }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'X-RateLimit-Type': 'minute',
              'Retry-After': '50',
            },
          }
        );
      }
      return new Response(
        JSON.stringify({ data: { request_id: `clip-req-${animCallCount}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.startsWith('https://mock-deapi.example.com/api/v2/jobs/clip-req-')) {
      return new Response(
        JSON.stringify({
          data: { status: 'done', progress: 100, result_url: 'https://cdn.example.com/clip-ok.mp4' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  const { server, baseUrl } = await startTestServer();
  try {
    // Scene 1 succeeds even without calling /models
    const form1 = new FormData();
    form1.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'living.png');
    form1.append('scene_index', '0');
    form1.append('total_scenes', '2');
    form1.append('width', '768');
    form1.append('height', '448');
    form1.append('frames', '97');
    form1.append('fps', '24');
    const res1 = await fetch(`${baseUrl}/api/jobs/clip`, { method: 'POST', body: form1 });
    assert.equal(res1.status, 201);
    const clip1 = (await res1.json()) as { request_id: string; filename: string; preset: string };
    assert.equal(clip1.request_id, 'clip-req-1');

    // Scene 2 receives 429 from DeAPI -> returns structured retryable 429 with Retry-After: 50 immediately
    const form2 = new FormData();
    form2.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'patio.png');
    form2.append('scene_index', '1');
    form2.append('total_scenes', '2');
    form2.append('width', '768');
    form2.append('height', '448');
    form2.append('frames', '97');
    form2.append('fps', '24');
    const res429 = await fetch(`${baseUrl}/api/jobs/clip`, { method: 'POST', body: form2 });
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('retry-after'), '50');
    const err429 = (await res429.json()) as { retryable: boolean; retry_after: number; code: string };
    assert.equal(err429.retryable, true);
    assert.equal(err429.retry_after, 50);
    assert.equal(err429.code, 'rate_limit_exceeded');

    // Retry Scene 2 after cooldown succeeds
    const res2 = await fetch(`${baseUrl}/api/jobs/clip`, { method: 'POST', body: form2 });
    assert.equal(res2.status, 201);
    const clip2 = (await res2.json()) as { request_id: string; filename: string; preset: string };
    assert.equal(clip2.request_id, 'clip-req-3');

    // Finalize mints signed job token containing both clips
    const finRes = await fetch(`${baseUrl}/api/jobs/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'Ltx2_5_22B_Dist_INT8',
        settings: { width: 768, height: 448, frames: 97, fps: 24 },
        clips: [
          { r: clip1.request_id, p: clip1.preset, n: clip1.filename },
          { r: clip2.request_id, p: clip2.preset, n: clip2.filename },
        ],
      }),
    });
    assert.equal(finRes.status, 201);
    const { job_id } = (await finRes.json()) as { job_id: string };

    const pollRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(job_id)}`);
    assert.equal(pollRes.status, 200);
    const jobJson = (await pollRes.json()) as { status: string; clip_urls: string[] };
    assert.equal(jobJson.status, 'completed');
    assert.equal(jobJson.clip_urls.length, 2);
  } finally {
    globalThis.fetch = prevFetch;
    server.close();
    if (prevKey !== undefined) process.env.DEAPI_API_KEY = prevKey;
    else delete process.env.DEAPI_API_KEY;
    if (prevBase !== undefined) process.env.DEAPI_BASE_URL = prevBase;
    else delete process.env.DEAPI_BASE_URL;
  }
});
