export type ProviderId = 'deapi' | 'kie';

export interface ProviderItem {
  id: string;
  name: string;
  description: string;
  is_available: boolean;
  offline: boolean;
  supports_image_to_video?: boolean;
}

export interface ProvidersResponse {
  default: string;
  providers: ProviderItem[];
}

export interface DeapiModelLimits {
  min_width?: number;
  max_width?: number;
  min_height?: number;
  max_height?: number;
  dimension_multiple?: number;
  resolution_step?: number;
  max_pixels?: number;
  max_ratio?: number;
  min_frames?: number;
  max_frames?: number;
  min_fps?: number;
  max_fps?: number;
  min_steps?: number;
  max_steps?: number;
  min_guidance?: number;
  max_guidance?: number;
}

export interface DeapiModelFeatures {
  supports_steps?: boolean;
  supports_guidance?: boolean;
  supports_negative_prompt?: boolean;
  supports_last_frame?: boolean;
  supports_image_refs?: boolean;
}

export interface DeapiModelDefaults {
  width?: number;
  height?: number;
  frames?: number;
  fps?: number;
  steps?: number;
  guidance?: number;
  negative_prompt?: string;
}

export interface DeapiModel {
  slug: string;
  name: string;
  status: string;
  inference_types: string[];
  limits: DeapiModelLimits;
  features: DeapiModelFeatures;
  defaults: DeapiModelDefaults;
}

export interface ModelsResponse {
  is_live: boolean;
  source: 'live' | 'unconfigured' | 'error' | 'reference_schema';
  deapi_configured: boolean;
  default_model: string;
  error: string | null;
  models: DeapiModel[];
}

export interface MotionPreset {
  id: string;
  name: string;
  description: string;
  motion_prompt: string;
}

export interface PresetsResponse {
  presets: MotionPreset[];
  default_negative_prompt: string;
}

export interface SceneSettingOverride {
  preset?: string;
  custom_prompt?: string;
  room_label?: string;
}

export interface CreateJobOptions {
  provider?: string;
  model?: string;
  aspectRatio?: string;
  width?: number;
  height?: number;
  durationS?: number;
  frames?: number;
  fps?: number;
  steps?: number;
  guidance?: number;
  negativePrompt?: string;
  preset?: string;
  customPrompt?: string;
  sceneSettings?: SceneSettingOverride[];
}

export interface ImageDetail {
  id: string;
  job_id: string;
  order_index: number;
  path: string;
  motion_hint: string | null;
  preset?: string | null;
  custom_prompt?: string | null;
  room_label?: string | null;
}

export interface ClipDetail {
  id: string;
  job_id: string;
  image_id: string | null;
  status: 'queued' | 'generating' | 'completed' | 'failed';
  path: string | null;
  error: string | null;
  insufficient_credit?: boolean;
  provider_used?: string | null;
  fallback_used?: string | null;
  remote_request_id?: string | null;
  remote_progress?: number | null;
  remote_result_url?: string | null;
}

export type GenerationMode = 'ai' | 'offline';

export interface UnifiedVideoMetadata {
  generationMode: GenerationMode;
  engineLabel: string;
  format: 'mp4' | 'webm';
  mimeType?: string;
  duration: number;
  resolution: string;
  fps?: number;
  codec?: string;
  processingTimeMs?: number;
  isAiGenerated: boolean;
}

export interface JobDetail {
  id: string;
  jobId?: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  provider: string;
  model?: string | null;
  settings?: Record<string, unknown> | null;
  error: string | null;
  progress_label?: string | null;
  actual_duration_s?: number | null;
  output_url: string | null;
  videoUrl?: string | null;
  thumbnailUrl?: string | null;
  clip_urls?: string[];
  result_urls?: string[];
  created_at: string;
  images: ImageDetail[];
  per_clip_progress: ClipDetail[];
  generation_meta?: UnifiedVideoMetadata;
}

export interface JobCreateResponse {
  job_id: string;
}

export interface HealthCapabilities {
  multi_clip_stitching?: boolean;
  offline_kenburns?: boolean;
  serverless?: boolean;
  max_upload_mb?: number;
}

export interface HealthResponse {
  status: string;
  ffmpeg_available: boolean;
  deapi_configured?: boolean;
  kie_configured?: boolean;
  provider: string;
  runtime?: string;
  capabilities?: HealthCapabilities;
}

const RAW_API_BASE = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');

export function getUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  if (RAW_API_BASE) {
    // Avoid duplicate /api prefix if caller passed /api/* and VITE_API_URL already ends with /api
    if (RAW_API_BASE.endsWith('/api') && cleanPath.startsWith('/api/')) {
      return `${RAW_API_BASE}${cleanPath.slice(4)}`;
    }
    return `${RAW_API_BASE}${cleanPath}`;
  }
  // Same-origin deployment (Vercel serverless & local proxy): route all backend calls under /api/*
  if (cleanPath === '/api' || cleanPath.startsWith('/api/')) {
    return cleanPath;
  }
  return `/api${cleanPath}`;
}

export function resolveClipUrl(rawUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  if (RAW_API_BASE) {
    const normalized = rawUrl.startsWith('/api/') ? rawUrl.slice(4) : rawUrl;
    return getUrl(normalized);
  }
  return getUrl(rawUrl);
}

export class StructuredApiError extends Error {
  status: number;
  code: string | null;
  retryable: boolean;
  retryAfter: number | null;
  rateLimitType: string | null;

  constructor(
    message: string,
    opts: {
      status: number;
      code?: string | null;
      retryable?: boolean;
      retryAfter?: number | null;
      rateLimitType?: string | null;
    }
  ) {
    super(message);
    this.name = 'StructuredApiError';
    this.status = opts.status;
    this.code = opts.code ?? null;
    this.retryable = Boolean(opts.retryable);
    this.retryAfter = opts.retryAfter ?? null;
    this.rateLimitType = opts.rateLimitType ?? null;
  }
}

async function requestFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch {
    throw new Error(
      'Unable to connect to the backend API. Verify the deployment or VITE_API_URL setting.'
    );
  }
}

async function buildStructuredApiError(res: Response, fallbackPrefix: string): Promise<StructuredApiError> {
  let errMessage = `${fallbackPrefix}: HTTP ${res.status}`;
  let code: string | null = null;
  let retryable = false;
  let retryAfter: number | null = null;
  let rateLimitType: string | null = null;

  const hdrRetry = res.headers.get('Retry-After');
  if (hdrRetry && /^\d+(\.\d+)?$/.test(hdrRetry.trim())) {
    retryAfter = Math.max(1, Math.ceil(Number(hdrRetry.trim())));
  }

  const rawText = await res.text().catch(() => '');
  if (rawText) {
    try {
      const data = JSON.parse(rawText);
      if (data && typeof data === 'object') {
        if (typeof data.code === 'string') code = data.code;
        if (typeof data.retryable === 'boolean') retryable = data.retryable;
        if (typeof data.retry_after === 'number' && Number.isFinite(data.retry_after)) {
          retryAfter = Math.max(1, Math.ceil(data.retry_after));
        }
        if (typeof data.rate_limit_type === 'string') rateLimitType = data.rate_limit_type;

        if (data.detail && typeof data.detail === 'object' && Array.isArray(data.detail.errors)) {
          errMessage = data.detail.errors
            .map((e: { file: string; reason: string }) => `${e.file}: ${e.reason}`)
            .join('; ');
        } else if (data.detail) {
          errMessage = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail);
        } else if (typeof data.error === 'string' && data.error) {
          errMessage = data.error;
        } else if (typeof data.message === 'string' && data.message) {
          errMessage = data.message;
        }
      }
    } catch {
      const stripped = rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (stripped) {
        errMessage = `${fallbackPrefix} (HTTP ${res.status}): ${stripped.slice(0, 180)}`;
      }
    }
  }

  if (res.status === 429 && retryAfter === null) {
    const m = errMessage.match(/Retry after (\d+)s/i);
    if (m) retryAfter = Number(m[1]);
  }
  if (res.status === 429 && rateLimitType !== 'daily' && rateLimitType !== 'ip-not-allowed') {
    retryable = true;
  }

  return new StructuredApiError(errMessage, {
    status: res.status,
    code,
    retryable,
    retryAfter,
    rateLimitType,
  });
}

async function extractErrorMessage(res: Response, fallbackPrefix: string): Promise<string> {
  const err = await buildStructuredApiError(res, fallbackPrefix);
  return err.message;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await requestFetch(getUrl('/health'));
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Health check failed'));
  }
  return res.json();
}

export async function fetchProviders(): Promise<ProvidersResponse> {
  const res = await requestFetch(getUrl('/providers'));
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Failed to fetch providers'));
  }
  return res.json();
}

export async function fetchModels(refresh = false): Promise<ModelsResponse> {
  const res = await requestFetch(getUrl(`/models${refresh ? '?refresh=true' : ''}`));
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = (await res.json().catch(() => null)) as ModelsResponse | null;
    if (data && Array.isArray(data.models)) {
      if (!res.ok && !data.error) {
        data.error = `DeAPI models unavailable (HTTP ${res.status}).`;
      }
      return data;
    }
  }
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Failed to fetch DeAPI models'));
  }
  return res.json();
}

export async function fetchPresets(): Promise<PresetsResponse> {
  const res = await requestFetch(getUrl('/presets'));
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Failed to fetch real estate presets'));
  }
  return res.json();
}

/**
 * Downscales large camera photos on the client when running against Vercel Serverless
 * (which enforces a 4.5 MB request body limit) while preserving shortest side >= 640px.
 */
export async function prepareImagesForServerless(files: File[]): Promise<File[]> {
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const SAFE_BUDGET_BYTES = 3.2 * 1024 * 1024;
  if (totalBytes <= SAFE_BUDGET_BYTES) {
    return files;
  }

  const perFileTarget = Math.max(180 * 1024, Math.floor(SAFE_BUDGET_BYTES / Math.max(1, files.length)));

  const downscaleSingle = (file: File): Promise<File> =>
    new Promise((resolve) => {
      if (file.size <= perFileTarget) {
        resolve(file);
        return;
      }
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        const origW = img.naturalWidth || 1280;
        const origH = img.naturalHeight || 720;
        const maxLongSide = 1280;
        const minShortSide = 640;

        let targetW = origW;
        let targetH = origH;
        const longSide = Math.max(origW, origH);
        const shortSide = Math.min(origW, origH);

        if (longSide > maxLongSide) {
          let scale = maxLongSide / longSide;
          if (shortSide * scale < minShortSide && shortSide >= minShortSide) {
            scale = minShortSide / shortSide;
          }
          targetW = Math.max(1, Math.round(origW * scale));
          targetH = Math.max(1, Math.round(origH * scale));
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(file);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);

        const tryEncode = (quality: number) => {
          canvas.toBlob(
            (blob) => {
              if (!blob) {
                resolve(file);
                return;
              }
              if (blob.size > perFileTarget && quality > 0.65) {
                tryEncode(0.68);
                return;
              }
              const baseName = file.name.replace(/\.[^.]+$/, '') || 'scene';
              resolve(new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
            },
            'image/jpeg',
            quality
          );
        };
        tryEncode(0.84);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        resolve(file);
      };
      img.src = objUrl;
    });

  return Promise.all(files.map(downscaleSingle));
}

export async function createJob(
  files: File[],
  optionsOrProvider?: string | CreateJobOptions
): Promise<JobCreateResponse> {
  const formData = new FormData();
  files.forEach((file) => {
    formData.append('files', file);
  });

  const opts: CreateJobOptions =
    typeof optionsOrProvider === 'string'
      ? { provider: optionsOrProvider }
      : optionsOrProvider || {};

  if (opts.provider) formData.append('provider', opts.provider);
  if (opts.model) formData.append('model', opts.model);
  if (opts.aspectRatio) formData.append('aspect_ratio', opts.aspectRatio);
  if (opts.width != null) formData.append('width', String(opts.width));
  if (opts.height != null) formData.append('height', String(opts.height));
  if (opts.durationS != null) formData.append('duration_s', String(opts.durationS));
  if (opts.frames != null) formData.append('frames', String(opts.frames));
  if (opts.fps != null) formData.append('fps', String(opts.fps));
  if (opts.steps != null) formData.append('steps', String(opts.steps));
  if (opts.guidance != null) formData.append('guidance', String(opts.guidance));
  if (opts.negativePrompt) formData.append('negative_prompt', opts.negativePrompt);
  if (opts.preset) formData.append('preset', opts.preset);
  if (opts.customPrompt) formData.append('custom_prompt', opts.customPrompt);
  if (opts.sceneSettings && opts.sceneSettings.length > 0) {
    formData.append('scene_settings_json', JSON.stringify(opts.sceneSettings));
  }

  const res = await requestFetch(getUrl('/jobs'), {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    throw await buildStructuredApiError(res, 'Upload failed');
  }

  return res.json();
}

export interface ClipSubmitResponse {
  request_id: string;
  model_used: string;
  preset: string;
  filename: string;
  resolved: {
    width: number;
    height: number;
    frames: number;
    fps: number;
  };
}

export async function submitClipToServerless(
  file: File,
  sceneIndex: number,
  totalScenes: number,
  opts: {
    provider?: string;
    model?: string;
    aspectRatio?: string;
    width?: number;
    height?: number;
    durationS?: number;
    frames?: number;
    fps?: number;
    steps?: number;
    guidance?: number;
    negativePrompt?: string;
    preset?: string;
    customPrompt?: string;
    roomLabel?: string;
  },
  signal?: AbortSignal
): Promise<ClipSubmitResponse> {
  const formData = new FormData();
  formData.append('files', file);
  formData.append('scene_index', String(sceneIndex));
  formData.append('total_scenes', String(totalScenes));
  if (opts.provider) formData.append('provider', opts.provider);
  if (opts.model) formData.append('model', opts.model);
  if (opts.aspectRatio) formData.append('aspect_ratio', opts.aspectRatio);
  if (opts.width != null) formData.append('width', String(opts.width));
  if (opts.height != null) formData.append('height', String(opts.height));
  if (opts.durationS != null) formData.append('duration_s', String(opts.durationS));
  if (opts.frames != null) formData.append('frames', String(opts.frames));
  if (opts.fps != null) formData.append('fps', String(opts.fps));
  if (opts.steps != null) formData.append('steps', String(opts.steps));
  if (opts.guidance != null) formData.append('guidance', String(opts.guidance));
  if (opts.negativePrompt) formData.append('negative_prompt', opts.negativePrompt);
  if (opts.preset) formData.append('preset', opts.preset);
  if (opts.customPrompt) formData.append('custom_prompt', opts.customPrompt);
  if (opts.roomLabel) formData.append('room_label', opts.roomLabel);

  const res = await requestFetch(getUrl('/jobs/clip'), {
    method: 'POST',
    body: formData,
    signal,
  });

  if (!res.ok) {
    throw await buildStructuredApiError(res, `Scene ${sceneIndex + 1} submission failed`);
  }

  return res.json();
}

export async function finalizeServerlessJob(payload: {
  provider?: string;
  model: string;
  settings: Record<string, unknown>;
  clips: Array<{ r: string; p?: string; n: string; pr?: ProviderId }>;
}): Promise<JobCreateResponse> {
  const res = await requestFetch(getUrl('/jobs/finalize'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw await buildStructuredApiError(res, 'Failed to finalize walkthrough job');
  }

  return res.json();
}

export async function fetchJob(jobId: string): Promise<JobDetail> {
  const res = await requestFetch(getUrl(`/jobs/${encodeURIComponent(jobId)}`));
  if (!res.ok) {
    throw await buildStructuredApiError(res, `Failed to fetch job ${jobId}`);
  }
  return res.json();
}

export async function reorderJobImages(jobId: string, imageIds: string[]): Promise<void> {
  const res = await requestFetch(getUrl(`/jobs/${encodeURIComponent(jobId)}/order`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_ids: imageIds }),
  });
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Reorder failed'));
  }
}

export async function retryJob(
  jobId: string
): Promise<{ status: string; job_id: string; preserved_clips?: number; retrying_clips?: number }> {
  const res = await requestFetch(getUrl(`/jobs/${encodeURIComponent(jobId)}/retry`), {
    method: 'POST',
  });
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'Retry failed'));
  }
  return res.json();
}

export function getVideoUrl(jobId: string, clipIndex?: number): string {
  const suffix = clipIndex !== undefined ? `?clip=${clipIndex}` : '';
  return getUrl(`/jobs/${encodeURIComponent(jobId)}/video${suffix}`);
}

export function getVideoDownloadUrl(jobId: string, clipIndex?: number): string {
  const params = new URLSearchParams();
  if (clipIndex !== undefined) {
    params.set('clip', String(clipIndex));
  }
  params.set('download', '1');
  return getUrl(`/jobs/${encodeURIComponent(jobId)}/video?${params.toString()}`);
}
