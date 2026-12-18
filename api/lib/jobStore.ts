import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  isFfmpegAvailable,
  resolveOutputResolutionForAspect,
  stitchClipsWithCrossfade,
} from './ffmpegStitcher.js';
import { getMediaProvider } from './providerRegistry.js';
import {
  assertSafeRemoteUrl,
  MediaProvider,
  ProviderHttpError,
  ProviderId,
  redactSecrets,
} from './providerTypes.js';
import { sleep } from './rateLimiter.js';

export const CROSSFADE_DURATION_S = 0.5;
export const WALKTHROUGH_MIN_TOTAL_S = 15.0;
export const WALKTHROUGH_PRESERVATION_PROMPT =
  'keep the room exactly as photographed; do not add, remove or change furniture, walls, windows or layout';

export function getStorageRoot(): string {
  const configured = (process.env.STORAGE_DIR || 'storage').trim();
  return path.resolve(process.cwd(), configured);
}

export function isStatefulStorageEnabled(): boolean {
  return process.env.VERCEL !== '1';
}

export function computeAdaptiveClipDurationS(opts: {
  clipCount: number;
  requestedDurationS?: number;
  provider: ProviderId;
  maxModelDurationS?: number;
}): number {
  const count = Math.max(1, opts.clipCount);
  const defaultMax = opts.provider === 'kie' ? 15 : 10;
  const maxDur = Math.max(5, opts.maxModelDurationS ?? defaultMax);
  const baseRequested = opts.requestedDurationS && opts.requestedDurationS > 0 ? opts.requestedDurationS : 5.0;

  if (count >= 4) {
    return Math.min(maxDur, Math.max(5.0, baseRequested));
  }

  // Ensure total stitched duration = N * D - (N - 1) * 0.5 >= 15.0s when fewer than 4 photos are uploaded
  const requiredPerClip = (WALKTHROUGH_MIN_TOTAL_S + Math.max(0, count - 1) * CROSSFADE_DURATION_S) / count;
  const target = Math.max(baseRequested, Math.ceil(requiredPerClip));
  return Math.min(maxDur, Math.max(5, target));
}

export interface PersistedImageEntry {
  id: string;
  job_id: string;
  order_index: number;
  filename: string;
  mime: string;
  local_path: string;
  motion_hint: string | null;
  preset: string | null;
  custom_prompt: string | null;
  room_label: string | null;
}

export interface PersistedClipEntry {
  id: string;
  job_id: string;
  image_id: string;
  order_index: number;
  status: 'queued' | 'generating' | 'completed' | 'failed';
  local_path: string | null;
  error: string | null;
  insufficient_credit?: boolean;
  provider_used: ProviderId;
  remote_request_id: string | null;
  remote_progress: number;
  remote_result_url: string | null;
}

export interface PersistedJobRecord {
  id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  provider: ProviderId;
  model: string;
  settings: {
    aspect_ratio: string;
    width: number;
    height: number;
    duration_s: number;
    frames?: number;
    fps: number;
    steps?: number;
    guidance?: number;
    negative_prompt?: string;
    preset: string;
    custom_prompt?: string;
    transition_s: number;
    estimated_total_duration_s: number;
  };
  error: string | null;
  output_path: string | null;
  actual_duration_s: number | null;
  current_clip_index: number;
  progress_label: string;
  created_at: string;
  updated_at: string;
  images: PersistedImageEntry[];
  clips: PersistedClipEntry[];
}

function assertSafeId(id: string): void {
  if (!id || !/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
    throw new ProviderHttpError('deapi', 'Invalid ID format.', { statusCode: 400 });
  }
}

export function getJobDir(jobId: string): string {
  assertSafeId(jobId);
  return path.join(getStorageRoot(), 'jobs', jobId);
}

const jobWriteLocks = new Map<string, Promise<void>>();

async function withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = jobWriteLocks.get(jobId) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((res) => {
    release = res;
  });
  jobWriteLocks.set(jobId, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function saveJobRecord(record: PersistedJobRecord): Promise<void> {
  await withJobLock(record.id, async () => {
    const dir = getJobDir(record.id);
    await fs.mkdir(dir, { recursive: true });
    record.updated_at = new Date().toISOString();
    const target = path.join(dir, 'job.json');
    const tmp = `${target}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2), 'utf8');
    await fs.rename(tmp, target);
  });
}

export async function loadJobRecord(jobId: string): Promise<PersistedJobRecord | null> {
  try {
    assertSafeId(jobId);
  } catch {
    return null;
  }
  const target = path.join(getJobDir(jobId), 'job.json');
  try {
    const raw = await fs.readFile(target, 'utf8');
    return JSON.parse(raw) as PersistedJobRecord;
  } catch {
    return null;
  }
}

export async function downloadRemoteAssetToFile(
  provider: ProviderId,
  rawUrl: string,
  destPath: string
): Promise<{ path: string; contentType: string; bytes: number }> {
  let currentUrl = assertSafeRemoteUrl(provider, rawUrl);
  let resp = await fetch(currentUrl.toString(), {
    redirect: 'manual',
    signal: AbortSignal.timeout(120000),
  });

  let redirects = 0;
  while (resp.status >= 300 && resp.status < 400 && redirects < 4) {
    const loc = resp.headers.get('location');
    if (!loc) break;
    currentUrl = assertSafeRemoteUrl(provider, new URL(loc, currentUrl).toString());
    resp = await fetch(currentUrl.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(120000),
    });
    redirects += 1;
  }

  if (!resp.ok) {
    throw new ProviderHttpError(provider, `Failed to download generated asset (HTTP ${resp.status}).`, {
      statusCode: resp.status >= 500 ? 502 : resp.status,
      retryable: resp.status >= 500,
    });
  }

  const arrayBuf = await resp.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length === 0) {
    throw new ProviderHttpError(provider, 'Downloaded asset file was empty.', {
      statusCode: 502,
      retryable: true,
    });
  }

  const resolvedDest = path.resolve(destPath);
  await fs.mkdir(path.dirname(resolvedDest), { recursive: true });
  const tmp = `${resolvedDest}.part`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, resolvedDest);

  return {
    path: resolvedDest,
    contentType: resp.headers.get('content-type') || 'application/octet-stream',
    bytes: buffer.length,
  };
}

const activeJobRunners = new Set<string>();

async function pollUntilRemoteTaskDone(
  provider: MediaProvider,
  taskId: string,
  onProgress: (progress: number) => Promise<void>,
  opts: { pollIntervalMs?: number; maxWaitMs?: number } = {}
) {
  const pollIntervalMs = opts.pollIntervalMs ?? Number(process.env.POLL_INTERVAL_MS || 2500);
  const maxWaitMs = opts.maxWaitMs ?? Number(process.env.MAX_JOB_WAIT_MS || 480000);
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    let statusRes;
    try {
      statusRes = await provider.getStatus(taskId);
    } catch (err: unknown) {
      if (err instanceof ProviderHttpError && err.statusCode === 429 && err.retryable) {
        await sleep((err.retryAfter ?? 5) * 1000 + 250);
        continue;
      }
      if (err instanceof ProviderHttpError && err.statusCode >= 500) {
        await sleep(pollIntervalMs);
        continue;
      }
      throw err;
    }

    await onProgress(statusRes.progress);

    if (statusRes.status === 'completed') {
      return statusRes;
    }
    if (statusRes.status === 'failed') {
      throw new ProviderHttpError(provider.id, statusRes.error || 'Remote generation failed.', {
        statusCode: statusRes.insufficientCredit ? 402 : 422,
        errorCode: statusRes.errorCode,
        retryable: Boolean(statusRes.retryable) && !statusRes.insufficientCredit,
        insufficientCredit: Boolean(statusRes.insufficientCredit),
      });
    }

    await sleep(pollIntervalMs);
  }

  throw new ProviderHttpError(provider.id, `Task ${taskId} timed out waiting for completion.`, {
    statusCode: 504,
    errorCode: 'timeout',
    retryable: true,
  });
}

function fileExistsNonEmpty(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  try {
    const stat = fsSync.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function launchWalkthroughJobRunner(
  jobId: string,
  buildPromptForScene: (idx: number, total: number, img: PersistedImageEntry) => string
): void {
  if (activeJobRunners.has(jobId)) {
    return;
  }
  activeJobRunners.add(jobId);

  void (async () => {
    try {
      const job = await loadJobRecord(jobId);
      if (!job) return;

      const provider = getMediaProvider(job.provider);
      const totalClips = job.images.length;
      const clipsDir = path.join(getJobDir(jobId), 'clips');
      await fs.mkdir(clipsDir, { recursive: true });

      job.status = 'processing';
      job.error = null;
      await saveJobRecord(job);

      for (let idx = 0; idx < totalClips; idx += 1) {
        const img = job.images[idx];
        const clip = job.clips.find((c) => c.image_id === img.id) || job.clips[idx];

        // Partial-retry guarantee: NEVER regenerate already completed clips with valid files on disk!
        if (clip.status === 'completed' && fileExistsNonEmpty(clip.local_path)) {
          continue;
        }

        job.current_clip_index = idx + 1;
        job.progress_label = `Clip ${idx + 1} of ${totalClips}`;
        clip.status = 'generating';
        clip.error = null;
        clip.insufficient_credit = false;
        await saveJobRecord(job);

        try {
          let taskId = clip.remote_request_id;
          let resultUrl = clip.remote_result_url;

          // If this clip already had a remote task ID persisted from before a crash/network drop, check it before creating a duplicate paid task!
          if (taskId && !resultUrl) {
            try {
              const existingStatus = await provider.getStatus(taskId);
              if (existingStatus.status === 'completed' && existingStatus.resultUrl) {
                resultUrl = existingStatus.resultUrl;
                clip.remote_result_url = resultUrl;
                clip.remote_progress = 100;
                await saveJobRecord(job);
              } else if (existingStatus.status === 'failed') {
                if (existingStatus.insufficientCredit) {
                  throw new ProviderHttpError(provider.id, existingStatus.error || 'Insufficient credits.', {
                    statusCode: 402,
                    retryable: false,
                    insufficientCredit: true,
                  });
                }
                taskId = null; // Submit fresh task on retry
                clip.remote_request_id = null;
                await saveJobRecord(job);
              }
            } catch (err: unknown) {
              if (err instanceof ProviderHttpError && err.insufficientCredit) {
                throw err;
              }
              taskId = null;
            }
          }

          if (!taskId) {
            const imgBytes = await fs.readFile(img.local_path);
            const prompt = buildPromptForScene(idx, totalClips, img);
            const created = await provider.imageToVideo({
              imageBuffer: imgBytes,
              filename: img.filename,
              mime: img.mime,
              prompt,
              negativePrompt: job.settings.negative_prompt,
              durationS: job.settings.duration_s,
              aspectRatio: job.settings.aspect_ratio,
              width: job.settings.width,
              height: job.settings.height,
              frames: job.settings.frames,
              fps: job.settings.fps,
              steps: job.settings.steps,
              guidance: job.settings.guidance,
              model: job.model,
              seed: 42 + idx,
            });
            taskId = created.taskId;
            clip.remote_request_id = taskId;
            clip.provider_used = provider.id;
            if (created.modelUsed) {
              job.model = created.modelUsed;
            }
            await saveJobRecord(job);
          }

          if (!resultUrl) {
            const doneStatus = await pollUntilRemoteTaskDone(provider, taskId, async (prog) => {
              clip.remote_progress = Math.round(prog);
              await saveJobRecord(job);
            });
            resultUrl = doneStatus.resultUrl || null;
            clip.remote_result_url = resultUrl;
            await saveJobRecord(job);
          }

          if (!resultUrl) {
            throw new ProviderHttpError(provider.id, `Clip ${idx + 1} completed without a result URL.`, {
              statusCode: 502,
              retryable: false,
            });
          }

          const destClipPath = path.join(clipsDir, `clip_${String(idx + 1).padStart(3, '0')}_${clip.id.slice(0, 8)}.mp4`);
          await downloadRemoteAssetToFile(provider.id, resultUrl, destClipPath);

          clip.local_path = destClipPath;
          clip.status = 'completed';
          clip.remote_progress = 100;
          clip.error = null;
          await saveJobRecord(job);
        } catch (err: unknown) {
          const msg = redactSecrets(err instanceof Error ? err.message : 'Clip generation failed.');
          const creditErr = err instanceof ProviderHttpError && err.insufficientCredit;
          clip.status = 'failed';
          clip.error = msg;
          clip.insufficient_credit = creditErr;
          job.status = 'failed';
          job.error = `Clip ${idx + 1} of ${totalClips} failed: ${msg}`;
          await saveJobRecord(job);
          return;
        }
      }

      // All clips finished and downloaded locally
      const orderedClipPaths = job.images.map((img, idx) => {
        const clip = job.clips.find((c) => c.image_id === img.id) || job.clips[idx];
        if (!clip.local_path || !fileExistsNonEmpty(clip.local_path)) {
          throw new Error(`Missing local MP4 file for Clip ${idx + 1}`);
        }
        return clip.local_path;
      });

      if (isFfmpegAvailable()) {
        job.progress_label = `Stitching ${totalClips} clips with 0.5s crossfades`;
        await saveJobRecord(job);

        const targetRes = resolveOutputResolutionForAspect(job.settings.aspect_ratio);
        const outMp4 = path.join(getJobDir(jobId), `walkthrough_${jobId}.mp4`);
        const stitched = await stitchClipsWithCrossfade({
          clipPaths: orderedClipPaths,
          outPath: outMp4,
          transitionDurationS: job.settings.transition_s ?? CROSSFADE_DURATION_S,
          width: targetRes.width,
          height: targetRes.height,
          fps: job.settings.fps || 24,
        });
        job.output_path = stitched.outPath;
        job.actual_duration_s = Number(stitched.totalDurationS.toFixed(2));
      } else {
        job.output_path = orderedClipPaths[0];
      }

      job.status = 'completed';
      job.progress_label = `Completed ${totalClips} of ${totalClips} clips`;
      job.error = null;
      await saveJobRecord(job);
    } catch (err: unknown) {
      const job = await loadJobRecord(jobId);
      if (job) {
        job.status = 'failed';
        job.error = redactSecrets(err instanceof Error ? err.message : 'Walkthrough pipeline error.');
        await saveJobRecord(job);
      }
    } finally {
      activeJobRunners.delete(jobId);
    }
  })();
}
