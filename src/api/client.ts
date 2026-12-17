export interface ProviderItem {
  id: string;
  name: string;
  description: string;
  is_available: boolean;
  offline: boolean;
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
  source: 'live' | 'reference_schema';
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
}

export interface ClipDetail {
  id: string;
  job_id: string;
  image_id: string | null;
  status: 'queued' | 'generating' | 'completed' | 'failed';
  path: string | null;
  error: string | null;
  provider_used?: string | null;
  fallback_used?: string | null;
  remote_request_id?: string | null;
  remote_progress?: number | null;
}

export interface JobDetail {
  id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  provider: string;
  model?: string | null;
  settings?: Record<string, any> | null;
  error: string | null;
  output_url: string | null;
  created_at: string;
  images: ImageDetail[];
  per_clip_progress: ClipDetail[];
}

export interface JobCreateResponse {
  job_id: string;
}

export interface HealthResponse {
  status: string;
  ffmpeg_available: boolean;
  deapi_configured?: boolean;
  provider: string;
}

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

function getUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${cleanPath}`;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch(getUrl('/health'));
  if (!res.ok) {
    throw new Error(`Health check failed: HTTP ${res.status}`);
  }
  return res.json();
}

export async function fetchProviders(): Promise<ProvidersResponse> {
  const res = await fetch(getUrl('/providers'));
  if (!res.ok) {
    throw new Error(`Failed to fetch providers: HTTP ${res.status}`);
  }
  return res.json();
}

export async function fetchModels(refresh = false): Promise<ModelsResponse> {
  const res = await fetch(getUrl(`/models${refresh ? '?refresh=true' : ''}`));
  if (!res.ok) {
    throw new Error(`Failed to fetch DeAPI models: HTTP ${res.status}`);
  }
  return res.json();
}

export async function fetchPresets(): Promise<PresetsResponse> {
  const res = await fetch(getUrl('/presets'));
  if (!res.ok) {
    throw new Error(`Failed to fetch real estate presets: HTTP ${res.status}`);
  }
  return res.json();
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

  const res = await fetch(getUrl('/jobs'), {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    let errMessage = `Upload failed with HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data.detail && typeof data.detail === 'object' && Array.isArray(data.detail.errors)) {
        errMessage = data.detail.errors
          .map((e: { file: string; reason: string }) => `${e.file}: ${e.reason}`)
          .join('; ');
      } else if (data.detail) {
        errMessage = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail);
      }
    } catch {
      // ignore JSON parse error
    }
    throw new Error(errMessage);
  }

  return res.json();
}

export async function fetchJob(jobId: string): Promise<JobDetail> {
  const res = await fetch(getUrl(`/jobs/${jobId}`));
  if (!res.ok) {
    throw new Error(`Failed to fetch job ${jobId}: HTTP ${res.status}`);
  }
  return res.json();
}

export async function reorderJobImages(jobId: string, imageIds: string[]): Promise<void> {
  const res = await fetch(getUrl(`/jobs/${jobId}/order`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_ids: imageIds }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || `Reorder failed with HTTP ${res.status}`);
  }
}

export async function retryJob(jobId: string): Promise<void> {
  const res = await fetch(getUrl(`/jobs/${jobId}/retry`), {
    method: 'POST',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || `Retry failed with HTTP ${res.status}`);
  }
}

export function getVideoUrl(jobId: string): string {
  return getUrl(`/jobs/${jobId}/video`);
}
