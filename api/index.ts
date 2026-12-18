import crypto from 'node:crypto';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import express, { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';

// ---------------------------------------------------------------------------
// Configuration & Secret Redaction
// ---------------------------------------------------------------------------

const MAX_IMAGES = 50;
const DEAPI_MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per DeAPI spec
const DEAPI_MIN_IMAGE_PX = 64;
const DEAPI_MAX_IMAGE_PX = 5000;
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function stripWrappingQuotes(val: string): string {
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

function getDeapiApiKey(): string {
  return stripWrappingQuotes(process.env.DEAPI_API_KEY || '');
}

function getDeapiBaseUrl(): string {
  return stripWrappingQuotes(process.env.DEAPI_BASE_URL || 'https://api.deapi.ai').replace(/\/+$/, '');
}

function getDefaultModel(): string {
  return stripWrappingQuotes(process.env.DEAPI_DEFAULT_MODEL || 'Ltx2_5_22B_Dist_INT8');
}

function getSigningSecret(): string {
  const explicit = (process.env.JOB_TOKEN_SECRET || '').trim();
  if (explicit) return explicit;
  const key = getDeapiApiKey();
  if (key) {
    return crypto.createHmac('sha256', 'walkthrough-ai-job-token-v1').update(key).digest('hex');
  }
  return '';
}

function redactSecrets(text: string): string {
  if (!text) return '';
  let out = text;
  const apiKey = getDeapiApiKey();
  const tokenSecret = (process.env.JOB_TOKEN_SECRET || '').trim();
  for (const secret of [apiKey, tokenSecret]) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9._\-]+/gi, '[REDACTED]');
  return out;
}

// ---------------------------------------------------------------------------
// Real Estate Presets & Prompt Enhancement (mirrors services/prompts.py)
// ---------------------------------------------------------------------------

const DEFAULT_NEGATIVE_PROMPT =
  'blurry, warped walls, bent doorframes, distorted architecture, flickering furniture, ' +
  'hallucinated objects, sudden camera cuts, artificial oversaturation, jitter, people, text watermark';

const GLOBAL_WALKTHROUGH_STYLE =
  'photorealistic architectural real estate cinematography, steady gimbal stabilization, ' +
  'natural balanced interior/exterior lighting, preserve exact room geometry, walls, windows, ' +
  'flooring, and furniture layout with no morphing or added objects';

export interface MotionPreset {
  id: string;
  name: string;
  description: string;
  motion_prompt: string;
}

const REAL_ESTATE_PRESETS: MotionPreset[] = [
  {
    id: 'luxury_room_reveal',
    name: 'Luxury Room Reveal',
    description: 'Slow zoom-in with subtle horizontal movement unveiling architectural depth.',
    motion_prompt:
      'smooth cinematic luxury room reveal gliding gently inward with subtle horizontal sweep',
  },
  {
    id: 'elegant_interior_showcase',
    name: 'Elegant Interior Showcase',
    description: 'Gentle zoom-out revealing more of the room layout and composition.',
    motion_prompt:
      'elegant interior showcase camera pulling smoothly back to reveal full room proportions and finishes',
  },
  {
    id: 'architectural_focus',
    name: 'Architectural Focus',
    description: 'Controlled upward movement emphasizing ceiling lines and structural details.',
    motion_prompt:
      'controlled architectural showcase gliding steadily upward and inward across structural details',
  },
  {
    id: 'living_room_cinematic',
    name: 'Living Room Cinematic',
    description: 'Slow diagonal movement with subtle zoom across seating and sightlines.',
    motion_prompt:
      'slow diagonal Steadicam living room glide with subtle forward zoom and natural lighting',
  },
  {
    id: 'kitchen_showcase',
    name: 'Kitchen Showcase',
    description: 'Gentle horizontal pan highlighting islands, cabinetry, and countertops.',
    motion_prompt:
      'silky horizontal kitchen pan gliding smoothly across islands, appliances, and cabinetry',
  },
  {
    id: 'bedroom_showcase',
    name: 'Bedroom Showcase',
    description: 'Slow zoom-in with calm, stable framing centered on the primary suite.',
    motion_prompt:
      'calm slow forward dolly into primary bedroom preserving balanced natural composition',
  },
  {
    id: 'exterior_property_reveal',
    name: 'Exterior Property Reveal',
    description: 'Smooth zoom-out emphasizing the full building facade and curb appeal.',
    motion_prompt:
      'composed exterior real estate reveal pulling back smoothly to showcase facade and architecture',
  },
  {
    id: 'garden_landscape',
    name: 'Garden & Landscape',
    description: 'Gentle pan across outdoor landscaping, patios, pools, and foliage.',
    motion_prompt:
      'tranquil outdoor garden and landscape pan drifting gently across greenery and patio spaces',
  },
  {
    id: 'static_cinematic',
    name: 'Static Cinematic',
    description: 'Minimal tripod-like movement with a very subtle breathing zoom.',
    motion_prompt:
      'tripod-stabilized framing with subtle minimal atmospheric zoom and zero geometry drift',
  },
  {
    id: 'custom_movement',
    name: 'Custom Movement',
    description: 'User-controlled zoom direction, intensity, pan path, speed, and framing.',
    motion_prompt:
      'smooth architectural camera motion following custom configured pan and zoom trajectory',
  },
];

const PRESET_MAP = new Map<string, MotionPreset>(REAL_ESTATE_PRESETS.map((p) => [p.id, p]));
const LEGACY_PRESET_ALIASES: Record<string, string> = {
  cinematic_room_reveal: 'luxury_room_reveal',
  luxury_property_showcase: 'luxury_room_reveal',
  slow_dolly_in: 'bedroom_showcase',
  smooth_pan: 'kitchen_showcase',
  architectural_walkthrough: 'architectural_focus',
  exterior_reveal: 'exterior_property_reveal',
  garden_landscape_reveal: 'garden_landscape',
  static_cinematic_motion: 'static_cinematic',
};

function enhanceRealEstatePrompt(
  presetId: string | undefined,
  customPrompt: string | undefined,
  sceneIndex: number,
  totalScenes: number
): string {
  const mappedId = presetId ? LEGACY_PRESET_ALIASES[presetId] || presetId : undefined;
  const preset = mappedId ? PRESET_MAP.get(mappedId) : undefined;
  const fallbackMotion = REAL_ESTATE_PRESETS[sceneIndex % REAL_ESTATE_PRESETS.length].motion_prompt;
  const motionInstruction = preset ? preset.motion_prompt : fallbackMotion;

  const parts: string[] = [
    `Real estate tour scene ${sceneIndex + 1} of ${Math.max(1, totalScenes)}: ${motionInstruction}.`,
  ];
  if (customPrompt && customPrompt.trim()) {
    parts.push(`Scene direction: ${customPrompt.trim().replace(/\.+$/, '')}.`);
  }
  parts.push(`${GLOBAL_WALKTHROUGH_STYLE}.`);
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// DeAPI Types, Errors, Parameter Snapping, and Image Validation
// ---------------------------------------------------------------------------

interface DeapiModelSpec {
  slug: string;
  name: string;
  status: string;
  inference_types: string[];
  limits: Record<string, number | undefined>;
  features: Record<string, boolean | undefined>;
  defaults: Record<string, number | string | undefined>;
}

class DeapiHttpError extends Error {
  statusCode: number;
  errorCode?: string;
  retryable: boolean;
  replacementModel?: string;
  rateLimitType?: string;
  retryAfter?: number;

  constructor(
    message: string,
    opts: {
      statusCode: number;
      errorCode?: string;
      retryable?: boolean;
      replacementModel?: string;
      rateLimitType?: string;
      retryAfter?: number;
    }
  ) {
    super(redactSecrets(message));
    this.statusCode = opts.statusCode;
    this.errorCode = opts.errorCode;
    this.retryable = Boolean(opts.retryable);
    this.replacementModel = opts.replacementModel;
    this.rateLimitType = opts.rateLimitType;
    this.retryAfter = opts.retryAfter;
  }
}

let cachedModels: { keyHash: string; expiresAt: number; models: DeapiModelSpec[] } | null = null;

function hashCacheKey(baseUrl: string, apiKey: string): string {
  return crypto.createHash('sha256').update(`${baseUrl}:${apiKey}`).digest('hex');
}

export function invalidateServerlessModelCache(): void {
  cachedModels = null;
}

async function parseDeapiErrorResponse(resp: globalThis.Response): Promise<DeapiHttpError> {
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
    // Non-JSON response body
  }

  const message = String(payload.message || rawText.slice(0, 300) || `HTTP ${statusCode} error`);
  const errorCode = typeof payload.code === 'string' ? payload.code : undefined;

  if (statusCode === 401) {
    const hint =
      !errorCode || ['missing_key', 'invalid_key', 'key_expired', 'key_revoked'].includes(errorCode)
        ? 'Check that DEAPI_API_KEY is set to a valid, active DeAPI personal access token.'
        : '';
    return new DeapiHttpError(
      `DeAPI authentication failed (${errorCode || 'unauthorized'}): ${message}. ${hint}`.trim(),
      { statusCode: 401, errorCode, retryable: false }
    );
  }

  if (statusCode === 402) {
    return new DeapiHttpError(
      `DeAPI API key spend limit reached (${errorCode || 'key_limit_exceeded'}): ${message}`,
      { statusCode: 402, errorCode, retryable: false }
    );
  }

  if (statusCode === 403) {
    return new DeapiHttpError(`DeAPI access forbidden: ${message}`, {
      statusCode: 403,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 404) {
    return new DeapiHttpError(`DeAPI resource not found: ${message}`, {
      statusCode: 404,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 410) {
    const replacement = typeof payload.replacement === 'string' ? payload.replacement : undefined;
    const extra = replacement ? ` Suggested replacement model: '${replacement}'.` : '';
    return new DeapiHttpError(`Selected DeAPI model is retired: ${message}.${extra}`, {
      statusCode: 410,
      errorCode: errorCode || 'model_retired',
      retryable: Boolean(replacement),
      replacementModel: replacement,
    });
  }

  if (statusCode === 413) {
    return new DeapiHttpError("Uploaded image exceeds DeAPI's 10 MB payload limit.", {
      statusCode: 413,
      errorCode,
      retryable: false,
    });
  }

  if (statusCode === 422) {
    if (errorCode === 'insufficient_balance') {
      return new DeapiHttpError(
        `DeAPI account has insufficient credits (insufficient_balance): ${message}`,
        { statusCode: 422, errorCode: 'insufficient_balance', retryable: false }
      );
    }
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
    return new DeapiHttpError(`DeAPI parameter validation failed: ${message}${suffix}`, {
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
    return new DeapiHttpError(msg, {
      statusCode: 429,
      errorCode: 'rate_limit_exceeded',
      retryable,
      rateLimitType: rlType,
      retryAfter,
    });
  }

  return new DeapiHttpError(
    statusCode >= 500
      ? `DeAPI upstream server error (HTTP ${statusCode}): ${message}`
      : `DeAPI unexpected error (HTTP ${statusCode}): ${message}`,
    { statusCode, errorCode, retryable: statusCode >= 500 }
  );
}

function sendDeapiHttpError(res: Response, err: DeapiHttpError): void {
  if (err.statusCode === 429 && err.retryAfter) {
    res.setHeader('Retry-After', String(err.retryAfter));
  }
  res.status(err.statusCode).json({
    detail: err.message,
    code: err.errorCode || null,
    retryable: err.retryable,
    rate_limit_type: err.rateLimitType || null,
    retry_after: err.retryAfter ?? null,
  });
}

async function fetchLiveDeapiModels(forceRefresh = false): Promise<DeapiModelSpec[]> {
  const apiKey = getDeapiApiKey();
  const baseUrl = getDeapiBaseUrl();

  if (!apiKey) {
    throw new DeapiHttpError(
      'DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY in Vercel Environment Variables to connect DeAPI.',
      { statusCode: 503, errorCode: 'missing_key', retryable: false }
    );
  }

  const keyHash = hashCacheKey(baseUrl, apiKey);
  const now = Date.now();
  if (!forceRefresh && cachedModels && cachedModels.keyHash === keyHash && now < cachedModels.expiresAt) {
    return cachedModels.models;
  }

  const collected: DeapiModelSpec[] = [];
  let page = 1;

  while (true) {
    const url = new URL(`${baseUrl}/api/v2/models`);
    url.searchParams.set('limit', '50');
    url.searchParams.set('page', String(page));
    url.searchParams.set('filter[inference_types]', 'img2video');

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
      throw new DeapiHttpError(
        `Could not connect to DeAPI models endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
        { statusCode: 502, retryable: true }
      );
    }

    if (!resp.ok) {
      throw await parseDeapiErrorResponse(resp);
    }

    const body = (await resp.json()) as {
      data?: Array<Record<string, unknown>>;
      meta?: { last_page?: number };
    };
    const items = Array.isArray(body.data) ? body.data : [];

    for (const raw of items) {
      const info = (raw.info && typeof raw.info === 'object' ? raw.info : {}) as Record<string, unknown>;
      const inferenceTypes = Array.isArray(raw.inference_types)
        ? raw.inference_types.map(String)
        : [];
      if (inferenceTypes.length === 0 || inferenceTypes.includes('img2video')) {
        collected.push({
          slug: String(raw.slug || ''),
          name: String(raw.name || raw.slug || ''),
          status: String(raw.status || 'standard_model'),
          inference_types: inferenceTypes,
          limits: ((info.limits && typeof info.limits === 'object' ? info.limits : {}) as Record<
            string,
            number | undefined
          >),
          features: ((info.features && typeof info.features === 'object' ? info.features : {}) as Record<
            string,
            boolean | undefined
          >),
          defaults: ((info.defaults && typeof info.defaults === 'object' ? info.defaults : {}) as Record<
            string,
            number | string | undefined
          >),
        });
      }
    }

    const lastPage = Number(body.meta?.last_page || 1);
    if (page >= lastPage) break;
    page += 1;
  }

  cachedModels = {
    keyHash,
    expiresAt: now + MODELS_CACHE_TTL_MS,
    models: collected,
  };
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

function resolveAnimationParams(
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
      defaults.frames ?? Math.min(maxFrames, Math.max(minFrames, chosenFps * 4))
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

// Inspect magic bytes and dimensions without native image binaries
function inspectUploadedImage(buf: Buffer): { mime: string; ext: string; width?: number; height?: number } | null {
  if (buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : undefined;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : undefined;
    return { mime: 'image/png', ext: '.png', width, height };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    let width: number | undefined;
    let height: number | undefined;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 < buf.length) {
          height = buf.readUInt16BE(offset + 3);
          width = buf.readUInt16BE(offset + 5);
        }
        break;
      }
      offset += segLen;
    }
    return { mime: 'image/jpeg', ext: '.jpg', width, height };
  }

  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    let width: number | undefined;
    let height: number | undefined;
    const chunkType = buf.toString('ascii', 12, 16);
    if (chunkType === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunkType === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunkType === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { mime: 'image/webp', ext: '.webp', width, height };
  }

  // GIF: GIF87a or GIF89a
  const gifHdr = buf.toString('ascii', 0, 6);
  if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return { mime: 'image/gif', ext: '.gif', width, height };
  }

  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    const width = buf.readInt32LE(18);
    const height = Math.abs(buf.readInt32LE(22));
    return { mime: 'image/bmp', ext: '.bmp', width, height };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Stateless Signed Job Token (HMAC-SHA256) for Vercel Serverless
// ---------------------------------------------------------------------------

interface SignedClipEntry {
  r: string; // DeAPI request_id
  p?: string; // preset
  cp?: string; // custom_prompt
  n: string; // filename
}

interface SignedJobPayload {
  v: 1;
  c: string; // created_at ISO
  m: string; // model
  s: Record<string, unknown>; // settings
  k: SignedClipEntry[];
}

function createSignedJobToken(payload: SignedJobPayload): string {
  const secret = getSigningSecret();
  if (!secret) {
    throw new DeapiHttpError('Server signing secret unavailable because DEAPI_API_KEY is unset.', {
      statusCode: 503,
    });
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `v1.${encoded}.${sig}`;
}

function verifySignedJobToken(token: string): SignedJobPayload | null {
  const secret = getSigningSecret();
  if (!secret || !token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;

  const [, encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }

  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedJobPayload;
    if (parsed && parsed.v === 1 && Array.isArray(parsed.k) && parsed.k.length > 0) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// DeAPI Request Submission & Status Polling Helpers
// ---------------------------------------------------------------------------

async function submitDeapiAnimation(params: {
  buffer: Buffer;
  filename: string;
  mime: string;
  prompt: string;
  resolved: ReturnType<typeof resolveAnimationParams>;
  seed: number;
}): Promise<{ requestId: string; modelUsed: string }> {
  const apiKey = getDeapiApiKey();
  const baseUrl = getDeapiBaseUrl();

  let currentModel = params.resolved.model;
  let attempts = 0;

  while (attempts < 3) {
    attempts += 1;
    const formData = new FormData();
    formData.append('prompt', params.prompt);
    formData.append('model', currentModel);
    formData.append('width', String(params.resolved.width));
    formData.append('height', String(params.resolved.height));
    formData.append('seed', String(params.seed));
    formData.append('frames', String(params.resolved.frames));
    formData.append('fps', String(params.resolved.fps));
    if (params.resolved.steps !== undefined) {
      formData.append('steps', String(params.resolved.steps));
    }
    if (params.resolved.guidance !== undefined) {
      formData.append('guidance', String(params.resolved.guidance));
    }
    if (params.resolved.negative_prompt) {
      formData.append('negative_prompt', params.resolved.negative_prompt);
    }

    const blob = new Blob([new Uint8Array(params.buffer)], { type: params.mime });
    formData.append('first_frame_image', blob, params.filename);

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
      if (attempts < 2) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      throw new DeapiHttpError(
        `Failed to reach DeAPI animation endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
        { statusCode: 502, retryable: true }
      );
    }

    if (resp.ok) {
      const body = (await resp.json()) as { data?: { request_id?: string } };
      const requestId = body.data?.request_id;
      if (!requestId) {
        throw new DeapiHttpError('DeAPI animations response missing data.request_id.', {
          statusCode: 502,
          retryable: true,
        });
      }
      return { requestId: String(requestId), modelUsed: currentModel };
    }

    const err = await parseDeapiErrorResponse(resp);
    if (err.statusCode === 410 && err.replacementModel && attempts < 2) {
      currentModel = err.replacementModel;
      continue;
    }
    if (err.statusCode === 429 && err.retryable && attempts < 3) {
      const retrySec = err.retryAfter ?? 3;
      // If wait is short (<= 12s), absorb it inside the serverless invocation;
      // otherwise surface structured 429 immediately so the client waits cleanly without timing out.
      if (retrySec <= 12) {
        const waitMs = Math.min(12500, Math.max(800, retrySec * 1000 + 350));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
    if (err.statusCode >= 500 && attempts < 2) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    throw err;
  }

  throw new DeapiHttpError('DeAPI animation submission failed after retries.', {
    statusCode: 502,
    retryable: true,
  });
}

const DONE_STATUSES = new Set(['done', 'completed', 'finished', 'succeeded', 'success']);
const ERROR_STATUSES = new Set(['error', 'failed', 'cancelled', 'canceled', 'rejected']);
const PROCESSING_STATUSES = new Set(['processing', 'in_progress', 'running', 'rendering', 'active']);

interface DeapiRemoteJobData {
  status?: string;
  progress?: number | string;
  result_url?: string;
  video_url?: string;
  output_url?: string;
  url?: string;
  output?: string | { url?: string; video_url?: string; result_url?: string };
  results?: Array<string | { url?: string; result_url?: string; video_url?: string }>;
  error_code?: string;
  error_reason?: string;
  message?: string;
  refunded?: boolean;
}

function extractDeapiResultUrl(
  data?: DeapiRemoteJobData | null,
  rawBody?: Record<string, unknown> | null
): string | undefined {
  const candidates: unknown[] = [];
  for (const src of [data as Record<string, unknown> | undefined, rawBody]) {
    if (!src || typeof src !== 'object') continue;
    candidates.push(src.result_url, src.video_url, src.output_url, src.url);
    if (typeof src.output === 'string') {
      candidates.push(src.output);
    } else if (src.output && typeof src.output === 'object') {
      const outObj = src.output as Record<string, unknown>;
      candidates.push(outObj.url, outObj.video_url, outObj.result_url);
    }
    if (Array.isArray(src.results) && src.results.length > 0) {
      const first = src.results[0];
      if (typeof first === 'string') {
        candidates.push(first);
      } else if (first && typeof first === 'object') {
        const firstObj = first as Record<string, unknown>;
        candidates.push(firstObj.url, firstObj.result_url, firstObj.video_url);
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

function parseRemoteProgress(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const num = Number(raw.replace('%', '').trim());
    if (Number.isFinite(num)) return num;
  }
  return 0;
}

async function fetchDeapiJobStatus(requestId: string): Promise<DeapiRemoteJobData> {
  const apiKey = getDeapiApiKey();
  const baseUrl = getDeapiBaseUrl();

  if (!apiKey) {
    throw new DeapiHttpError('DEAPI_API_KEY is not configured on the server.', {
      statusCode: 503,
      errorCode: 'missing_key',
    });
  }

  const resp = await fetch(`${baseUrl}/api/v2/jobs/${encodeURIComponent(requestId)}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!resp.ok) {
    throw await parseDeapiErrorResponse(resp);
  }

  const body = (await resp.json()) as Record<string, unknown>;
  const data = ((body.data && typeof body.data === 'object' ? body.data : body) || {}) as DeapiRemoteJobData;
  const extractedUrl = extractDeapiResultUrl(data, body);
  if (extractedUrl && !data.result_url) {
    data.result_url = extractedUrl;
  }
  return data;
}

// ---------------------------------------------------------------------------
// SSRF Validation for Remote Result Video Streaming
// ---------------------------------------------------------------------------

function isPrivateOrBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrBlockedIp(lower.slice(7));
    }
    return false;
  }
  return false;
}

function assertSafeVideoResultUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DeapiHttpError('DeAPI returned an invalid result_url.', { statusCode: 502 });
  }

  if (parsed.protocol !== 'https:') {
    throw new DeapiHttpError('Blocked non-HTTPS video result URL.', { statusCode: 502 });
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrBlockedIp(host.replace(/^\[|\]$/g, ''))
  ) {
    throw new DeapiHttpError('Blocked unsafe video host.', { statusCode: 403 });
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// Express App & Routes (supports both `/api/*` and bare `/*` paths)
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '1mb' }));

// CORS configuration matching app/main.py
const configuredOrigins = [
  ...(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  ...(process.env.APP_URL ? [process.env.APP_URL.trim()] : []),
  ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL.trim()}`] : []),
];

app.use((req: Request, res: Response, next: NextFunction) => {
  const reqOrigin = req.headers.origin;
  if (configuredOrigins.length > 0) {
    if (reqOrigin && configuredOrigins.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: MAX_IMAGES,
    fileSize: DEAPI_MAX_IMAGE_BYTES,
  },
});

const apiRouter = express.Router();

apiRouter.get('/health', (_req: Request, res: Response) => {
  const deapiConfigured = Boolean(getDeapiApiKey());
  res.status(200).json({
    status: deapiConfigured ? 'healthy' : 'degraded',
    ffmpeg_available: false,
    deapi_configured: deapiConfigured,
    provider: 'deapi',
    runtime: 'vercel-serverless',
    capabilities: {
      multi_clip_stitching: false,
      offline_kenburns: false,
      serverless: true,
      max_upload_mb: 4.5,
    },
  });
});

apiRouter.get('/providers', (_req: Request, res: Response) => {
  const deapiReady = Boolean(getDeapiApiKey());
  res.status(200).json({
    default: 'deapi',
    providers: [
      {
        id: 'deapi',
        name: 'DeAPI AI (Image-to-Video)',
        description: 'Realistic AI property walkthrough generation via DeAPI v2 (/api/v2/videos/animations).',
        is_available: deapiReady,
        offline: false,
      },
    ],
  });
});

apiRouter.get('/models', async (req: Request, res: Response) => {
  const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';
  const defaultModel = getDefaultModel();
  const deapiConfigured = Boolean(getDeapiApiKey());

  try {
    const models = await fetchLiveDeapiModels(forceRefresh);
    if (!forceRefresh) {
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    }
    res.status(200).json({
      is_live: true,
      source: 'live',
      deapi_configured: true,
      default_model: defaultModel,
      error: null,
      models,
    });
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      if (err.statusCode === 429 && err.retryAfter) {
        res.setHeader('Retry-After', String(err.retryAfter));
      }
      res.status(err.statusCode).json({
        is_live: false,
        source: deapiConfigured ? 'error' : 'unconfigured',
        deapi_configured: deapiConfigured,
        default_model: defaultModel,
        error: err.message,
        models: [],
      });
      return;
    }
    res.status(502).json({
      is_live: false,
      source: 'error',
      deapi_configured: deapiConfigured,
      default_model: defaultModel,
      error: redactSecrets(err instanceof Error ? err.message : 'Failed to fetch DeAPI models.'),
      models: [],
    });
  }
});

apiRouter.get('/presets', (_req: Request, res: Response) => {
  res.status(200).json({
    presets: REAL_ESTATE_PRESETS,
    default_negative_prompt: DEFAULT_NEGATIVE_PROMPT,
  });
});

function parseOptionalInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

function parseOptionalFloat(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

async function resolveModelSpecSafe(
  chosenModelSlug: string,
  hasClientResolvedParams: boolean
): Promise<DeapiModelSpec | undefined> {
  // Reuse warm cache if available; avoid burning an extra DeAPI RPM call when the frontend already sent resolved params
  const apiKey = getDeapiApiKey();
  const baseUrl = getDeapiBaseUrl();
  const keyHash = hashCacheKey(baseUrl, apiKey);
  if (cachedModels && cachedModels.keyHash === keyHash && Date.now() < cachedModels.expiresAt) {
    return cachedModels.models.find((m) => m.slug === chosenModelSlug);
  }
  if (hasClientResolvedParams) {
    return undefined;
  }
  try {
    const liveModels = await fetchLiveDeapiModels(false);
    return liveModels.find((m) => m.slug === chosenModelSlug);
  } catch (err: unknown) {
    // Only fail fast on auth/forbidden errors; if /models hits 429 or transient 5xx, proceed with safe defaults
    if (err instanceof DeapiHttpError && (err.statusCode === 401 || err.statusCode === 403)) {
      throw err;
    }
    return undefined;
  }
}

function validateInspectedImages(files: Express.Multer.File[]): {
  inspected: Array<{ file: Express.Multer.File; mime: string; filename: string }>;
  validationErrors: Array<{ file: string; reason: string }>;
} {
  const inspected: Array<{ file: Express.Multer.File; mime: string; filename: string }> = [];
  const validationErrors: Array<{ file: string; reason: string }> = [];

  for (const file of files) {
    const name = file.originalname || 'photo.jpg';
    if (!file.buffer || file.buffer.length === 0) {
      validationErrors.push({ file: name, reason: 'Empty file uploaded.' });
      continue;
    }
    if (file.buffer.length > DEAPI_MAX_IMAGE_BYTES) {
      validationErrors.push({
        file: name,
        reason: `File exceeds DeAPI maximum size of 10 MB.`,
      });
      continue;
    }
    const meta = inspectUploadedImage(file.buffer);
    if (!meta) {
      validationErrors.push({
        file: name,
        reason: 'Unsupported or corrupted image format. Upload JPEG, PNG, WebP, GIF, or BMP.',
      });
      continue;
    }
    if (
      meta.width !== undefined &&
      meta.height !== undefined &&
      (meta.width < DEAPI_MIN_IMAGE_PX || meta.height < DEAPI_MIN_IMAGE_PX)
    ) {
      validationErrors.push({
        file: name,
        reason: `Image dimensions ${meta.width}x${meta.height}px are below DeAPI minimum (${DEAPI_MIN_IMAGE_PX}px).`,
      });
      continue;
    }
    if (
      meta.width !== undefined &&
      meta.height !== undefined &&
      (meta.width > DEAPI_MAX_IMAGE_PX || meta.height > DEAPI_MAX_IMAGE_PX)
    ) {
      validationErrors.push({
        file: name,
        reason: `Image dimensions ${meta.width}x${meta.height}px exceed DeAPI maximum (${DEAPI_MAX_IMAGE_PX}px).`,
      });
      continue;
    }
    const baseName = name.replace(/\.[^.]+$/, '') || 'scene';
    inspected.push({
      file,
      mime: meta.mime,
      filename: `${baseName}${meta.ext}`,
    });
  }

  return { inspected, validationErrors };
}

function multerUploadMiddleware(req: Request, res: Response, next: NextFunction) {
  upload.array('files', MAX_IMAGES)(req, res, (err: unknown) => {
    if (err instanceof MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 422;
      res.status(status).json({
        detail:
          err.code === 'LIMIT_FILE_SIZE'
            ? 'Uploaded image exceeds maximum size limit.'
            : `Upload error: ${err.message}`,
      });
      return;
    }
    if (err) {
      next(err);
      return;
    }
    next();
  });
}

// Single-scene serverless submission endpoint (prevents 4.5 MB multi-photo body overflow & enables per-clip 429 cooldowns)
apiRouter.post('/jobs/clip', multerUploadMiddleware, async (req: Request, res: Response) => {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) || [];
    if (files.length === 0) {
      res.status(422).json({
        detail: {
          message: 'No file uploaded',
          errors: [{ file: 'files', reason: 'A scene image file is required.' }],
        },
      });
      return;
    }

    if (!getDeapiApiKey()) {
      res.status(503).json({
        detail:
          'DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY in Vercel Environment Variables to generate walkthrough videos.',
      });
      return;
    }

    const { inspected, validationErrors } = validateInspectedImages([files[0]]);
    if (validationErrors.length > 0) {
      res.status(422).json({
        detail: {
          message: 'Image validation failed',
          errors: validationErrors,
        },
      });
      return;
    }

    const body = (req.body || {}) as Record<string, string | undefined>;
    const chosenModelSlug = (body.model || getDefaultModel()).trim();
    const hasClientResolved = Boolean(body.width && body.height && body.frames && body.fps);
    const modelSpec = await resolveModelSpecSafe(chosenModelSlug, hasClientResolved);

    const resolvedParams = resolveAnimationParams(modelSpec, chosenModelSlug, {
      width: parseOptionalInt(body.width),
      height: parseOptionalInt(body.height),
      aspectRatio: body.aspect_ratio,
      durationS: parseOptionalFloat(body.duration_s),
      frames: parseOptionalInt(body.frames),
      fps: parseOptionalInt(body.fps),
      steps: parseOptionalInt(body.steps),
      guidance: parseOptionalFloat(body.guidance),
      negativePrompt: body.negative_prompt,
    });

    const sceneIndex = Math.max(0, parseOptionalInt(body.scene_index) ?? 0);
    const totalScenes = Math.max(1, parseOptionalInt(body.total_scenes) ?? 1);
    const scenePreset = (body.preset || 'cinematic_room_reveal').trim();
    const sceneCustom = body.custom_prompt?.trim() || undefined;
    const prompt = enhanceRealEstatePrompt(scenePreset, sceneCustom, sceneIndex, totalScenes);

    const item = inspected[0];
    const submitted = await submitDeapiAnimation({
      buffer: item.file.buffer,
      filename: item.filename,
      mime: item.mime,
      prompt,
      resolved: resolvedParams,
      seed: 42 + sceneIndex,
    });

    res.status(201).json({
      request_id: submitted.requestId,
      model_used: submitted.modelUsed,
      preset: scenePreset,
      filename: item.filename.slice(0, 24),
      resolved: {
        width: resolvedParams.width,
        height: resolvedParams.height,
        frames: resolvedParams.frames,
        fps: resolvedParams.fps,
      },
    });
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      sendDeapiHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to submit clip to DeAPI.'),
    });
  }
});

// Mint signed walkthrough job token once all individual scene clips are queued on DeAPI
apiRouter.post('/jobs/finalize', (req: Request, res: Response) => {
  try {
    if (!getDeapiApiKey()) {
      res.status(503).json({
        detail:
          'DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY in Vercel Environment Variables to generate walkthrough videos.',
      });
      return;
    }

    const body = (req.body || {}) as {
      model?: string;
      settings?: Record<string, unknown>;
      clips?: Array<{ r?: string; p?: string; n?: string }>;
    };

    if (!Array.isArray(body.clips) || body.clips.length === 0 || body.clips.length > MAX_IMAGES) {
      res.status(422).json({ detail: 'At least one submitted DeAPI clip is required to finalize a job.' });
      return;
    }

    const normalizedClips: SignedClipEntry[] = body.clips.map((c, idx) => {
      const reqId = typeof c?.r === 'string' ? c.r.trim() : '';
      if (!reqId) {
        throw new DeapiHttpError(`Clip #${idx + 1} is missing a valid DeAPI request_id.`, {
          statusCode: 422,
        });
      }
      return {
        r: reqId,
        p: typeof c.p === 'string' ? c.p.slice(0, 48) : undefined,
        n: typeof c.n === 'string' && c.n.trim() ? c.n.trim().slice(0, 24) : `scene_${idx + 1}.jpg`,
      };
    });

    const tokenPayload: SignedJobPayload = {
      v: 1,
      c: new Date().toISOString(),
      m: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : getDefaultModel(),
      s: body.settings && typeof body.settings === 'object' ? body.settings : {},
      k: normalizedClips,
    };

    const jobId = createSignedJobToken(tokenPayload);
    res.status(201).json({ job_id: jobId });
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      sendDeapiHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to finalize walkthrough job.'),
    });
  }
});

apiRouter.post('/jobs', multerUploadMiddleware, async (req: Request, res: Response) => {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) || [];
    if (files.length === 0) {
      res.status(422).json({
        detail: {
          message: 'No files uploaded',
          errors: [{ file: 'files', reason: 'No image files provided. At least 1 image is required.' }],
        },
      });
      return;
    }

    const body = (req.body || {}) as Record<string, string | undefined>;
    const provider = (body.provider || 'deapi').trim().toLowerCase();

    if (provider !== 'deapi') {
      res.status(400).json({
        detail:
          provider === 'ffmpeg'
            ? 'FFmpeg is not supported on Vercel Serverless. Walkthrough AI uses DeAPI AI.'
            : `Invalid provider '${provider}'. Allowed providers: ['deapi'].`,
      });
      return;
    }

    if (!getDeapiApiKey()) {
      res.status(503).json({
        detail:
          'DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY in Vercel Environment Variables to generate walkthrough videos.',
      });
      return;
    }

    let sceneOverrides: Array<{ preset?: string; custom_prompt?: string }> = [];
    if (body.scene_settings_json) {
      try {
        const parsed = JSON.parse(body.scene_settings_json);
        if (!Array.isArray(parsed)) {
          throw new Error('scene_settings_json must be a JSON array.');
        }
        sceneOverrides = parsed.map((item) =>
          item && typeof item === 'object' ? (item as { preset?: string; custom_prompt?: string }) : {}
        );
      } catch (err: unknown) {
        res.status(400).json({
          detail: `Invalid scene_settings_json: ${err instanceof Error ? err.message : 'parse error'}`,
        });
        return;
      }
    }

    // Validate all uploaded images before calling DeAPI
    const { inspected, validationErrors } = validateInspectedImages(files);

    if (validationErrors.length > 0) {
      res.status(422).json({
        detail: {
          message: 'Image validation failed',
          errors: validationErrors,
        },
      });
      return;
    }

    const chosenModelSlug = (body.model || getDefaultModel()).trim();
    const hasClientResolved = Boolean(body.width && body.height && body.frames && body.fps);
    const modelSpec = await resolveModelSpecSafe(chosenModelSlug, hasClientResolved);

    const resolvedParams = resolveAnimationParams(modelSpec, chosenModelSlug, {
      width: parseOptionalInt(body.width),
      height: parseOptionalInt(body.height),
      aspectRatio: body.aspect_ratio,
      durationS: parseOptionalFloat(body.duration_s),
      frames: parseOptionalInt(body.frames),
      fps: parseOptionalInt(body.fps),
      steps: parseOptionalInt(body.steps),
      guidance: parseOptionalFloat(body.guidance),
      negativePrompt: body.negative_prompt,
    });

    const globalPreset = (body.preset || 'cinematic_room_reveal').trim();
    const globalCustomPrompt = body.custom_prompt?.trim() || undefined;
    const totalScenes = inspected.length;

    const clips: SignedClipEntry[] = [];
    let actualModelUsed = resolvedParams.model;

    for (let idx = 0; idx < totalScenes; idx += 1) {
      if (idx > 0) {
        await new Promise((r) => setTimeout(r, 1200));
      }
      const item = inspected[idx];
      const override = idx < sceneOverrides.length ? sceneOverrides[idx] : {};
      const scenePreset = (override.preset || globalPreset).trim();
      const sceneCustom = override.custom_prompt?.trim() || globalCustomPrompt;
      const prompt = enhanceRealEstatePrompt(scenePreset, sceneCustom, idx, totalScenes);

      const submitted = await submitDeapiAnimation({
        buffer: item.file.buffer,
        filename: item.filename,
        mime: item.mime,
        prompt,
        resolved: { ...resolvedParams, model: actualModelUsed },
        seed: 42 + idx,
      });
      actualModelUsed = submitted.modelUsed;

      clips.push({
        r: submitted.requestId,
        p: scenePreset,
        n: item.filename.slice(0, 24),
      });
    }

    const tokenPayload: SignedJobPayload = {
      v: 1,
      c: new Date().toISOString(),
      m: actualModelUsed,
      s: {
        aspect_ratio: body.aspect_ratio,
        width: resolvedParams.width,
        height: resolvedParams.height,
        frames: resolvedParams.frames,
        fps: resolvedParams.fps,
        preset: globalPreset,
      },
      k: clips,
    };

    const jobId = createSignedJobToken(tokenPayload);
    res.status(201).json({ job_id: jobId });
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      sendDeapiHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to create walkthrough job.'),
    });
  }
});

apiRouter.get('/jobs/:jobId', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;
  const payload = verifySignedJobToken(jobId);
  if (!payload) {
    res.status(404).json({ detail: `Job '${jobId}' not found.` });
    return;
  }

  try {
    const statuses = await Promise.all(
      payload.k.map(async (clip, idx) => {
        try {
          const data = await fetchDeapiJobStatus(clip.r);
          return { idx, ok: true as const, data };
        } catch (err: unknown) {
          return {
            idx,
            ok: false as const,
            error: err instanceof Error ? redactSecrets(err.message) : 'Failed to poll DeAPI job',
          };
        }
      })
    );

    const images = payload.k.map((clip, idx) => ({
      id: `scene-${idx}`,
      job_id: jobId,
      order_index: idx,
      path: clip.n,
      motion_hint: clip.p || null,
      preset: clip.p || null,
      custom_prompt: clip.cp || null,
    }));

    const perClipProgress = payload.k.map((clip, idx) => {
      const result = statuses[idx];
      if (!result.ok) {
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'failed' as const,
          path: null,
          error: result.error,
          provider_used: 'deapi',
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: null,
          remote_result_url: null,
        };
      }

      const remoteStatus = String(result.data.status || '').trim().toLowerCase();
      const rawProgress = parseRemoteProgress(result.data.progress);
      const extractedUrl = extractDeapiResultUrl(result.data) || null;

      if (DONE_STATUSES.has(remoteStatus)) {
        if (!extractedUrl) {
          return {
            id: `clip-${idx}`,
            job_id: jobId,
            image_id: `scene-${idx}`,
            status: 'failed' as const,
            path: null,
            error: `DeAPI job ${clip.r} completed without a video result URL.`,
            provider_used: 'deapi',
            fallback_used: null,
            remote_request_id: clip.r,
            remote_progress: rawProgress,
            remote_result_url: null,
          };
        }
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'completed' as const,
          path: `/api/jobs/${jobId}/video?clip=${idx}`,
          error: null,
          provider_used: 'deapi',
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: 100,
          remote_result_url: extractedUrl,
        };
      }

      if (ERROR_STATUSES.has(remoteStatus)) {
        const reason =
          result.data.error_reason ||
          result.data.error_code ||
          result.data.message ||
          (remoteStatus.startsWith('cancel') ? 'JOB_CANCELLED' : 'PROCESSING_FAILED');
        const refundedNote = result.data.refunded ? ' (credits refunded)' : '';
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'failed' as const,
          path: null,
          error: `DeAPI clip generation failed (${reason})${refundedNote}.`,
          provider_used: 'deapi',
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: rawProgress,
          remote_result_url: null,
        };
      }

      const isGenerating = PROCESSING_STATUSES.has(remoteStatus) || rawProgress > 0;
      return {
        id: `clip-${idx}`,
        job_id: jobId,
        image_id: `scene-${idx}`,
        status: (isGenerating ? 'generating' : 'queued') as 'generating' | 'queued',
        path: null,
        error: null,
        provider_used: 'deapi',
        fallback_used: null,
        remote_request_id: clip.r,
        remote_progress: rawProgress,
        remote_result_url: null,
      };
    });

    const failedClips = perClipProgress.filter((c) => c.status === 'failed');
    const allCompleted = perClipProgress.every((c) => c.status === 'completed');
    const anyGenerating = perClipProgress.some((c) => c.status === 'generating' || c.status === 'completed');

    let overallStatus: 'queued' | 'processing' | 'completed' | 'failed' = anyGenerating
      ? 'processing'
      : 'queued';
    let jobError: string | null = null;
    if (failedClips.length > 0) {
      overallStatus = 'failed';
      jobError = failedClips.map((c) => c.error).filter(Boolean).join('; ');
    } else if (allCompleted) {
      overallStatus = 'completed';
    }

    const clipUrls = allCompleted
      ? payload.k.map((_, idx) => `/api/jobs/${jobId}/video?clip=${idx}`)
      : [];
    const resultUrls = allCompleted
      ? perClipProgress.map((c) => c.remote_result_url).filter((u): u is string => Boolean(u))
      : [];

    res.status(200).json({
      id: jobId,
      jobId,
      status: overallStatus,
      provider: 'deapi',
      model: payload.m,
      settings: payload.s,
      error: jobError,
      output_url: allCompleted ? `/api/jobs/${jobId}/video?clip=0` : null,
      videoUrl: allCompleted ? (resultUrls[0] || `/api/jobs/${jobId}/video?clip=0`) : null,
      thumbnailUrl: null,
      clip_urls: clipUrls,
      result_urls: resultUrls,
      created_at: payload.c,
      images,
      per_clip_progress: perClipProgress,
    });
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      sendDeapiHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to poll DeAPI job status.'),
    });
  }
});

apiRouter.get('/jobs/:jobId/video', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;
  const payload = verifySignedJobToken(jobId);
  if (!payload) {
    res.status(404).json({ detail: `Job '${jobId}' not found.` });
    return;
  }

  const rawClip = req.query.clip !== undefined ? Number(req.query.clip) : 0;
  if (!Number.isInteger(rawClip) || rawClip < 0 || rawClip >= payload.k.length) {
    res.status(400).json({ detail: 'Invalid clip index requested.' });
    return;
  }

  const clip = payload.k[rawClip];
  const forceDownload = String(req.query.download || '') === '1';

  try {
    const jobData = await fetchDeapiJobStatus(clip.r);
    const remoteStatus = String(jobData.status || '').trim().toLowerCase();
    if (!DONE_STATUSES.has(remoteStatus)) {
      res.status(400).json({
        detail: `Video is not ready. Current DeAPI job status is '${jobData.status || 'pending'}'.`,
      });
      return;
    }
    const resolvedResultUrl = extractDeapiResultUrl(jobData);
    if (!resolvedResultUrl) {
      res.status(502).json({ detail: 'DeAPI reported job done without a valid video result_url.' });
      return;
    }

    let currentUrl = assertSafeVideoResultUrl(resolvedResultUrl);
    const forwardHeaders: Record<string, string> = {};
    if (typeof req.headers.range === 'string') {
      forwardHeaders.Range = req.headers.range;
    }

    let upstream = await fetch(currentUrl.toString(), {
      headers: forwardHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(45000),
    });

    // Follow up to 3 validated HTTPS redirects manually (prevents SSRF redirect bypass)
    let redirects = 0;
    while (upstream.status >= 300 && upstream.status < 400 && redirects < 3) {
      const loc = upstream.headers.get('location');
      if (!loc) break;
      const nextUrl = new URL(loc, currentUrl);
      currentUrl = assertSafeVideoResultUrl(nextUrl.toString());
      upstream = await fetch(currentUrl.toString(), {
        headers: forwardHeaders,
        redirect: 'manual',
        signal: AbortSignal.timeout(45000),
      });
      redirects += 1;
    }

    if (!upstream.ok && upstream.status !== 206) {
      res.status(502).json({
        detail: `Failed to retrieve generated clip from DeAPI CDN (HTTP ${upstream.status}).`,
      });
      return;
    }

    const contentLengthHeader = upstream.headers.get('content-length');
    const contentLengthNum = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    const isVercelServerless = Boolean(process.env.VERCEL);
    const SERVERLESS_SAFE_STREAM_BYTES = 3.8 * 1024 * 1024;

    // Vercel serverless functions reject response bodies > 4.5 MB with FUNCTION_PAYLOAD_TOO_LARGE.
    // Redirect cleanly to the fresh HTTPS result_url so browser <video> / downloads stream directly with 206 ranges.
    if (
      isVercelServerless &&
      (!Number.isFinite(contentLengthNum) || contentLengthNum > SERVERLESS_SAFE_STREAM_BYTES)
    ) {
      await upstream.body?.cancel().catch(() => undefined);
      res.redirect(307, currentUrl.toString());
      return;
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    res.setHeader(
      'Content-Disposition',
      `${forceDownload ? 'attachment' : 'inline'}; filename="walkthrough_scene_${rawClip + 1}.mp4"`
    );
    const acceptRanges = upstream.headers.get('accept-ranges') || 'bytes';
    res.setHeader('Accept-Ranges', acceptRanges);
    if (contentLengthHeader) res.setHeader('Content-Length', contentLengthHeader);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream);
    nodeStream.on('error', () => {
      if (!res.headersSent) {
        res.status(502).json({ detail: 'Stream interrupted while fetching video.' });
      } else {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err: unknown) {
    if (err instanceof DeapiHttpError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to stream walkthrough video.'),
    });
  }
});

apiRouter.put('/jobs/:jobId/order', (_req: Request, res: Response) => {
  res.status(400).json({
    detail: 'Reordering scenes after submission is not supported on stateless serverless deployments.',
  });
});

apiRouter.post('/jobs/:jobId/retry', (_req: Request, res: Response) => {
  res.status(400).json({
    detail:
      'Stateless serverless jobs do not retain uploaded images after submission. Please start a new walkthrough.',
  });
});

// Mount under both `/api` and `/` so rewrites work regardless of path normalization
app.use('/api', apiRouter);
app.use('/', apiRouter);

app.use((_req: Request, res: Response) => {
  res.status(404).json({ detail: 'API endpoint not found.' });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const msg = err instanceof Error ? redactSecrets(err.message) : 'Internal server error';
  res.status(500).json({ detail: msg });
});

export { app, apiRouter };
export default app;
