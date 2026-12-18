import { ProviderHttpError, ProviderId } from './providerTypes.js';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Sliding-window + header-aware server-side rate limiter.
 * - Enforces configurable max requests per sliding window (e.g. Kie: 20 req / 10s).
 * - Respects upstream X-RateLimit-Remaining / X-RateLimit-Reset / Retry-After headers (deAPI).
 */
export class ProviderRateLimiter {
  readonly provider: ProviderId;
  private timestamps: number[] = [];
  private blockedUntilMs = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(provider: ProviderId) {
    this.provider = provider;
  }

  getLimits(): { maxRequests: number; windowMs: number } {
    if (this.provider === 'kie') {
      const maxRequests = Math.max(1, Number(process.env.KIE_RATE_LIMIT_MAX_REQS || 20) || 20);
      const windowS = Math.max(1, Number(process.env.KIE_RATE_LIMIT_WINDOW_S || 10) || 10);
      return { maxRequests, windowMs: windowS * 1000 };
    }
    const maxRequests = Math.max(1, Number(process.env.DEAPI_RATE_LIMIT_MAX_REQS || 10) || 10);
    const windowS = Math.max(1, Number(process.env.DEAPI_RATE_LIMIT_WINDOW_S || 60) || 60);
    return { maxRequests, windowMs: windowS * 1000 };
  }

  reset(): void {
    this.timestamps = [];
    this.blockedUntilMs = 0;
  }

  observeHeaders(headers: Headers): void {
    const remainingRaw = headers.get('X-RateLimit-Remaining');
    const resetRaw = headers.get('X-RateLimit-Reset');
    const retryAfterRaw = headers.get('Retry-After');
    const limitType = (headers.get('X-RateLimit-Type') || '').toLowerCase();

    if (retryAfterRaw && /^\d+(\.\d+)?$/.test(retryAfterRaw.trim())) {
      const waitMs = Math.ceil(Number(retryAfterRaw.trim()) * 1000) + 250;
      this.blockedUntilMs = Math.max(this.blockedUntilMs, Date.now() + waitMs);
    }

    if (remainingRaw !== null && /^\d+$/.test(remainingRaw.trim())) {
      const remaining = Number(remainingRaw.trim());
      if (remaining <= 0 && limitType !== 'daily') {
        if (resetRaw && /^\d+$/.test(resetRaw.trim())) {
          const resetNum = Number(resetRaw.trim());
          // Handle epoch seconds vs relative seconds
          const resetMs = resetNum > 1_000_000_000 ? resetNum * 1000 : Date.now() + resetNum * 1000;
          this.blockedUntilMs = Math.max(this.blockedUntilMs, resetMs + 250);
        } else {
          this.blockedUntilMs = Math.max(this.blockedUntilMs, Date.now() + 2000);
        }
      }
    }
  }

  noteRetryAfterSeconds(seconds: number): void {
    const waitMs = Math.max(500, Math.ceil(seconds * 1000) + 250);
    this.blockedUntilMs = Math.max(this.blockedUntilMs, Date.now() + waitMs);
  }

  async acquire(): Promise<void> {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((res) => {
      release = res;
    });
    await prev;

    try {
      while (true) {
        const now = Date.now();
        if (now < this.blockedUntilMs) {
          await sleep(this.blockedUntilMs - now);
          continue;
        }

        const { maxRequests, windowMs } = this.getLimits();
        this.timestamps = this.timestamps.filter((t) => now - t < windowMs);
        if (this.timestamps.length < maxRequests) {
          this.timestamps.push(now);
          return;
        }

        const oldest = this.timestamps[0];
        const waitMs = Math.max(50, oldest + windowMs - now + 20);
        await sleep(waitMs);
      }
    } finally {
      release();
    }
  }

  async scheduleWithBackoff<T>(
    fn: () => Promise<T>,
    opts: { maxAttempts?: number; baseBackoffMs?: number } = {}
  ): Promise<T> {
    const maxAttempts = opts.maxAttempts ?? 4;
    const baseBackoffMs = opts.baseBackoffMs ?? 1500;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      await this.acquire();
      try {
        return await fn();
      } catch (err: unknown) {
        lastError = err;
        if (err instanceof ProviderHttpError) {
          if (err.insufficientCredit || !err.retryable) {
            throw err;
          }
          if (attempt >= maxAttempts - 1) {
            throw err;
          }
          if (err.statusCode === 429) {
            const waitSec = err.retryAfter ?? Math.ceil((baseBackoffMs * Math.pow(2, attempt)) / 1000);
            this.noteRetryAfterSeconds(waitSec);
            await sleep(waitSec * 1000 + 250);
            continue;
          }
        }
        if (attempt >= maxAttempts - 1) {
          throw err;
        }
        const backoff = Math.min(30000, baseBackoffMs * Math.pow(2, attempt));
        await sleep(backoff);
      }
    }

    throw lastError;
  }
}

export const deapiRateLimiter = new ProviderRateLimiter('deapi');
export const kieRateLimiter = new ProviderRateLimiter('kie');

export function getRateLimiter(provider: ProviderId): ProviderRateLimiter {
  return provider === 'kie' ? kieRateLimiter : deapiRateLimiter;
}
