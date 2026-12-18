import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import express, { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import {
  DEAPI_MAX_IMAGE_BYTES,
  DEAPI_MAX_IMAGE_PX,
  DEAPI_MIN_IMAGE_PX,
  DeapiModelSpec,
  extractDeapiResultUrl,
  fetchDeapiModelsByType,
  invalidateDeapiModelCache,
  resolveDeapiAnimationParams,
} from './lib/deapiProvider.js';
import {
  isFfmpegAvailable,
  resolveOutputResolutionForAspect,
} from './lib/ffmpegStitcher.js';
import {
  computeAdaptiveClipDurationS,
  CROSSFADE_DURATION_S,
  getJobDir,
  isStatefulStorageEnabled,
  launchWalkthroughJobRunner,
  loadJobRecord,
  PersistedClipEntry,
  PersistedImageEntry,
  PersistedJobRecord,
  saveJobRecord,
  WALKTHROUGH_PRESERVATION_PROMPT,
} from './lib/jobStore.js';
import { getMediaProvider, listProviderDescriptors } from './lib/providerRegistry.js';
import {
  assertSafeRemoteUrl,
  getDeapiApiKey,
  getDefaultDeapiModel,
  getKieApiKey,
  getSigningSecret,
  ProviderHttpError,
  ProviderId,
  redactSecrets,
} from './lib/providerTypes.js';

const MAX_IMAGES = 50;

export function invalidateServerlessModelCache(): void {
  invalidateDeapiModelCache();
}

// ---------------------------------------------------------------------------
// Real Estate Camera Presets & Prompt Enhancement
// ---------------------------------------------------------------------------

const DEFAULT_NEGATIVE_PROMPT =
  'blurry, warped walls, bent doorframes, distorted architecture, flickering furniture, ' +
  'hallucinated objects, added items, removed furniture, sudden camera cuts, artificial oversaturation, jitter, people, text watermark';

export interface MotionPreset {
  id: string;
  name: string;
  description: string;
  motion_prompt: string;
}

const REAL_ESTATE_PRESETS: MotionPreset[] = [
  {
    id: 'slow_push_in',
    name: 'Slow Push-In',
    description: 'Smooth forward gimbal push-in keeping room architecture and furniture untouched.',
    motion_prompt: 'slow smooth forward camera push-in with steady architectural framing',
  },
  {
    id: 'slow_pan',
    name: 'Slow Horizontal Pan',
    description: 'Gentle horizontal pan across the space preserving exact geometry and decor.',
    motion_prompt: 'slow smooth horizontal camera pan across the room with steady gimbal stabilization',
  },
  {
    id: 'luxury_room_reveal',
    name: 'Luxury Room Reveal',
    description: 'Slow zoom-in with subtle horizontal movement unveiling architectural depth.',
    motion_prompt: 'smooth cinematic luxury room reveal gliding gently inward with subtle horizontal sweep',
  },
  {
    id: 'elegant_interior_showcase',
    name: 'Elegant Interior Showcase',
    description: 'Gentle zoom-out revealing more of the room layout and composition.',
    motion_prompt: 'elegant interior showcase camera pulling smoothly back to reveal full room proportions and finishes',
  },
  {
    id: 'architectural_focus',
    name: 'Architectural Focus',
    description: 'Controlled upward movement emphasizing ceiling lines and structural details.',
    motion_prompt: 'controlled architectural showcase gliding steadily upward and inward across structural details',
  },
  {
    id: 'living_room_cinematic',
    name: 'Living Room Cinematic',
    description: 'Slow diagonal movement with subtle zoom across seating and sightlines.',
    motion_prompt: 'slow diagonal Steadicam living room glide with subtle forward zoom and natural lighting',
  },
  {
    id: 'kitchen_showcase',
    name: 'Kitchen Showcase',
    description: 'Gentle horizontal pan highlighting islands, cabinetry, and countertops.',
    motion_prompt: 'silky horizontal kitchen pan gliding smoothly across islands, appliances, and cabinetry',
  },
  {
    id: 'bedroom_showcase',
    name: 'Bedroom Showcase',
    description: 'Slow zoom-in with calm, stable framing centered on the primary suite.',
    motion_prompt: 'calm slow forward dolly into primary bedroom preserving balanced natural composition',
  },
  {
    id: 'exterior_property_reveal',
    name: 'Exterior Property Reveal',
    description: 'Smooth zoom-out emphasizing the full building facade and curb appeal.',
    motion_prompt: 'composed exterior real estate reveal pulling back smoothly to showcase facade and architecture',
  },
  {
    id: 'garden_landscape',
    name: 'Garden & Landscape',
    description: 'Gentle pan across outdoor landscaping, patios, pools, and foliage.',
    motion_prompt: 'tranquil outdoor garden and landscape pan drifting gently across greenery and patio spaces',
  },
];

const PRESET_MAP = new Map<string, MotionPreset>(REAL_ESTATE_PRESETS.map((p) => [p.id, p]));
const LEGACY_PRESET_ALIASES: Record<string, string> = {
  cinematic_room_reveal: 'slow_push_in',
  luxury_property_showcase: 'luxury_room_reveal',
  slow_dolly_in: 'slow_push_in',
  smooth_pan: 'slow_pan',
  architectural_walkthrough: 'architectural_focus',
  exterior_reveal: 'exterior_property_reveal',
  garden_landscape_reveal: 'garden_landscape',
  static_cinematic_motion: 'slow_push_in',
  static_cinematic: 'slow_push_in',
  custom_movement: 'slow_push_in',
};

function enhanceRealEstatePrompt(
  presetId: string | undefined,
  customPrompt: string | undefined,
  sceneIndex: number,
  totalScenes: number,
  roomLabel?: string | null
): string {
  const mappedId = presetId ? LEGACY_PRESET_ALIASES[presetId] || presetId : undefined;
  const preset = mappedId ? PRESET_MAP.get(mappedId) : undefined;
  const fallbackMotion = sceneIndex % 2 === 0 ? REAL_ESTATE_PRESETS[0].motion_prompt : REAL_ESTATE_PRESETS[1].motion_prompt;
  const motionInstruction = preset ? preset.motion_prompt : fallbackMotion;

  const parts: string[] = [
    `Real estate walkthrough clip ${sceneIndex + 1} of ${Math.max(1, totalScenes)}${roomLabel ? ` (${roomLabel})` : ''}: ${motionInstruction}.`,
    `${WALKTHROUGH_PRESERVATION_PROMPT}.`,
  ];
  if (customPrompt && customPrompt.trim()) {
    parts.push(`Direction: ${customPrompt.trim().replace(/\.+$/, '')}.`);
  }
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Error Serializer & Binary Image Inspector
// ---------------------------------------------------------------------------

function sendProviderHttpError(res: Response, err: ProviderHttpError): void {
  if (err.statusCode === 429 && err.retryAfter) {
    res.setHeader('Retry-After', String(err.retryAfter));
  }
  res.status(err.statusCode).json({
    detail: err.message,
    provider: err.provider,
    code: err.errorCode || null,
    retryable: err.retryable,
    insufficient_credit: err.insufficientCredit,
    rate_limit_type: err.rateLimitType || null,
    retry_after: err.retryAfter ?? null,
  });
}

function inspectUploadedImage(buf: Buffer): { mime: string; ext: string; width?: number; height?: number } | null {
  if (buf.length < 12) return null;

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

  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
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

  const gifHdr = buf.toString('ascii', 0, 6);
  if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return { mime: 'image/gif', ext: '.gif', width, height };
  }

  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    const width = buf.readInt32LE(18);
    const height = Math.abs(buf.readInt32LE(22));
    return { mime: 'image/bmp', ext: '.bmp', width, height };
  }

  return null;
}

function validateInspectedImages(files: Express.Multer.File[]): {
  inspected: Array<{ file: Express.Multer.File; mime: string; filename: string; width?: number; height?: number }>;
  validationErrors: Array<{ file: string; reason: string }>;
} {
  const inspected: Array<{
    file: Express.Multer.File;
    mime: string;
    filename: string;
    width?: number;
    height?: number;
  }> = [];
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
        reason: 'File exceeds maximum upload size of 10 MB.',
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
        reason: `Image dimensions ${meta.width}x${meta.height}px are below minimum (${DEAPI_MIN_IMAGE_PX}px).`,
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
        reason: `Image dimensions ${meta.width}x${meta.height}px exceed maximum (${DEAPI_MAX_IMAGE_PX}px).`,
      });
      continue;
    }
    const baseName = name.replace(/\.[^.]+$/, '') || 'scene';
    inspected.push({
      file,
      mime: meta.mime,
      filename: `${baseName}${meta.ext}`,
      width: meta.width,
      height: meta.height,
    });
  }

  return { inspected, validationErrors };
}

// ---------------------------------------------------------------------------
// Stateless Signed Job Token (for VERCEL=1 Serverless Deployment)
// ---------------------------------------------------------------------------

interface SignedClipEntry {
  r: string; // remote task/request ID
  pr?: ProviderId; // provider ID
  p?: string; // preset
  cp?: string; // custom_prompt
  n: string; // filename
}

interface SignedJobPayload {
  v: 1;
  c: string;
  pr?: ProviderId;
  m: string;
  s: Record<string, unknown>;
  k: SignedClipEntry[];
}

function createSignedJobToken(payload: SignedJobPayload): string {
  const secret = getSigningSecret();
  if (!secret) {
    throw new ProviderHttpError(
      payload.pr || 'deapi',
      'Server signing secret unavailable because no provider API key is set.',
      { statusCode: 503 }
    );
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
// Helpers for Local File Streaming with Byte-Range Support
// ---------------------------------------------------------------------------

function streamLocalFileWithRanges(
  req: Request,
  res: Response,
  filePath: string,
  mimeType: string,
  downloadFilename: string,
  forceDownload: boolean
): void {
  const stat = fsSync.statSync(filePath);
  const fileSize = stat.size;
  const disposition = `${forceDownload ? 'attachment' : 'inline'}; filename="${downloadFilename}"`;

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', disposition);
  res.setHeader('Accept-Ranges', 'bytes');

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
    const start = startStr ? Math.max(0, parseInt(startStr, 10)) : 0;
    const end = endStr ? Math.min(fileSize - 1, parseInt(endStr, 10)) : fileSize - 1;
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < fileSize) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fsSync.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  fsSync.createReadStream(filePath).pipe(res);
}

async function streamRemoteUrl(
  req: Request,
  res: Response,
  providerId: ProviderId,
  remoteUrl: string,
  fallbackMime: string,
  downloadFilename: string,
  forceDownload: boolean
): Promise<void> {
  let currentUrl = assertSafeRemoteUrl(providerId, remoteUrl);
  const forwardHeaders: Record<string, string> = {};
  if (typeof req.headers.range === 'string') {
    forwardHeaders.Range = req.headers.range;
  }

  let upstream = await fetch(currentUrl.toString(), {
    headers: forwardHeaders,
    redirect: 'manual',
    signal: AbortSignal.timeout(45000),
  });

  let redirects = 0;
  while (upstream.status >= 300 && upstream.status < 400 && redirects < 3) {
    const loc = upstream.headers.get('location');
    if (!loc) break;
    currentUrl = assertSafeRemoteUrl(providerId, new URL(loc, currentUrl).toString());
    upstream = await fetch(currentUrl.toString(), {
      headers: forwardHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(45000),
    });
    redirects += 1;
  }

  if (!upstream.ok && upstream.status !== 206) {
    res.status(502).json({
      detail: `Failed to retrieve generated asset from upstream CDN (HTTP ${upstream.status}).`,
    });
    return;
  }

  const contentLengthHeader = upstream.headers.get('content-length');
  const contentLengthNum = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  const isVercelServerless = Boolean(process.env.VERCEL);
  const SERVERLESS_SAFE_STREAM_BYTES = 3.8 * 1024 * 1024;

  if (
    isVercelServerless &&
    (!Number.isFinite(contentLengthNum) || contentLengthNum > SERVERLESS_SAFE_STREAM_BYTES)
  ) {
    await upstream.body?.cancel().catch(() => undefined);
    res.redirect(307, currentUrl.toString());
    return;
  }

  res.status(upstream.status);
  res.setHeader('Content-Type', upstream.headers.get('content-type') || fallbackMime);
  res.setHeader(
    'Content-Disposition',
    `${forceDownload ? 'attachment' : 'inline'}; filename="${downloadFilename}"`
  );
  res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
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
      res.status(502).json({ detail: 'Stream interrupted while fetching asset.' });
    } else {
      res.end();
    }
  });
  nodeStream.pipe(res);
}

// ---------------------------------------------------------------------------
// Stateful Job Serializer (matches JobDetail interface expected by frontend)
// ---------------------------------------------------------------------------

function serializePersistedJob(job: PersistedJobRecord) {
  const ffmpegReady = isFfmpegAvailable();
  const hasStitchedVideo = Boolean(job.status === 'completed' && job.output_path && fsSync.existsSync(job.output_path));
  const clipUrls =
    job.status === 'completed'
      ? hasStitchedVideo && ffmpegReady
        ? [`/api/jobs/${job.id}/video`]
        : job.clips.map((_, idx) => `/api/jobs/${job.id}/video?clip=${idx}`)
      : [];

  const resultUrls = job.clips
    .map((c) => c.remote_result_url)
    .filter((u): u is string => Boolean(u));

  const perClipProgress = job.clips.map((c, idx) => ({
    id: c.id,
    job_id: job.id,
    image_id: c.image_id,
    status: c.status,
    path: c.status === 'completed' ? `/api/jobs/${job.id}/video?clip=${idx}` : null,
    error: c.error,
    insufficient_credit: Boolean(c.insufficient_credit),
    provider_used: c.provider_used,
    fallback_used: null,
    remote_request_id: c.remote_request_id,
    remote_progress: c.remote_progress,
    remote_result_url: c.remote_result_url,
  }));

  const completedCount = job.clips.filter((c) => c.status === 'completed').length;
  const activeIdx = Math.min(
    job.images.length,
    Math.max(1, job.current_clip_index || completedCount + (job.status === 'processing' ? 1 : 0))
  );

  return {
    id: job.id,
    jobId: job.id,
    status: job.status,
    provider: job.provider,
    model: job.model,
    settings: job.settings,
    error: job.error,
    progress_label:
      job.progress_label ||
      (job.status === 'completed'
        ? `Completed ${job.images.length} of ${job.images.length} clips`
        : `Clip ${activeIdx} of ${job.images.length}`),
    actual_duration_s: job.actual_duration_s,
    output_url: job.status === 'completed' ? (hasStitchedVideo && ffmpegReady ? `/api/jobs/${job.id}/video` : `/api/jobs/${job.id}/video?clip=0`) : null,
    videoUrl: job.status === 'completed' ? (hasStitchedVideo && ffmpegReady ? `/api/jobs/${job.id}/video` : `/api/jobs/${job.id}/video?clip=0`) : null,
    thumbnailUrl: null,
    clip_urls: clipUrls,
    result_urls: resultUrls,
    created_at: job.created_at,
    images: job.images.map((img) => ({
      id: img.id,
      job_id: img.job_id,
      order_index: img.order_index,
      path: img.filename,
      motion_hint: img.motion_hint,
      preset: img.preset,
      custom_prompt: img.custom_prompt,
      room_label: img.room_label,
    })),
    per_clip_progress: perClipProgress,
  };
}

// ---------------------------------------------------------------------------
// Express App & Middleware
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '2mb' }));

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

function multerUploadMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const handler = upload.array('files', MAX_IMAGES);
    handler(req, res, (err: unknown) => {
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
  };
}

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

const apiRouter = express.Router();

// ---------------------------------------------------------------------------
// Health, Providers, Models, Presets
// ---------------------------------------------------------------------------

apiRouter.get('/health', (_req: Request, res: Response) => {
  const deapiConfigured = Boolean(getDeapiApiKey());
  const kieConfigured = Boolean(getKieApiKey());
  const ffmpegAvailable = isFfmpegAvailable();
  const isServerless = Boolean(process.env.VERCEL === '1');

  res.status(200).json({
    status: deapiConfigured || kieConfigured ? 'healthy' : 'degraded',
    ffmpeg_available: ffmpegAvailable,
    deapi_configured: deapiConfigured,
    kie_configured: kieConfigured,
    provider: 'deapi',
    runtime: isServerless ? 'vercel-serverless' : 'node-express',
    capabilities: {
      multi_clip_stitching: ffmpegAvailable,
      offline_kenburns: false,
      serverless: isServerless,
      max_upload_mb: isServerless ? 4.5 : 10,
    },
  });
});

apiRouter.get('/providers', (_req: Request, res: Response) => {
  res.status(200).json({
    default: 'deapi',
    providers: listProviderDescriptors(),
  });
});

apiRouter.get('/models', async (req: Request, res: Response) => {
  const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';
  const defaultModel = getDefaultDeapiModel();
  const deapiConfigured = Boolean(getDeapiApiKey());

  try {
    const models = await fetchDeapiModelsByType('img2video', forceRefresh);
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
    if (err instanceof ProviderHttpError) {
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

// ---------------------------------------------------------------------------
// Walkthrough Video Generation Routes (Stateful + Serverless)
// ---------------------------------------------------------------------------

// Single-scene serverless submission endpoint (for VERCEL=1 payload limits & client cooldowns)
apiRouter.post('/jobs/clip', multerUploadMiddleware(), async (req: Request, res: Response) => {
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

    const body = (req.body || {}) as Record<string, string | undefined>;
    const providerId = ((body.provider || 'deapi').trim().toLowerCase()) as ProviderId;
    const provider = getMediaProvider(providerId);

    if (!provider.isConfigured()) {
      const envName = providerId === 'kie' ? 'KIE_API_KEY' : 'DEAPI_API_KEY';
      res.status(503).json({
        detail: `${envName} is not configured on the server. Add ${envName} to generate walkthrough videos.`,
      });
      return;
    }

    const { inspected, validationErrors } = validateInspectedImages([files[0]]);
    if (validationErrors.length > 0) {
      res.status(422).json({
        detail: { message: 'Image validation failed', errors: validationErrors },
      });
      return;
    }

    const sceneIndex = Math.max(0, parseOptionalInt(body.scene_index) ?? 0);
    const totalScenes = Math.max(1, parseOptionalInt(body.total_scenes) ?? 1);
    const scenePreset = (body.preset || 'slow_push_in').trim();
    const sceneCustom = body.custom_prompt?.trim() || undefined;
    const roomLabel = body.room_label?.trim() || undefined;
    const aspectRatio = (body.aspect_ratio || '16:9').trim();
    const adaptiveDuration = computeAdaptiveClipDurationS({
      clipCount: totalScenes,
      requestedDurationS: parseOptionalFloat(body.duration_s),
      provider: providerId,
    });

    const prompt = enhanceRealEstatePrompt(scenePreset, sceneCustom, sceneIndex, totalScenes, roomLabel);
    const item = inspected[0];

    const created = await provider.imageToVideo({
      imageBuffer: item.file.buffer,
      filename: item.filename,
      mime: item.mime,
      prompt,
      negativePrompt: body.negative_prompt || DEFAULT_NEGATIVE_PROMPT,
      durationS: adaptiveDuration,
      aspectRatio,
      width: parseOptionalInt(body.width),
      height: parseOptionalInt(body.height),
      frames: parseOptionalInt(body.frames),
      fps: parseOptionalInt(body.fps),
      steps: parseOptionalInt(body.steps),
      guidance: parseOptionalFloat(body.guidance),
      model: body.model?.trim(),
      seed: 42 + sceneIndex,
    });

    res.status(201).json({
      request_id: created.taskId,
      provider: provider.id,
      model_used: created.modelUsed,
      preset: scenePreset,
      filename: item.filename.slice(0, 24),
      resolved: {
        width: Number(created.resolved?.width ?? 1280),
        height: Number(created.resolved?.height ?? 720),
        frames: Number(created.resolved?.frames ?? Math.round(adaptiveDuration * 24)),
        fps: Number(created.resolved?.fps ?? 24),
        duration_s: Number(created.resolved?.duration ?? adaptiveDuration),
      },
    });
  } catch (err: unknown) {
    if (err instanceof ProviderHttpError) {
      sendProviderHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to submit clip.'),
    });
  }
});

// Mint signed walkthrough job token for stateless serverless mode
apiRouter.post('/jobs/finalize', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as {
      provider?: string;
      model?: string;
      settings?: Record<string, unknown>;
      clips?: Array<{ r?: string; p?: string; n?: string; pr?: ProviderId }>;
    };

    const providerId = ((body.provider || 'deapi').trim().toLowerCase()) as ProviderId;
    const provider = getMediaProvider(providerId);
    if (!provider.isConfigured()) {
      const envName = providerId === 'kie' ? 'KIE_API_KEY' : 'DEAPI_API_KEY';
      res.status(503).json({
        detail: `${envName} is not configured on the server.`,
      });
      return;
    }

    if (!Array.isArray(body.clips) || body.clips.length === 0 || body.clips.length > MAX_IMAGES) {
      res.status(422).json({ detail: 'At least one submitted clip is required to finalize a job.' });
      return;
    }

    const normalizedClips: SignedClipEntry[] = body.clips.map((c, idx) => {
      const reqId = typeof c?.r === 'string' ? c.r.trim() : '';
      if (!reqId) {
        throw new ProviderHttpError(providerId, `Clip #${idx + 1} is missing a valid remote task ID.`, {
          statusCode: 422,
        });
      }
      return {
        r: reqId,
        pr: c.pr || providerId,
        p: typeof c.p === 'string' ? c.p.slice(0, 48) : undefined,
        n: typeof c.n === 'string' && c.n.trim() ? c.n.trim().slice(0, 24) : `scene_${idx + 1}.jpg`,
      };
    });

    const tokenPayload: SignedJobPayload = {
      v: 1,
      c: new Date().toISOString(),
      pr: providerId,
      m:
        typeof body.model === 'string' && body.model.trim()
          ? body.model.trim()
          : providerId === 'kie'
          ? 'wan/2-7-image-to-video'
          : getDefaultDeapiModel(),
      s: body.settings && typeof body.settings === 'object' ? body.settings : {},
      k: normalizedClips,
    };

    const jobId = createSignedJobToken(tokenPayload);
    res.status(201).json({ job_id: jobId });
  } catch (err: unknown) {
    if (err instanceof ProviderHttpError) {
      sendProviderHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to finalize walkthrough job.'),
    });
  }
});

// Create multi-photo walkthrough job (stateful queue+stitch on Node server, or signed token on VERCEL=1)
apiRouter.post('/jobs', multerUploadMiddleware(), async (req: Request, res: Response) => {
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
    const providerId = ((body.provider || 'deapi').trim().toLowerCase()) as ProviderId;
    const provider = getMediaProvider(providerId);

    if (!provider.isConfigured()) {
      const envName = providerId === 'kie' ? 'KIE_API_KEY' : 'DEAPI_API_KEY';
      res.status(503).json({
        detail: `${envName} is not configured on the server. Add ${envName} to generate walkthrough videos with ${provider.name}.`,
      });
      return;
    }

    let sceneOverrides: Array<{ preset?: string; custom_prompt?: string; room_label?: string }> = [];
    if (body.scene_settings_json) {
      try {
        const parsed = JSON.parse(body.scene_settings_json);
        if (!Array.isArray(parsed)) {
          throw new Error('scene_settings_json must be a JSON array.');
        }
        sceneOverrides = parsed.map((item) =>
          item && typeof item === 'object'
            ? (item as { preset?: string; custom_prompt?: string; room_label?: string })
            : {}
        );
      } catch (err: unknown) {
        res.status(400).json({
          detail: `Invalid scene_settings_json: ${err instanceof Error ? err.message : 'parse error'}`,
        });
        return;
      }
    }

    const { inspected, validationErrors } = validateInspectedImages(files);
    if (validationErrors.length > 0) {
      res.status(422).json({
        detail: { message: 'Image validation failed', errors: validationErrors },
      });
      return;
    }

    const aspectRatio = (body.aspect_ratio || '16:9').trim();
    const globalPreset = (body.preset || 'slow_push_in').trim();
    const globalCustomPrompt = body.custom_prompt?.trim() || undefined;
    const totalScenes = inspected.length;

    let chosenModel =
      body.model?.trim() ||
      (providerId === 'kie' ? 'wan/2-7-image-to-video' : getDefaultDeapiModel());

    let deapiSpec: DeapiModelSpec | undefined;
    let maxModelDurationS: number | undefined;
    if (providerId === 'deapi') {
      try {
        const models = await fetchDeapiModelsByType('img2video', false);
        deapiSpec = models.find((m) => m.slug === chosenModel) || models[0];
        if (deapiSpec) {
          chosenModel = deapiSpec.slug;
          const maxF = Number(deapiSpec.limits?.max_frames || 241);
          const minFps = Number(deapiSpec.limits?.min_fps || deapiSpec.defaults?.fps || 24);
          maxModelDurationS = Math.floor(maxF / Math.max(1, minFps));
        }
      } catch {
        // Proceed with defaults if /models temporarily unavailable
      }
    }

    const adaptiveDurationS = computeAdaptiveClipDurationS({
      clipCount: totalScenes,
      requestedDurationS: parseOptionalFloat(body.duration_s),
      provider: providerId,
      maxModelDurationS,
    });

    const targetRes = resolveOutputResolutionForAspect(aspectRatio);
    const fps = parseOptionalInt(body.fps) || 24;
    const frames =
      providerId === 'deapi'
        ? resolveDeapiAnimationParams(deapiSpec, chosenModel, {
            width: parseOptionalInt(body.width),
            height: parseOptionalInt(body.height),
            aspectRatio,
            durationS: adaptiveDurationS,
            frames: parseOptionalInt(body.frames),
            fps,
          }).frames
        : Math.round(adaptiveDurationS * fps);

    const estimatedTotalDurationS = Number(
      Math.max(
        adaptiveDurationS,
        totalScenes * adaptiveDurationS - Math.max(0, totalScenes - 1) * CROSSFADE_DURATION_S
      ).toFixed(1)
    );

    // Stateful server path (Docker, local Node, Railway, Render, Fly.io): persists images, task IDs, clips & runs FFmpeg crossfade stitcher
    if (isStatefulStorageEnabled()) {
      const jobId = `wt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const imagesDir = path.join(getJobDir(jobId), 'images');
      await fs.mkdir(imagesDir, { recursive: true });

      const persistedImages: PersistedImageEntry[] = [];
      const persistedClips: PersistedClipEntry[] = [];

      for (let idx = 0; idx < totalScenes; idx += 1) {
        const item = inspected[idx];
        const override = idx < sceneOverrides.length ? sceneOverrides[idx] : {};
        const scenePreset = (override.preset || globalPreset).trim();
        const sceneCustom = override.custom_prompt?.trim() || globalCustomPrompt;
        const roomLabel = override.room_label?.trim() || null;

        const imgId = `img_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`;
        const safeExt = path.extname(item.filename) || '.jpg';
        const imgPath = path.join(imagesDir, `${imgId}${safeExt}`);
        await fs.writeFile(imgPath, item.file.buffer);

        persistedImages.push({
          id: imgId,
          job_id: jobId,
          order_index: idx,
          filename: item.filename,
          mime: item.mime,
          local_path: imgPath,
          motion_hint: scenePreset,
          preset: scenePreset,
          custom_prompt: sceneCustom || null,
          room_label: roomLabel,
        });

        persistedClips.push({
          id: `clip_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`,
          job_id: jobId,
          image_id: imgId,
          order_index: idx,
          status: 'queued',
          local_path: null,
          error: null,
          provider_used: providerId,
          remote_request_id: null,
          remote_progress: 0,
          remote_result_url: null,
        });
      }

      const jobRecord: PersistedJobRecord = {
        id: jobId,
        status: 'queued',
        provider: providerId,
        model: chosenModel,
        settings: {
          aspect_ratio: aspectRatio,
          width: parseOptionalInt(body.width) || targetRes.width,
          height: parseOptionalInt(body.height) || targetRes.height,
          duration_s: adaptiveDurationS,
          frames,
          fps,
          steps: parseOptionalInt(body.steps),
          guidance: parseOptionalFloat(body.guidance),
          negative_prompt: body.negative_prompt || DEFAULT_NEGATIVE_PROMPT,
          preset: globalPreset,
          custom_prompt: globalCustomPrompt,
          transition_s: CROSSFADE_DURATION_S,
          estimated_total_duration_s: estimatedTotalDurationS,
        },
        error: null,
        output_path: null,
        actual_duration_s: null,
        current_clip_index: 1,
        progress_label: `Clip 1 of ${totalScenes}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        images: persistedImages,
        clips: persistedClips,
      };

      await saveJobRecord(jobRecord);

      launchWalkthroughJobRunner(jobId, (idx, total, img) =>
        enhanceRealEstatePrompt(img.preset || globalPreset, img.custom_prompt || globalCustomPrompt, idx, total, img.room_label)
      );

      res.status(201).json({ job_id: jobId });
      return;
    }

    // Stateless Vercel Serverless fallback
    const clips: SignedClipEntry[] = [];
    let actualModelUsed = chosenModel;

    for (let idx = 0; idx < totalScenes; idx += 1) {
      if (idx > 0) {
        await new Promise((r) => setTimeout(r, 800));
      }
      const item = inspected[idx];
      const override = idx < sceneOverrides.length ? sceneOverrides[idx] : {};
      const scenePreset = (override.preset || globalPreset).trim();
      const sceneCustom = override.custom_prompt?.trim() || globalCustomPrompt;
      const roomLabel = override.room_label?.trim() || null;
      const prompt = enhanceRealEstatePrompt(scenePreset, sceneCustom, idx, totalScenes, roomLabel);

      const created = await provider.imageToVideo({
        imageBuffer: item.file.buffer,
        filename: item.filename,
        mime: item.mime,
        prompt,
        negativePrompt: body.negative_prompt || DEFAULT_NEGATIVE_PROMPT,
        durationS: adaptiveDurationS,
        aspectRatio,
        width: parseOptionalInt(body.width),
        height: parseOptionalInt(body.height),
        frames: parseOptionalInt(body.frames),
        fps,
        steps: parseOptionalInt(body.steps),
        guidance: parseOptionalFloat(body.guidance),
        model: actualModelUsed,
        seed: 42 + idx,
      });

      actualModelUsed = created.modelUsed;
      clips.push({
        r: created.taskId,
        pr: providerId,
        p: scenePreset,
        n: item.filename.slice(0, 24),
      });
    }

    const tokenPayload: SignedJobPayload = {
      v: 1,
      c: new Date().toISOString(),
      pr: providerId,
      m: actualModelUsed,
      s: {
        aspect_ratio: aspectRatio,
        width: targetRes.width,
        height: targetRes.height,
        duration_s: adaptiveDurationS,
        frames,
        fps,
        preset: globalPreset,
        estimated_total_duration_s: estimatedTotalDurationS,
      },
      k: clips,
    };

    const jobId = createSignedJobToken(tokenPayload);
    res.status(201).json({ job_id: jobId });
  } catch (err: unknown) {
    if (err instanceof ProviderHttpError) {
      sendProviderHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to create walkthrough job.'),
    });
  }
});

// Get job status (checks local disk store first, falls back to signed Vercel token)
apiRouter.get('/jobs/:jobId', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;

  if (isStatefulStorageEnabled()) {
    const persisted = await loadJobRecord(jobId);
    if (persisted) {
      res.status(200).json(serializePersistedJob(persisted));
      return;
    }
  }

  const payload = verifySignedJobToken(jobId);
  if (!payload) {
    res.status(404).json({ detail: `Job '${jobId}' not found.` });
    return;
  }

  try {
    const jobProviderId: ProviderId = payload.pr || 'deapi';
    const statuses = await Promise.all(
      payload.k.map(async (clip, idx) => {
        const clipProv = getMediaProvider(clip.pr || jobProviderId);
        try {
          const st = await clipProv.getStatus(clip.r);
          return { idx, ok: true as const, status: st };
        } catch (err: unknown) {
          return {
            idx,
            ok: false as const,
            error: err instanceof Error ? redactSecrets(err.message) : 'Failed to poll job',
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
      const resItem = statuses[idx];
      const clipProviderId = clip.pr || jobProviderId;
      if (!resItem.ok) {
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'failed' as const,
          path: null,
          error: resItem.error,
          provider_used: clipProviderId,
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: null,
          remote_result_url: null,
        };
      }

      const st = resItem.status;
      if (st.status === 'completed') {
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'completed' as const,
          path: `/api/jobs/${jobId}/video?clip=${idx}`,
          error: null,
          provider_used: clipProviderId,
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: 100,
          remote_result_url: st.resultUrl || null,
        };
      }

      if (st.status === 'failed') {
        return {
          id: `clip-${idx}`,
          job_id: jobId,
          image_id: `scene-${idx}`,
          status: 'failed' as const,
          path: null,
          error: st.error || 'Clip generation failed.',
          insufficient_credit: Boolean(st.insufficientCredit),
          provider_used: clipProviderId,
          fallback_used: null,
          remote_request_id: clip.r,
          remote_progress: st.progress,
          remote_result_url: null,
        };
      }

      return {
        id: `clip-${idx}`,
        job_id: jobId,
        image_id: `scene-${idx}`,
        status: st.status,
        path: null,
        error: null,
        provider_used: clipProviderId,
        fallback_used: null,
        remote_request_id: clip.r,
        remote_progress: st.progress,
        remote_result_url: null,
      };
    });

    const failedClips = perClipProgress.filter((c) => c.status === 'failed');
    const allCompleted = perClipProgress.every((c) => c.status === 'completed');
    const completedCount = perClipProgress.filter((c) => c.status === 'completed').length;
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

    const clipUrls = allCompleted ? payload.k.map((_, idx) => `/api/jobs/${jobId}/video?clip=${idx}`) : [];
    const resultUrls = allCompleted
      ? perClipProgress.map((c) => c.remote_result_url).filter((u): u is string => Boolean(u))
      : [];

    res.status(200).json({
      id: jobId,
      jobId,
      status: overallStatus,
      provider: jobProviderId,
      model: payload.m,
      settings: payload.s,
      error: jobError,
      progress_label: allCompleted
        ? `Completed ${payload.k.length} of ${payload.k.length} clips`
        : `Clip ${Math.min(payload.k.length, completedCount + 1)} of ${payload.k.length}`,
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
    if (err instanceof ProviderHttpError) {
      sendProviderHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to poll job status.'),
    });
  }
});

// Stream stitched MP4 or individual clip MP4
apiRouter.get('/jobs/:jobId/video', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;
  const forceDownload = String(req.query.download || '') === '1';

  if (isStatefulStorageEnabled()) {
    const persisted = await loadJobRecord(jobId);
    if (persisted) {
      if (persisted.status !== 'completed') {
        res.status(400).json({
          detail: `Video is not ready. Current job status is '${persisted.status}'.`,
        });
        return;
      }

      if (req.query.clip !== undefined) {
        const idx = Number(req.query.clip);
        if (!Number.isInteger(idx) || idx < 0 || idx >= persisted.clips.length) {
          res.status(400).json({ detail: 'Invalid clip index requested.' });
          return;
        }
        const clip = persisted.clips[idx];
        if (clip.local_path && fsSync.existsSync(clip.local_path)) {
          streamLocalFileWithRanges(
            req,
            res,
            clip.local_path,
            'video/mp4',
            `walkthrough_scene_${idx + 1}.mp4`,
            forceDownload
          );
          return;
        }
      }

      if (persisted.output_path && fsSync.existsSync(persisted.output_path)) {
        streamLocalFileWithRanges(
          req,
          res,
          persisted.output_path,
          'video/mp4',
          `walkthrough_${persisted.id}.mp4`,
          forceDownload
        );
        return;
      }

      res.status(404).json({ detail: 'Generated video file not found on server.' });
      return;
    }
  }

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
  const providerId: ProviderId = clip.pr || payload.pr || 'deapi';
  const provider = getMediaProvider(providerId);

  try {
    const statusRes = await provider.getStatus(clip.r);
    if (statusRes.status !== 'completed' || !statusRes.resultUrl) {
      res.status(400).json({
        detail: `Video is not ready. Current job status is '${statusRes.status}'.`,
      });
      return;
    }

    await streamRemoteUrl(
      req,
      res,
      providerId,
      statusRes.resultUrl,
      'video/mp4',
      `walkthrough_scene_${rawClip + 1}.mp4`,
      forceDownload
    );
  } catch (err: unknown) {
    if (err instanceof ProviderHttpError) {
      sendProviderHttpError(res, err);
      return;
    }
    res.status(502).json({
      detail: redactSecrets(err instanceof Error ? err.message : 'Failed to stream walkthrough video.'),
    });
  }
});

// Retry ONLY failed clips on stateful jobs (completed clips are preserved on disk)
apiRouter.post('/jobs/:jobId/retry', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;
  if (!isStatefulStorageEnabled()) {
    res.status(400).json({
      detail: 'Stateless serverless jobs do not retain uploaded images after submission. Please start a new walkthrough.',
    });
    return;
  }

  const job = await loadJobRecord(jobId);
  if (!job) {
    res.status(404).json({ detail: `Job '${jobId}' not found.` });
    return;
  }

  if (job.status !== 'failed' && job.status !== 'queued') {
    res.status(400).json({ detail: `Cannot retry job in '${job.status}' status.` });
    return;
  }

  for (const img of job.images) {
    if (!fsSync.existsSync(img.local_path)) {
      res.status(400).json({
        detail: 'Cannot retry job: one or more source photos are no longer on disk.',
      });
      return;
    }
  }

  let preservedCount = 0;
  let queuedRetryCount = 0;
  for (const clip of job.clips) {
    const hasFile = Boolean(clip.local_path && fsSync.existsSync(clip.local_path) && fsSync.statSync(clip.local_path).size > 0);
    if (clip.status === 'completed' && hasFile) {
      preservedCount += 1;
      continue;
    }
    clip.status = 'queued';
    clip.error = null;
    clip.insufficient_credit = false;
    // Keep clip.remote_request_id if present so runner can check whether the remote task actually finished before paying for a new one
    queuedRetryCount += 1;
  }

  job.status = 'queued';
  job.error = null;
  job.output_path = null;
  await saveJobRecord(job);

  launchWalkthroughJobRunner(jobId, (idx, total, img) =>
    enhanceRealEstatePrompt(
      img.preset || job.settings.preset,
      img.custom_prompt || job.settings.custom_prompt,
      idx,
      total,
      img.room_label
    )
  );

  res.status(200).json({
    status: 'retrying',
    job_id: job.id,
    preserved_clips: preservedCount,
    retrying_clips: queuedRetryCount,
  });
});

apiRouter.put('/jobs/:jobId/order', async (req: Request, res: Response) => {
  const jobId = req.params.jobId;
  if (!isStatefulStorageEnabled()) {
    res.status(400).json({
      detail: 'Reordering scenes after submission is not supported on stateless serverless deployments.',
    });
    return;
  }

  const job = await loadJobRecord(jobId);
  if (!job) {
    res.status(404).json({ detail: `Job '${jobId}' not found.` });
    return;
  }
  if (job.status !== 'queued') {
    res.status(400).json({ detail: `Cannot reorder images while job is '${job.status}'.` });
    return;
  }

  const incomingIds = Array.isArray((req.body as { image_ids?: unknown })?.image_ids)
    ? ((req.body as { image_ids: string[] }).image_ids)
    : [];
  const existingMap = new Map(job.images.map((img) => [img.id, img]));
  if (incomingIds.length !== existingMap.size || new Set(incomingIds).size !== existingMap.size) {
    res.status(400).json({ detail: 'image_ids must match all job image IDs without duplicates.' });
    return;
  }

  const reordered: PersistedImageEntry[] = [];
  for (let i = 0; i < incomingIds.length; i += 1) {
    const img = existingMap.get(incomingIds[i]);
    if (!img) {
      res.status(400).json({ detail: `Unknown image ID '${incomingIds[i]}'.` });
      return;
    }
    img.order_index = i;
    reordered.push(img);
  }
  job.images = reordered;
  await saveJobRecord(job);

  res.status(200).json({ status: 'reordered', images: job.images });
});

// Mount under both `/api` and `/`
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
