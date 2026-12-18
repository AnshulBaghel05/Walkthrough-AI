import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { app, invalidateServerlessModelCache } from '../api/index.ts';
import { computeAdaptiveClipDurationS } from '../api/lib/jobStore.ts';
import { ProviderHttpError } from '../api/lib/providerTypes.ts';
import { deapiRateLimiter, kieRateLimiter, ProviderRateLimiter } from '../api/lib/rateLimiter.ts';
import { getMediaProvider } from '../api/lib/providerRegistry.ts';

function makeMinimalPng(width = 128, height = 128): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

function makeSyntheticMp4(outPath: string, color = 'navy', durationS = 2): Buffer {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=320x180:r=24:d=${durationS}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { stdio: 'ignore' }
  );
  return fs.readFileSync(outPath);
}

function probeDurationSeconds(videoPath: string): number {
  const out = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      videoPath,
    ],
    { encoding: 'utf8' }
  );
  return Number(out.trim());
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

test('serverless endpoints return honest states when API keys are unset', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevKie = process.env.KIE_API_KEY;
  const prevVercel = process.env.VERCEL;
  delete process.env.DEAPI_API_KEY;
  delete process.env.KIE_API_KEY;
  process.env.VERCEL = '1';
  invalidateServerlessModelCache();

  const { server, baseUrl } = await startTestServer();
  try {
    for (const p of ['/api/health', '/health']) {
      const res = await fetch(`${baseUrl}${p}`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as Record<string, unknown>;
      assert.equal(data.status, 'degraded');
      assert.equal(data.deapi_configured, false);
      assert.equal(data.kie_configured, false);
      assert.equal(data.runtime, 'vercel-serverless');
    }

    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as {
      default: string;
      providers: Array<{ id: string; is_available: boolean }>;
    };
    assert.equal(provJson.default, 'deapi');
    assert.deepEqual(
      provJson.providers.map((p) => p.id),
      ['deapi', 'kie']
    );
    assert.equal(provJson.providers[0].is_available, false);
    assert.equal(provJson.providers[1].is_available, false);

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

    const presetsRes = await fetch(`${baseUrl}/api/presets`);
    assert.equal(presetsRes.status, 200);
    const presetsJson = (await presetsRes.json()) as { presets: unknown[] };
    assert.ok(presetsJson.presets.length >= 8);
  } finally {
    server.close();
    if (prevKey !== undefined) process.env.DEAPI_API_KEY = prevKey;
    else delete process.env.DEAPI_API_KEY;
    if (prevKie !== undefined) process.env.KIE_API_KEY = prevKie;
    else delete process.env.KIE_API_KEY;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
  }
});

test('serverless DeAPI end-to-end flow: models -> POST /api/jobs -> poll -> SSRF-safe video stream', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevBase = process.env.DEAPI_BASE_URL;
  const prevVercel = process.env.VERCEL;
  const prevFetch = globalThis.fetch;

  process.env.DEAPI_API_KEY = 'sk-dp-unit-secret-key';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  process.env.VERCEL = '1';
  deapiRateLimiter.reset();
  invalidateServerlessModelCache();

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
                defaults: { width: 768, height: 448, frames: 120, fps: 24, steps: 8 },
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
    const modelsRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { is_live: boolean; models: Array<{ slug: string }> };
    assert.equal(modelsJson.is_live, true);
    assert.equal(modelsJson.models[0].slug, 'Ltx2_5_22B_Dist_INT8');

    const tinyForm = new FormData();
    tinyForm.append('files', new Blob([new Uint8Array(makeMinimalPng(32, 32))], { type: 'image/png' }), 'tiny.png');
    tinyForm.append('provider', 'deapi');
    const tinyRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: tinyForm });
    assert.equal(tinyRes.status, 422);

    const validForm = new FormData();
    validForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'exterior.png');
    validForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), 'living.png');
    validForm.append('provider', 'deapi');
    validForm.append('preset', 'exterior_reveal');
    const createRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: validForm });
    assert.equal(createRes.status, 201);
    const { job_id } = (await createRes.json()) as { job_id: string };
    assert.ok(job_id.startsWith('v1.'));
    assert.ok(!job_id.includes('sk-dp-unit-secret-key'));

    const tamperedRes = await fetch(`${baseUrl}/api/jobs/${job_id}tamper`);
    assert.equal(tamperedRes.status, 404);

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

    const videoRes = await fetch(`${baseUrl}${jobDetail.clip_urls[0]}`);
    assert.equal(videoRes.status, 200);
    assert.equal(videoRes.headers.get('content-type'), 'video/mp4');
    assert.equal(await videoRes.text(), 'mock-vercel-mp4-stream');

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
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
  }
});

test('per-clip endpoints (/jobs/clip + /jobs/finalize) survive /models 429 and expose structured Retry-After', async () => {
  const prevKey = process.env.DEAPI_API_KEY;
  const prevBase = process.env.DEAPI_BASE_URL;
  const prevVercel = process.env.VERCEL;
  const prevFetch = globalThis.fetch;

  process.env.DEAPI_API_KEY = 'sk-dp-unit-secret-key';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  process.env.VERCEL = '1';
  deapiRateLimiter.reset();
  invalidateServerlessModelCache();

  let animCallCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('http://127.0.0.1:')) return prevFetch(input, init);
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

    // Wait-free reset of deapi rate limiter only for next assertion
    deapiRateLimiter.reset();
    const res2 = await fetch(`${baseUrl}/api/jobs/clip`, { method: 'POST', body: form2 });
    assert.equal(res2.status, 201);
    const clip2 = (await res2.json()) as { request_id: string; filename: string; preset: string };
    assert.equal(clip2.request_id, 'clip-req-3');

    const finRes = await fetch(`${baseUrl}/api/jobs/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'deapi',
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
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
  }
});

test('computeAdaptiveClipDurationS maintains >=15s for <4 photos and 5s/clip for 6 photos', () => {
  const threePhotos = computeAdaptiveClipDurationS({ clipCount: 3, requestedDurationS: 5, provider: 'kie' });
  assert.ok(threePhotos >= 6);
  const threeTotal = threePhotos * 3 - 2 * 0.5;
  assert.ok(threeTotal >= 15.0, `Expected >= 15s for 3 photos, got ${threeTotal}`);

  const twoPhotos = computeAdaptiveClipDurationS({ clipCount: 2, requestedDurationS: 5, provider: 'kie' });
  assert.ok(twoPhotos * 2 - 0.5 >= 15.0);

  const sixPhotos = computeAdaptiveClipDurationS({ clipCount: 6, requestedDurationS: 5, provider: 'kie' });
  assert.equal(sixPhotos, 5);
  assert.equal(Number((sixPhotos * 6 - 5 * 0.5).toFixed(1)), 27.5);
});

test('Kie.ai HTTP 200 error code checking: 402 insufficient credits NEVER retried, File Upload + wan/2-7 verified', async () => {
  const prevKie = process.env.KIE_API_KEY;
  const prevBase = process.env.KIE_BASE_URL;
  const prevUpload = process.env.KIE_UPLOAD_URL;
  const prevFetch = globalThis.fetch;

  process.env.KIE_API_KEY = 'kie-unit-secret-token';
  process.env.KIE_BASE_URL = 'https://mock-kie.example.com';
  process.env.KIE_UPLOAD_URL = 'https://mock-upload.example.com';
  kieRateLimiter.reset();

  let createCalls = 0;
  let capturedVideoBody: { input?: Record<string, unknown> } | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://mock-upload.example.com/api/file-stream-upload') {
      return new Response(
        JSON.stringify({ code: 200, msg: 'success', data: { downloadUrl: 'https://cdn.kie.ai/ref-room.jpg' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-kie.example.com/api/v1/jobs/createTask') {
      createCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string; input?: Record<string, unknown> };
      if (body.input?.prompt === 'trigger-402') {
        // Kie often returns HTTP 200 with code: 402!
        return new Response(
          JSON.stringify({ code: 402, msg: 'Insufficient balance / credits' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      capturedVideoBody = body;
      return new Response(
        JSON.stringify({ code: 200, msg: 'success', data: { taskId: 'kie-vid-123' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.startsWith('https://mock-kie.example.com/api/v1/jobs/recordInfo')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            taskId: 'kie-vid-123',
            state: 'success',
            resultJson: JSON.stringify({ resultUrls: ['https://cdn.kie.ai/out.mp4'] }),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  try {
    const kie = getMediaProvider('kie');
    assert.equal(kie.id, 'kie');

    // 1. Verify HTTP 200 + code 402 throws insufficientCredit and makes ONLY 1 createTask call (no retry)
    createCalls = 0;
    await assert.rejects(
      () =>
        kie.imageToVideo({
          imageBuffer: makeMinimalPng(256, 256),
          filename: 'room.png',
          mime: 'image/png',
          prompt: 'trigger-402',
          durationS: 5,
          aspectRatio: '16:9',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderHttpError);
        assert.equal(err.insufficientCredit, true);
        assert.equal(err.retryable, false);
        assert.equal(err.statusCode, 402);
        return true;
      }
    );
    assert.equal(createCalls, 1, 'Insufficient credits must NEVER be retried');

    // 2. Verify wan/2-7-image-to-video exact parameters
    const vid = await kie.imageToVideo({
      imageBuffer: makeMinimalPng(256, 256),
      filename: 'living.png',
      mime: 'image/png',
      prompt: 'slow push-in',
      durationS: 5,
      aspectRatio: '9:16',
    });
    assert.equal(vid.taskId, 'kie-vid-123');
    assert.equal(vid.modelUsed, 'wan/2-7-image-to-video');
    const vidInput = capturedVideoBody?.input;
    assert.ok(vidInput);
    assert.equal(vidInput.first_frame_url, 'https://cdn.kie.ai/ref-room.jpg');
    assert.equal(vidInput.resolution, '720p');
    assert.equal(vidInput.duration, 5);
    assert.equal(vidInput.aspect_ratio, '9:16');
    assert.equal(vidInput.prompt_extend, false);

    // 3. Verify recordInfo polling parses resultJson string cleanly
    const st = await kie.getStatus('kie-vid-123');
    assert.equal(st.status, 'completed');
    assert.equal(st.resultUrl, 'https://cdn.kie.ai/out.mp4');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKie !== undefined) process.env.KIE_API_KEY = prevKie;
    else delete process.env.KIE_API_KEY;
    if (prevBase !== undefined) process.env.KIE_BASE_URL = prevBase;
    else delete process.env.KIE_BASE_URL;
    if (prevUpload !== undefined) process.env.KIE_UPLOAD_URL = prevUpload;
    else delete process.env.KIE_UPLOAD_URL;
  }
});

test('ProviderRateLimiter enforces sliding window and blocks insufficientCredit retries', async () => {
  const prevMax = process.env.KIE_RATE_LIMIT_MAX_REQS;
  const prevWin = process.env.KIE_RATE_LIMIT_WINDOW_S;
  process.env.KIE_RATE_LIMIT_MAX_REQS = '2';
  process.env.KIE_RATE_LIMIT_WINDOW_S = '1';

  const limiter = new ProviderRateLimiter('kie');
  try {
    const start = Date.now();
    await limiter.acquire();
    await limiter.acquire();
    const beforeThird = Date.now() - start;
    assert.ok(beforeThird < 300);

    await limiter.acquire();
    const afterThird = Date.now() - start;
    assert.ok(afterThird >= 900, `Expected 3rd request to wait >=900ms, got ${afterThird}ms`);

    let calls = 0;
    await assert.rejects(() =>
      limiter.scheduleWithBackoff(async () => {
        calls += 1;
        throw new ProviderHttpError('kie', 'Insufficient credits', {
          statusCode: 402,
          retryable: true,
          insufficientCredit: true,
        });
      })
    );
    assert.equal(calls, 1);
  } finally {
    if (prevMax !== undefined) process.env.KIE_RATE_LIMIT_MAX_REQS = prevMax;
    else delete process.env.KIE_RATE_LIMIT_MAX_REQS;
    if (prevWin !== undefined) process.env.KIE_RATE_LIMIT_WINDOW_S = prevWin;
    else delete process.env.KIE_RATE_LIMIT_WINDOW_S;
  }
});

test('Stateful 6-photo walkthrough stitches 0.5s crossfade MP4 via FFmpeg AND partial retry skips completed clips', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-'));
  const clipSamplePath = path.join(tmpDir, 'sample.mp4');
  const clipBytes = makeSyntheticMp4(clipSamplePath, 'teal', 2);

  const prevStorage = process.env.STORAGE_DIR;
  const prevPoll = process.env.POLL_INTERVAL_MS;
  const prevDeapi = process.env.DEAPI_API_KEY;
  const prevDeapiBase = process.env.DEAPI_BASE_URL;
  const prevKie = process.env.KIE_API_KEY;
  const prevKieBase = process.env.KIE_BASE_URL;
  const prevUpload = process.env.KIE_UPLOAD_URL;
  const prevVercel = process.env.VERCEL;
  const prevFetch = globalThis.fetch;

  process.env.STORAGE_DIR = tmpDir;
  process.env.POLL_INTERVAL_MS = '20';
  process.env.DEAPI_API_KEY = 'sk-dp-e2e';
  process.env.DEAPI_BASE_URL = 'https://mock-deapi.example.com';
  process.env.KIE_API_KEY = 'kie-e2e';
  process.env.KIE_BASE_URL = 'https://mock-kie.example.com';
  process.env.KIE_UPLOAD_URL = 'https://mock-upload.example.com';
  delete process.env.VERCEL;
  deapiRateLimiter.reset();
  kieRateLimiter.reset();
  invalidateServerlessModelCache();

  let kieCreateCount = 0;
  let deapiFailOnceClip2 = true;
  let deapiAnimCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('http://127.0.0.1:')) return prevFetch(input, init);

    if (url.startsWith('https://mock-deapi.example.com/api/v2/models')) {
      return new Response(JSON.stringify({ data: [], meta: { last_page: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://mock-deapi.example.com/api/v2/videos/animations') {
      deapiAnimCalls += 1;
      const idx = deapiAnimCalls;
      if (idx === 2 && deapiFailOnceClip2) {
        deapiFailOnceClip2 = false;
        return new Response(JSON.stringify({ message: 'Unprocessable scene error' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: { request_id: `dp-${idx}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://mock-deapi.example.com/api/v2/jobs/dp-')) {
      return new Response(
        JSON.stringify({ data: { status: 'done', progress: 100, result_url: 'https://cdn.example.com/sample.mp4' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-upload.example.com/api/file-stream-upload') {
      return new Response(
        JSON.stringify({ code: 200, data: { downloadUrl: 'https://cdn.kie.ai/uploaded.png' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://mock-kie.example.com/api/v1/jobs/createTask') {
      kieCreateCount += 1;
      return new Response(JSON.stringify({ code: 200, data: { taskId: `kie-${kieCreateCount}` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://mock-kie.example.com/api/v1/jobs/recordInfo')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: { state: 'success', resultJson: JSON.stringify({ resultUrls: ['https://cdn.kie.ai/sample.mp4'] }) },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://cdn.example.com/sample.mp4' || url === 'https://cdn.kie.ai/sample.mp4') {
      return new Response(new Uint8Array(clipBytes), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(clipBytes.length) },
      });
    }
    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  const { server, baseUrl } = await startTestServer();
  try {
    // A. 6-photo walkthrough with Kie.ai -> real FFmpeg 0.5s crossfade stitch
    const kieForm = new FormData();
    const rooms = ['exterior', 'entrance', 'living', 'kitchen', 'bedroom', 'bathroom'];
    for (const r of rooms) {
      kieForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), `${r}.png`);
    }
    kieForm.append('provider', 'kie');
    kieForm.append('aspect_ratio', '16:9');
    kieForm.append('duration_s', '5');

    const kieCreateRes = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: kieForm });
    assert.equal(kieCreateRes.status, 201);
    const { job_id: kieJobId } = (await kieCreateRes.json()) as { job_id: string };

    let kieJob: Record<string, unknown> = {};
    for (let i = 0; i < 60; i += 1) {
      const poll = await fetch(`${baseUrl}/api/jobs/${kieJobId}`);
      kieJob = (await poll.json()) as Record<string, unknown>;
      if (kieJob.status === 'completed' || kieJob.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(kieJob.status, 'completed', `Kie walkthrough failed: ${kieJob.error}`);
    assert.equal(kieCreateCount, 6);
    assert.equal(kieJob.progress_label, 'Completed 6 of 6 clips');

    const stitchedPath = path.join(tmpDir, 'jobs', kieJobId, `walkthrough_${kieJobId}.mp4`);
    assert.ok(fs.existsSync(stitchedPath), 'Expected final stitched walkthrough MP4 on disk');
    const probedDur = probeDurationSeconds(stitchedPath);
    // 6 × 2s clips minus 5 × 0.5s crossfades = 9.5s real FFmpeg stitched output
    assert.ok(probedDur >= 8.5 && probedDur <= 10.5, `Expected ~9.5s stitched MP4, got ${probedDur}s`);

    const dlRes = await fetch(`${baseUrl}/api/jobs/${kieJobId}/video?download=1`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'video/mp4');

    // B. Partial failure + retry test: 3-photo deAPI job fails on Clip 2 -> retry preserves Clip 1!
    const retryForm = new FormData();
    for (const r of ['exterior', 'living', 'kitchen']) {
      retryForm.append('files', new Blob([new Uint8Array(makeMinimalPng(256, 256))], { type: 'image/png' }), `${r}.png`);
    }
    retryForm.append('provider', 'deapi');
    const retryCreate = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: retryForm });
    assert.equal(retryCreate.status, 201);
    const { job_id: dpJobId } = (await retryCreate.json()) as { job_id: string };

    let dpJob: Record<string, unknown> = {};
    for (let i = 0; i < 60; i += 1) {
      const poll = await fetch(`${baseUrl}/api/jobs/${dpJobId}`);
      dpJob = (await poll.json()) as Record<string, unknown>;
      if (dpJob.status === 'failed' || dpJob.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(dpJob.status, 'failed');
    const clipsAfterFail = dpJob.per_clip_progress as Array<{ status: string }>;
    assert.equal(clipsAfterFail[0].status, 'completed');
    assert.equal(clipsAfterFail[1].status, 'failed');
    assert.equal(clipsAfterFail[2].status, 'queued');
    assert.equal(deapiAnimCalls, 2); // Only Clip 1 & failing Clip 2 were called

    // Trigger partial retry: ONLY Clips 2 & 3 should hit provider (2 new calls -> total 4, NOT 5!)
    const retryRes = await fetch(`${baseUrl}/api/jobs/${dpJobId}/retry`, { method: 'POST' });
    assert.equal(retryRes.status, 200);
    const retryJson = (await retryRes.json()) as { preserved_clips: number; retrying_clips: number };
    assert.equal(retryJson.preserved_clips, 1);
    assert.equal(retryJson.retrying_clips, 2);

    for (let i = 0; i < 60; i += 1) {
      const poll = await fetch(`${baseUrl}/api/jobs/${dpJobId}`);
      dpJob = (await poll.json()) as Record<string, unknown>;
      if (dpJob.status === 'completed' || dpJob.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(dpJob.status, 'completed');
    assert.equal(deapiAnimCalls, 4, 'Clip 1 must be reused from disk without re-calling deAPI');
  } finally {
    globalThis.fetch = prevFetch;
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevStorage !== undefined) process.env.STORAGE_DIR = prevStorage;
    else delete process.env.STORAGE_DIR;
    if (prevPoll !== undefined) process.env.POLL_INTERVAL_MS = prevPoll;
    else delete process.env.POLL_INTERVAL_MS;
    if (prevDeapi !== undefined) process.env.DEAPI_API_KEY = prevDeapi;
    else delete process.env.DEAPI_API_KEY;
    if (prevDeapiBase !== undefined) process.env.DEAPI_BASE_URL = prevDeapiBase;
    else delete process.env.DEAPI_BASE_URL;
    if (prevKie !== undefined) process.env.KIE_API_KEY = prevKie;
    else delete process.env.KIE_API_KEY;
    if (prevKieBase !== undefined) process.env.KIE_BASE_URL = prevKieBase;
    else delete process.env.KIE_BASE_URL;
    if (prevUpload !== undefined) process.env.KIE_UPLOAD_URL = prevUpload;
    else delete process.env.KIE_UPLOAD_URL;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
  }
});
