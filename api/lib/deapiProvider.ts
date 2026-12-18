import crypto from 'node:crypto';
import {
  getDeapiApiKey,
  getDeapiBaseUrl,
  getDefaultDeapiModel,
  ImageToVideoInput,
  isInsufficientCreditText,
  MediaProvider,
  ProviderHttpError,
  ProviderTaskCreated,
  ProviderTaskStatus,
  redactSecrets,
} from './providerTypes.js';
import { deapiRateLimiter } from './rateLimiter.js';

export const DEAPI_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEAPI_MIN_IMAGE_PX = 64;
export const DEAPI_MAX_IMAGE_PX = 5000;
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;

export interface DeapiModelSpec {
  slug: string;
  name: string;
  status: string;
  inference_types: string[];
  limits: Record<string, number | undefined>;
  features: Record<string, boolean | undefined>;
  defaults: Record<string, number | string | undefined>;
}

const modelsCacheByKey = new Map<string, { expiresAt: number; models: DeapiModelSpec[] }>();

function hashCacheKey(baseUrl: string, apiKey: string, filterType: string): string {
  return crypto.createHash('sha256').update(`${baseUrl}:${apiKey}:${filterType}`).digest('hex');
}

export function invalidateDeapiModelCache(): void {
  modelsCacheByKey.clear();
}

export async function parseDeapiErrorResponse(resp: globalThis.Response): Promise<ProviderHttpError> {
  deapiRateLimiter.observeHeaders(resp.headers);
  const statusCode = resp.status;
  let payload: Record<string, unknown> = {};
  let rawText = '';

  try {
    rawText = await resp.text();
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON response
  }

  const message = String(payload.message || rawText.slice(0, 300) || `HTTP ${statusCode} error`);
  const errorCode = typeof payload.code === 'string' ? payload.code : undefined;

  if (statusCode === 401) {
    const hint =
      !errorCode || ['missing_key', 'invalid_key', 'key_expired', 'key_revoked'].includes(errorCode)
        ? 'Check that DEAPI_API_KEY is set to a valid, active DeAPI personal access token.'
        : '';
    return new ProviderHttpError(
      'deapi',
      `DeAPI authentication failed (${errorCode || 'unauthorized'}): ${message}. ${hint}`.trim(),
      { statusCode: 401, errorCode, retryable: false }
    );
  }

  if (statusCode === 402 || isInsufficientCreditText(errorCode) || isInsufficientCreditText(message)) {
    return new ProviderHttpError(
      'deapi',
      `DeAPI account has insufficient credits (${errorCode || 'insufficient_balance'}): ${message}`,
      { statusCode: statusCode === 422 ? 422 : 402, errorCode: errorCode || 'insufficient_balance', retryable: false, insufficientCredit: true }
    );
  }

  if (statusCode === 403) {
    return new ProviderHttpError('deapi', `DeAPI access forbidden: ${message}`, {
      statusCode: 403,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 404) {
    return new ProviderHttpError('deapi', `DeAPI resource not found: ${message}`, {
      statusCode: 404,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 410) {
    const replacement = typeof payload.replacement === 'string' ? payload.replacement : undefined;
    const extra = replacement ? ` Suggested replacement model: '${replacement}'.` : '';
    return new ProviderHttpError('deapi', `Selected DeAPI model is retired: ${message}.${extra}`, {
      statusCode: 410,
      errorCode: errorCode || 'model_retired',
      retryable: Boolean(replacement),
      replacementModel: replacement,
    });
  }

  if (statusCode === 413) {
    return new ProviderHttpError('deapi', "Uploaded image exceeds DeAPI's 10 MB payload limit.", {
      statusCode: 413,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 422) {
    const details: string[] = [];
    if (payload.errors && typeof payload.errors === 'object' && !Array.isArray(payload.errors)) {
      for (const [field, msgs] of Object.entries(payload.errors as Record<string, unknown>)) {
        if (Array.isArray(msgs)) {
          details.push(`${field}: ${msgs.map(String).join('; ')}`);
        } else {
          details.push(`${field}: ${String(msgs)}`);
        }
      }
    }
    const suffix = details.length > 0 ? ` (${details.join(' | ')})` : '';
    return new ProviderHttpError('deapi', `DeAPI parameter validation failed: ${message}${suffix}`, {
      statusCode: 422,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 429) {
    const rlType = (resp.headers.get('X-RateLimit-Type') || 'minute').toLowerCase();
    const retryAfterHdr = resp.headers.get('Retry-After');
    const resetHdr = resp.headers.get('X-RateLimit-Reset');
    let retryAfter: number | undefined;
    if (retryAfterHdr && /^\d+(\.\d+)?$/.test(retryAfterHdr.trim())) {
      retryAfter = Math.max(1, Math.ceil(Number(retryAfterHdr.trim())));
    } else if (typeof payload.retry_after === 'number' && Number.isFinite(payload.retry_after)) {
      retryAfter = Math.max(1, Math.ceil(payload.retry_after));
    } else if (resetHdr && /^\d+$/.test(resetHdr.trim())) {
      retryAfter = Math.max(1, Number(resetHdr.trim()) - Math.floor(Date.now() / 1000));
    }
    const retryable = rlType !== 'daily' && rlType !== 'ip-not-allowed';
    const msg =
      rlType === 'daily'
        ? `DeAPI daily rate limit exceeded (RPD). Retry after ${retryAfter ?? 'window reset'}s.`
        : rlType === 'ip-not-allowed'
        ? 'DeAPI rejected request IP address (key IP whitelist restriction).'
        : `DeAPI rate limit exceeded (${rlType}). Retry after ${retryAfter ?? 5}s.`;
    return new ProviderHttpError('deapi', msg, {
      statusCode: 429,
      errorCode: 'rate_limit_exceeded',
      retryable,
      rateLimitType: rlType,
      retryAfter,
    });
  }

  return new ProviderHttpError(
    'deapi',
    statusCode >= 500
      ? `DeAPI upstream server error (HTTP ${statusCode}): ${message}`
      : `DeAPI unexpected error (HTTP ${statusCode}): ${message}`,
    { statusCode, errorCode, retryable: statusCode >= 500 }
  );
}

export async function fetchDeapiModelsByType(
  inferenceType: 'img2video' | 'all' = 'img2video',
  forceRefresh = false
): Promise<DeapiModelSpec[]> {
  const apiKey = getDeapiApiKey();
  const baseUrl = getDeapiBaseUrl();

  if (!apiKey) {
    throw new ProviderHttpError(
      'deapi',
      'DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY to connect DeAPI.',
      { statusCode: 503, errorCode: 'missing_key', retryable: false }
    );
  }

  const keyHash = hashCacheKey(baseUrl, apiKey, inferenceType);
  const now = Date.now();
  const cached = modelsCacheByKey.get(keyHash);
  if (!forceRefresh && cached && now < cached.expiresAt) {
    return cached.models;
  }

  const collected: DeapiModelSpec[] = [];
  let page = 1;

  while (true) {
    const url = new URL(`${baseUrl}/api/v2/models`);
    url.searchParams.set('limit', '50');
    url.searchParams.set('page', String(page));
    if (inferenceType !== 'all') {
      url.searchParams.set('filter[inference_types]', inferenceType);
    }

    let resp: globalThis.Response;
    try {
      resp = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch (err: unknown) {
      throw new ProviderHttpError(
        'deapi',
        `Could not connect to DeAPI models endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
        { statusCode: 502, retryable: true }
      );
    }

    if (!resp.ok) {
      throw await parseDeapiErrorResponse(resp);
    }
    deapiRateLimiter.observeHeaders(resp.headers);

    const body = (await resp.json()) as {
      data?: Array<Record<string, unknown>>;
      meta?: { last_page?: number };
    };
    const items = Array.isArray(body.data) ? body.data : [];

    for (const raw of items) {
      const info = (raw.info && typeof raw.info === 'object' ? raw.info : {}) as Record<string, unknown>;
      const inferenceTypes = Array.isArray(raw.inference_types) ? raw.inference_types.map(String) : [];
      if (inferenceType === 'all' || inferenceTypes.length === 0 || inferenceTypes.includes(inferenceType)) {
        collected.push({
          slug: String(raw.slug || ''),
          name: String(raw.name || raw.slug || ''),
          status: String(raw.status || 'standard_model'),
          inference_types: inferenceTypes,
          limits: (info.limits && typeof info.limits === 'object' ? info.limits : {}) as Record<
            string,
            number | undefined
          >,
          features: (info.features && typeof info.features === 'object' ? info.features : {}) as Record<
            string,
            boolean | undefined
          >,
          defaults: (info.defaults && typeof info.defaults === 'object' ? info.defaults : {}) as Record<
            string,
            number | string | undefined
          >,
        });
      }
    }

    const lastPage = Number(body.meta?.last_page || 1);
    if (page >= lastPage) break;
    page += 1;
  }

  modelsCacheByKey.set(keyHash, {
    expiresAt: now + MODELS_CACHE_TTL_MS,
    models: collected,
  });
  return collected;
}

const ASPECT_RATIO_MAP: Record<string, [number, number]> = {
  '16:9': [16, 9],
  '9:16': [9, 16],
  '1:1': [1, 1],
  '4:3': [4, 3],
  '3:4': [3, 4],
};

function snapDown(value: number, step: number): number {
  if (step <= 1) return value;
  return Math.floor(value / step) * step;
}

export function resolveDeapiAnimationParams(
  spec: DeapiModelSpec | undefined,
  modelSlug: string,
  opts: {
    width?: number;
    height?: number;
    aspectRatio?: string;
    durationS?: number;
    frames?: number;
    fps?: number;
    steps?: number;
    guidance?: number;
    negativePrompt?: string;
  }
) {
  const limits = spec?.limits || {};
  const features = spec?.features || {};
  const defaults = spec?.defaults || {};

  const minW = Number(limits.min_width || 256);
  const maxW = Number(limits.max_width || 1280);
  const minH = Number(limits.min_height || 256);
  const maxH = Number(limits.max_height || 1280);
  const grid = Number(limits.dimension_multiple || limits.resolution_step || 16);
  const maxPixels = limits.max_pixels;
  const maxRatio = limits.max_ratio;

  const defaultW = Number(defaults.width || 768);
  const defaultH = Number(defaults.height || 448);

  let targetW: number;
  let targetH: number;

  if (opts.width && opts.height) {
    targetW = Math.round(opts.width);
    targetH = Math.round(opts.height);
  } else if (opts.aspectRatio && opts.aspectRatio in ASPECT_RATIO_MAP) {
    const [rw, rh] = ASPECT_RATIO_MAP[opts.aspectRatio];
    const baseLong = Math.max(defaultW, defaultH, 768);
    if (rw >= rh) {
      targetW = Math.min(maxW, baseLong);
      targetH = Math.round(targetW * (rh / rw));
    } else {
      targetH = Math.min(maxH, baseLong);
      targetW = Math.round(targetH * (rw / rh));
    }
  } else {
    targetW = defaultW;
    targetH = defaultH;
  }

  targetW = Math.max(minW, snapDown(Math.min(maxW, targetW), grid));
  targetH = Math.max(minH, snapDown(Math.min(maxH, targetH), grid));

  if (maxPixels && targetW * targetH > maxPixels) {
    const scale = Math.sqrt(maxPixels / (targetW * targetH));
    targetW = Math.max(minW, snapDown(Math.floor(targetW * scale), grid));
    targetH = Math.max(minH, snapDown(Math.floor(targetH * scale), grid));
  }

  if (maxRatio && maxRatio > 0) {
    const ratio = Math.max(targetW / Math.max(1, targetH), targetH / Math.max(1, targetW));
    if (ratio > maxRatio) {
      if (targetW > targetH) {
        targetW = Math.max(minW, snapDown(Math.floor(targetH * maxRatio), grid));
      } else {
        targetH = Math.max(minH, snapDown(Math.floor(targetW * maxRatio), grid));
      }
    }
  }

  let minFps = Number(limits.min_fps ?? defaults.fps ?? 24);
  let maxFps = Number(limits.max_fps ?? defaults.fps ?? 30);
  if (minFps > maxFps) [minFps, maxFps] = [maxFps, minFps];
  const defaultFps = Number(defaults.fps ?? minFps);
  const chosenFps = Math.max(minFps, Math.min(maxFps, Math.round(opts.fps ?? defaultFps)));

  const minFrames = Number(limits.min_frames ?? 24);
  const maxFrames = Number(limits.max_frames ?? 241);
  let chosenFrames: number;
  if (opts.frames !== undefined) {
    chosenFrames = Math.round(opts.frames);
  } else if (opts.durationS && opts.durationS > 0) {
    chosenFrames = Math.round(opts.durationS * chosenFps);
  } else {
    chosenFrames = Number(
      defaults.frames ?? Math.min(maxFrames, Math.max(minFrames, chosenFps * 5))
    );
  }
  chosenFrames = Math.max(minFrames, Math.min(maxFrames, chosenFrames));

  const resolved: {
    model: string;
    width: number;
    height: number;
    fps: number;
    frames: number;
    steps?: number;
    guidance?: number;
    negative_prompt?: string;
  } = {
    model: modelSlug,
    width: targetW,
    height: targetH,
    fps: chosenFps,
    frames: chosenFrames,
  };

  const supportsSteps = features.supports_steps;
  if (supportsSteps === true || (supportsSteps !== false && (opts.steps !== undefined || defaults.steps !== undefined))) {
    const minSteps = Number(limits.min_steps ?? 1);
    const maxSteps = Number(limits.max_steps ?? 100);
    const rawSteps = opts.steps ?? (defaults.steps !== undefined ? Number(defaults.steps) : undefined);
    if (rawSteps !== undefined && Number.isFinite(rawSteps)) {
      resolved.steps = Math.max(minSteps, Math.min(maxSteps, Math.round(rawSteps)));
    } else if (supportsSteps === true) {
      resolved.steps = Math.min(maxSteps, Math.max(minSteps, 8));
    }
  }

  if (features.supports_guidance === true) {
    const minG = Number(limits.min_guidance ?? 0);
    const maxG = Number(limits.max_guidance ?? 30);
    const rawG = opts.guidance ?? Number(defaults.guidance ?? 7.5);
    if (Number.isFinite(rawG)) {
      resolved.guidance = Math.max(minG, Math.min(maxG, rawG));
    }
  }

  if (opts.negativePrompt && opts.negativePrompt.trim() && features.supports_negative_prompt !== false) {
    resolved.negative_prompt = opts.negativePrompt.trim();
  }

  return resolved;
}

export interface DeapiRemoteJobData {
  status?: string;
  progress?: number | string;
  result_url?: string;
  video_url?: string;
  image_url?: string;
  output_url?: string;
  url?: string;
  output?: string | { url?: string; video_url?: string; image_url?: string; result_url?: string };
  results?: Array<string | { url?: string; result_url?: string; video_url?: string; image_url?: string }>;
  error_code?: string;
  error_reason?: string;
  message?: string;
  refunded?: boolean;
}

export function extractDeapiResultUrl(
  data?: DeapiRemoteJobData | null,
  rawBody?: Record<string, unknown> | null
): string | undefined {
  const candidates: unknown[] = [];
  for (const src of [data as Record<string, unknown> | undefined, rawBody]) {
    if (!src || typeof src !== 'object') continue;
    candidates.push(src.result_url, src.video_url, src.image_url, src.output_url, src.url);
    if (typeof src.output === 'string') {
      candidates.push(src.output);
    } else if (src.output && typeof src.output === 'object') {
      const outObj = src.output as Record<string, unknown>;
      candidates.push(outObj.url, outObj.video_url, outObj.image_url, outObj.result_url);
    }
    if (Array.isArray(src.results) && src.results.length > 0) {
      const first = src.results[0];
      if (typeof first === 'string') {
        candidates.push(first);
      } else if (first && typeof first === 'object') {
        const firstObj = first as Record<string, unknown>;
        candidates.push(firstObj.url, firstObj.result_url, firstObj.video_url, firstObj.image_url);
      }
    }
  }
  for (const item of candidates) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
        return trimmed;
      }
    }
  }
  return undefined;
}

const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'succeeded', 'success']);
const ERROR_STATUSES = new Set(['error', 'failed', 'cancelled', 'canceled', 'rejected']);
const PROCESSING_STATUSES = new Set(['processing', 'in_progress', 'running', 'rendering', 'active']);

function parseRemoteProgress(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const num = Number(raw.replace('%', '').trim());
    if (Number.isFinite(num)) return num;
  }
  return 0;
}

export class DeapiProvider implements MediaProvider {
  readonly id = 'deapi' as const;
  readonly name = 'DeAPI AI';

  isConfigured(): boolean {
    return Boolean(getDeapiApiKey());
  }

  private assertKey(): string {
    const apiKey = getDeapiApiKey();
    if (!apiKey) {
      throw new ProviderHttpError(
        'deapi',
        'DEAPI_API_KEY is not configured on the server.',
        { statusCode: 503, errorCode: 'missing_key', retryable: false }
      );
    }
    return apiKey;
  }

  async resolveModelSpecSafe(
    modelSlug: string,
    inferenceType: 'img2video' = 'img2video',
    hasClientResolvedParams = false
  ): Promise<DeapiModelSpec | undefined> {
    const apiKey = getDeapiApiKey();
    const baseUrl = getDeapiBaseUrl();
    const keyHash = hashCacheKey(baseUrl, apiKey, inferenceType);
    const cached = modelsCacheByKey.get(keyHash);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.models.find((m) => m.slug === modelSlug);
    }
    if (hasClientResolvedParams) {
      return undefined;
    }
    try {
      const liveModels = await fetchDeapiModelsByType(inferenceType, false);
      return liveModels.find((m) => m.slug === modelSlug) || liveModels[0];
    } catch (err: unknown) {
      if (err instanceof ProviderHttpError && (err.statusCode === 401 || err.statusCode === 403)) {
        throw err;
      }
      return undefined;
    }
  }

  async imageToVideo(input: ImageToVideoInput): Promise<ProviderTaskCreated> {
    const apiKey = this.assertKey();
    const baseUrl = getDeapiBaseUrl();

    let chosenModel = (input.model || getDefaultDeapiModel()).trim();
    const hasClientResolved = Boolean(input.width && input.height && input.frames && input.fps);
    const modelSpec = await this.resolveModelSpecSafe(chosenModel, 'img2video', hasClientResolved);

    const resolved = resolveDeapiAnimationParams(modelSpec, chosenModel, {
      width: input.width,
      height: input.height,
      aspectRatio: input.aspectRatio,
      durationS: input.durationS,
      frames: input.frames,
      fps: input.fps,
      steps: input.steps,
      guidance: input.guidance,
      negativePrompt: input.negativePrompt,
    });

    return deapiRateLimiter.scheduleWithBackoff(
      async () => {
        let currentModel = resolved.model;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const formData = new FormData();
          formData.append('prompt', input.prompt);
          formData.append('model', currentModel);
          formData.append('width', String(resolved.width));
          formData.append('height', String(resolved.height));
          formData.append('seed', String(input.seed ?? 42));
          formData.append('frames', String(resolved.frames));
          formData.append('fps', String(resolved.fps));
          if (resolved.steps !== undefined) {
            formData.append('steps', String(resolved.steps));
          }
          if (resolved.guidance !== undefined) {
            formData.append('guidance', String(resolved.guidance));
          }
          if (resolved.negative_prompt) {
            formData.append('negative_prompt', resolved.negative_prompt);
          }

          const blob = new Blob([new Uint8Array(input.imageBuffer)], { type: input.mime });
          formData.append('first_frame_image', blob, input.filename);

          let resp: globalThis.Response;
          try {
            resp = await fetch(`${baseUrl}/api/v2/videos/animations`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: 'application/json',
              },
              body: formData,
              signal: AbortSignal.timeout(45000),
            });
          } catch (err: unknown) {
            throw new ProviderHttpError(
              'deapi',
              `Failed to reach DeAPI animation endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
              { statusCode: 502, retryable: true }
            );
          }

          if (resp.ok) {
            deapiRateLimiter.observeHeaders(resp.headers);
            const body = (await resp.json()) as { data?: { request_id?: string } };
            const requestId = body.data?.request_id;
            if (!requestId) {
              throw new ProviderHttpError('deapi', 'DeAPI animations response missing data.request_id.', {
                statusCode: 502,
                retryable: true,
              });
            }
            return {
              provider: 'deapi',
              taskId: String(requestId),
              modelUsed: currentModel,
              resolved: {
                width: resolved.width,
                height: resolved.height,
                frames: resolved.frames,
                fps: resolved.fps,
              },
            };
          }

          const err = await parseDeapiErrorResponse(resp);
          if (err.statusCode === 410 && err.replacementModel && attempt === 0) {
            currentModel = err.replacementModel;
            chosenModel = err.replacementModel;
            continue;
          }
          throw err;
        }

        throw new ProviderHttpError('deapi', 'DeAPI animation submission failed.', {
          statusCode: 502,
          retryable: true,
        });
      },
      { maxAttempts: process.env.VERCEL ? 1 : 4, baseBackoffMs: 2000 }
    );
  }

  async getStatus(taskId: string): Promise<ProviderTaskStatus> {
    const apiKey = this.assertKey();
    const baseUrl = getDeapiBaseUrl();

    const resp = await fetch(`${baseUrl}/api/v2/jobs/${encodeURIComponent(taskId)}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!resp.ok) {
      throw await parseDeapiErrorResponse(resp);
    }
    deapiRateLimiter.observeHeaders(resp.headers);

    const body = (await resp.json()) as Record<string, unknown>;
    const data = ((body.data && typeof body.data === 'object' ? body.data : body) || {}) as DeapiRemoteJobData;
    const remoteStatus = String(data.status || '').trim().toLowerCase();
    const progress = parseRemoteProgress(data.progress);
    const resultUrl = extractDeapiResultUrl(data, body);

    if (DONE_STATUSES.has(remoteStatus)) {
      if (!resultUrl) {
        return {
          provider: 'deapi',
          taskId,
          status: 'failed',
          progress,
          error: redactSecrets(`DeAPI job ${taskId} completed without a result URL.`),
          errorCode: 'missing_result_url',
          retryable: false,
        };
      }
      return {
        provider: 'deapi',
        taskId,
        status: 'completed',
        progress: 100,
        resultUrl,
        resultUrls: [resultUrl],
      };
    }

    if (ERROR_STATUSES.has(remoteStatus)) {
      const reason =
        data.error_reason ||
        data.error_code ||
        data.message ||
        (remoteStatus.startsWith('cancel') ? 'JOB_CANCELLED' : 'PROCESSING_FAILED');
      const refundedNote = data.refunded ? ' (credits refunded)' : '';
      const insufficientCredit =
        isInsufficientCreditText(data.error_code) || isInsufficientCreditText(String(reason));
      return {
        provider: 'deapi',
        taskId,
        status: 'failed',
        progress,
        error: redactSecrets(`DeAPI generation failed (${reason})${refundedNote}.`),
        errorCode: String(data.error_code || reason),
        retryable: !insufficientCredit && !remoteStatus.startsWith('cancel'),
        insufficientCredit,
        refunded: Boolean(data.refunded),
      };
    }

    const isGenerating = PROCESSING_STATUSES.has(remoteStatus) || progress > 0;
    return {
      provider: 'deapi',
      taskId,
      status: isGenerating ? 'generating' : 'queued',
      progress,
    };
  }
}

export const defaultDeapiProvider = new DeapiProvider();
