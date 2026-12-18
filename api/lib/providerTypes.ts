import crypto from 'node:crypto';
import net from 'node:net';

export type ProviderId = 'deapi' | 'kie';

export interface ProviderTaskCreated {
  provider: ProviderId;
  taskId: string;
  modelUsed: string;
  resolved?: Record<string, unknown>;
}

export type UnifiedTaskState = 'queued' | 'generating' | 'completed' | 'failed';

export interface ProviderTaskStatus {
  provider: ProviderId;
  taskId: string;
  status: UnifiedTaskState;
  progress: number;
  resultUrl?: string;
  resultUrls?: string[];
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  insufficientCredit?: boolean;
  refunded?: boolean;
}

export interface ImageToVideoInput {
  imageBuffer: Buffer;
  filename: string;
  mime: string;
  prompt: string;
  negativePrompt?: string;
  durationS: number;
  aspectRatio: string;
  width?: number;
  height?: number;
  frames?: number;
  fps?: number;
  steps?: number;
  guidance?: number;
  model?: string;
  seed?: number;
}

export interface MediaProvider {
  readonly id: ProviderId;
  readonly name: string;
  isConfigured(): boolean;
  imageToVideo(input: ImageToVideoInput): Promise<ProviderTaskCreated>;
  getStatus(taskId: string): Promise<ProviderTaskStatus>;
}

export class ProviderHttpError extends Error {
  provider: ProviderId;
  statusCode: number;
  errorCode?: string;
  retryable: boolean;
  insufficientCredit: boolean;
  replacementModel?: string;
  rateLimitType?: string;
  retryAfter?: number;

  constructor(
    provider: ProviderId,
    message: string,
    opts: {
      statusCode: number;
      errorCode?: string;
      retryable?: boolean;
      insufficientCredit?: boolean;
      replacementModel?: string;
      rateLimitType?: string;
      retryAfter?: number;
    }
  ) {
    super(redactSecrets(message));
    this.name = 'ProviderHttpError';
    this.provider = provider;
    this.statusCode = opts.statusCode;
    this.errorCode = opts.errorCode;
    this.retryable = opts.insufficientCredit ? false : Boolean(opts.retryable);
    this.insufficientCredit = Boolean(opts.insufficientCredit);
    this.replacementModel = opts.replacementModel;
    this.rateLimitType = opts.rateLimitType;
    this.retryAfter = opts.retryAfter;
  }
}

export function stripWrappingQuotes(val: string): string {
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

export function getDeapiApiKey(): string {
  return stripWrappingQuotes(process.env.DEAPI_API_KEY || '');
}

export function getDeapiBaseUrl(): string {
  return stripWrappingQuotes(process.env.DEAPI_BASE_URL || 'https://api.deapi.ai').replace(/\/+$/, '');
}

export function getDefaultDeapiModel(): string {
  return stripWrappingQuotes(process.env.DEAPI_DEFAULT_MODEL || 'Ltx2_5_22B_Dist_INT8');
}

export function getKieApiKey(): string {
  return stripWrappingQuotes(process.env.KIE_API_KEY || '');
}

export function getKieBaseUrl(): string {
  return stripWrappingQuotes(process.env.KIE_BASE_URL || 'https://api.kie.ai').replace(/\/+$/, '');
}

export function getKieUploadUrl(): string {
  return stripWrappingQuotes(process.env.KIE_UPLOAD_URL || 'https://kieai.redpandaai.co').replace(/\/+$/, '');
}

export function getSigningSecret(): string {
  const explicit = (process.env.JOB_TOKEN_SECRET || '').trim();
  if (explicit) return explicit;
  const seedMaterial = [getDeapiApiKey(), getKieApiKey()].filter(Boolean).join(':');
  if (seedMaterial) {
    return crypto.createHmac('sha256', 'walkthrough-ai-job-token-v1').update(seedMaterial).digest('hex');
  }
  return '';
}

export function redactSecrets(text: string): string {
  if (!text) return '';
  let out = text;
  const secrets = [
    getDeapiApiKey(),
    getKieApiKey(),
    (process.env.JOB_TOKEN_SECRET || '').trim(),
  ];
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9._\-]+/gi, '[REDACTED]');
  return out;
}

export function isInsufficientCreditText(text: string | undefined | null): boolean {
  if (!text) return false;
  return /insufficient[_\s-]*(credit|credits|balance|funds)|out\s+of\s+credits|key_limit_exceeded/i.test(
    text
  );
}

export function isPrivateOrBlockedIp(ip: string): boolean {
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

export function assertSafeRemoteUrl(provider: ProviderId, rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderHttpError(provider, 'Provider returned an invalid media URL.', {
      statusCode: 502,
      retryable: false,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new ProviderHttpError(provider, 'Blocked non-HTTPS media result URL.', {
      statusCode: 502,
      retryable: false,
    });
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrBlockedIp(host.replace(/^\[|\]$/g, ''))
  ) {
    throw new ProviderHttpError(provider, 'Blocked unsafe media host.', {
      statusCode: 403,
      retryable: false,
    });
  }

  return parsed;
}
