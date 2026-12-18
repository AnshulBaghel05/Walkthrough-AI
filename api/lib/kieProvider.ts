import {
  getKieApiKey,
  getKieBaseUrl,
  getKieUploadUrl,
  ImageToVideoInput,
  isInsufficientCreditText,
  MediaProvider,
  ProviderHttpError,
  ProviderTaskCreated,
  ProviderTaskStatus,
  redactSecrets,
} from './providerTypes.js';
import { kieRateLimiter } from './rateLimiter.js';

export const KIE_VIDEO_MODEL = 'wan/2-7-image-to-video';

interface KieEnvelope {
  code?: number;
  msg?: string;
  message?: string;
  success?: boolean;
  data?: Record<string, unknown>;
}

function buildKieError(httpStatus: number, envelope: KieEnvelope, rawText: string): ProviderHttpError {
  const code = typeof envelope.code === 'number' ? envelope.code : httpStatus;
  const msg = String(envelope.msg || envelope.message || rawText.slice(0, 300) || `HTTP ${httpStatus}`);
  const creditErr = code === 402 || isInsufficientCreditText(msg);

  if (creditErr) {
    return new ProviderHttpError('kie', `Kie.ai insufficient credits (${code}): ${msg}`, {
      statusCode: 402,
      errorCode: 'insufficient_credit',
      retryable: false,
      insufficientCredit: true,
    });
  }

  if (code === 401 || httpStatus === 401) {
    return new ProviderHttpError(
      'kie',
      `Kie.ai authentication failed (${code}): ${msg}. Check KIE_API_KEY on the server.`,
      { statusCode: 401, errorCode: 'unauthorized', retryable: false }
    );
  }

  if (code === 429 || httpStatus === 429) {
    return new ProviderHttpError('kie', `Kie.ai rate limit exceeded (429): ${msg}`, {
      statusCode: 429,
      errorCode: 'rate_limit_exceeded',
      retryable: true,
      retryAfter: 5,
    });
  }

  if (code === 422 || code === 400 || httpStatus === 422 || httpStatus === 400) {
    return new ProviderHttpError('kie', `Kie.ai parameter validation failed (${code}): ${msg}`, {
      statusCode: 422,
      errorCode: 'validation_error',
      retryable: false,
    });
  }

  const isTransient = code >= 500 || httpStatus >= 500 || code === 408;
  return new ProviderHttpError('kie', `Kie.ai API error (${code}): ${msg}`, {
    statusCode: httpStatus >= 400 ? httpStatus : isTransient ? 502 : 400,
    errorCode: String(code),
    retryable: isTransient,
  });
}

async function parseKieResponse(resp: globalThis.Response): Promise<KieEnvelope> {
  const rawText = await resp.text().catch(() => '');
  let envelope: KieEnvelope = {};
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        envelope = parsed as KieEnvelope;
      }
    } catch {
      // Non-JSON payload
    }
  }

  // Kie.ai can return error codes (401, 402, 422, 429, 500) inside HTTP 200 JSON bodies!
  if (!resp.ok || (typeof envelope.code === 'number' && envelope.code !== 200)) {
    throw buildKieError(resp.status, envelope, rawText);
  }

  return envelope;
}

function clampWanDuration(durationS: number): number {
  const rounded = Math.round(durationS || 5);
  return Math.max(5, Math.min(15, rounded));
}

function extractKieResultUrls(rawResultJson: unknown): string[] {
  if (!rawResultJson) return [];
  let parsed: unknown = rawResultJson;
  if (typeof rawResultJson === 'string') {
    const trimmed = rawResultJson.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
        return [trimmed];
      }
      return [];
    }
  }

  if (Array.isArray(parsed)) {
    return parsed.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u));
  }

  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const listCandidates = [obj.resultUrls, obj.result_urls, obj.urls, obj.images, obj.videos];
    for (const cand of listCandidates) {
      if (Array.isArray(cand)) {
        const urls = cand.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u));
        if (urls.length > 0) return urls;
      }
    }
    const singleCandidates = [obj.resultUrl, obj.result_url, obj.videoUrl, obj.video_url, obj.imageUrl, obj.url];
    for (const cand of singleCandidates) {
      if (typeof cand === 'string' && /^https?:\/\//i.test(cand)) {
        return [cand];
      }
    }
  }

  return [];
}

export class KieProvider implements MediaProvider {
  readonly id = 'kie' as const;
  readonly name = 'Kie.ai';

  isConfigured(): boolean {
    return Boolean(getKieApiKey());
  }

  private assertKey(): string {
    const apiKey = getKieApiKey();
    if (!apiKey) {
      throw new ProviderHttpError(
        'kie',
        'KIE_API_KEY is not configured on the server.',
        { statusCode: 503, errorCode: 'missing_key', retryable: false }
      );
    }
    return apiKey;
  }

  async uploadFile(buffer: Buffer, filename: string, mime: string): Promise<string> {
    const apiKey = this.assertKey();
    const uploadBase = getKieUploadUrl();

    return kieRateLimiter.scheduleWithBackoff(async () => {
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(buffer)], { type: mime || 'image/jpeg' });
      formData.append('file', blob, filename || 'photo.jpg');
      formData.append('uploadPath', 'walkthrough-ai/uploads');
      formData.append('fileName', filename || 'photo.jpg');

      let resp: globalThis.Response;
      try {
        resp = await fetch(`${uploadBase}/api/file-stream-upload`, {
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
          'kie',
          `Failed to upload image to Kie File Upload API: ${err instanceof Error ? err.message : 'Network error'}`,
          { statusCode: 502, retryable: true }
        );
      }

      const body = await parseKieResponse(resp);
      const data = body.data || {};
      const downloadUrl =
        (typeof data.downloadUrl === 'string' && data.downloadUrl) ||
        (typeof data.fileUrl === 'string' && data.fileUrl) ||
        (typeof data.url === 'string' && data.url);

      if (!downloadUrl) {
        throw new ProviderHttpError('kie', 'Kie File Upload API response missing data.downloadUrl.', {
          statusCode: 502,
          retryable: true,
        });
      }
      return downloadUrl;
    });
  }

  async imageToVideo(input: ImageToVideoInput): Promise<ProviderTaskCreated> {
    const apiKey = this.assertKey();
    const baseUrl = getKieBaseUrl();
    const firstFrameUrl = await this.uploadFile(input.imageBuffer, input.filename, input.mime);

    const model = KIE_VIDEO_MODEL;
    const duration = clampWanDuration(input.durationS);
    const resolution = '720p';
    const aspectRatio = input.aspectRatio === '9:16' ? '9:16' : '16:9';

    const payload = {
      model,
      input: {
        prompt: input.prompt,
        ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}),
        first_frame_url: firstFrameUrl,
        resolution,
        duration,
        aspect_ratio: aspectRatio,
        prompt_extend: false,
      },
    };

    return kieRateLimiter.scheduleWithBackoff(
      async () => {
        let resp: globalThis.Response;
        try {
          resp = await fetch(`${baseUrl}/api/v1/jobs/createTask`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(30000),
          });
        } catch (err: unknown) {
          throw new ProviderHttpError(
            'kie',
            `Failed to call Kie.ai createTask: ${err instanceof Error ? err.message : 'Network error'}`,
            { statusCode: 502, retryable: true }
          );
        }

        const body = await parseKieResponse(resp);
        const taskId = body.data?.taskId;
        if (!taskId || typeof taskId !== 'string') {
          throw new ProviderHttpError('kie', 'Kie.ai createTask response missing data.taskId.', {
            statusCode: 502,
            retryable: true,
          });
        }

        return {
          provider: 'kie',
          taskId,
          modelUsed: model,
          resolved: {
            duration,
            resolution,
            aspect_ratio: aspectRatio,
            width: aspectRatio === '9:16' ? 720 : 1280,
            height: aspectRatio === '9:16' ? 1280 : 720,
            fps: 24,
          },
        };
      },
      { maxAttempts: process.env.VERCEL ? 1 : 4, baseBackoffMs: 1500 }
    );
  }

  async getStatus(taskId: string): Promise<ProviderTaskStatus> {
    const apiKey = this.assertKey();
    const baseUrl = getKieBaseUrl();

    const url = new URL(`${baseUrl}/api/v1/jobs/recordInfo`);
    url.searchParams.set('taskId', taskId);

    const resp = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });

    const body = await parseKieResponse(resp);
    const data = body.data || {};
    const state = String(data.state || '').trim().toLowerCase();

    if (state === 'success') {
      const urls = extractKieResultUrls(data.resultJson);
      if (urls.length === 0) {
        return {
          provider: 'kie',
          taskId,
          status: 'failed',
          progress: 0,
          error: redactSecrets(`Kie.ai task ${taskId} succeeded without resultUrls in resultJson.`),
          errorCode: 'missing_result_url',
          retryable: false,
        };
      }
      return {
        provider: 'kie',
        taskId,
        status: 'completed',
        progress: 100,
        resultUrl: urls[0],
        resultUrls: urls,
      };
    }

    if (state === 'fail') {
      const failCode = data.failCode !== undefined && data.failCode !== null ? String(data.failCode) : 'TASK_FAILED';
      const failMsg = typeof data.failMsg === 'string' && data.failMsg ? data.failMsg : 'Generation failed';
      const insufficientCredit =
        failCode === '402' || isInsufficientCreditText(failCode) || isInsufficientCreditText(failMsg);
      return {
        provider: 'kie',
        taskId,
        status: 'failed',
        progress: 0,
        error: redactSecrets(`Kie.ai task failed (${failCode}: ${failMsg}).`),
        errorCode: failCode,
        retryable: !insufficientCredit,
        insufficientCredit,
      };
    }

    if (state === 'generating') {
      const rawProg = typeof data.progress === 'number' ? data.progress : 50;
      return {
        provider: 'kie',
        taskId,
        status: 'generating',
        progress: Math.max(5, Math.min(95, rawProg)),
      };
    }

    return {
      provider: 'kie',
      taskId,
      status: 'queued',
      progress: 0,
    };
  }
}

export const defaultKieProvider = new KieProvider();
