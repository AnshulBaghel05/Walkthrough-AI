import { defaultDeapiProvider } from './deapiProvider.js';
import { defaultKieProvider } from './kieProvider.js';
import { MediaProvider, ProviderHttpError, ProviderId } from './providerTypes.js';

export function getMediaProvider(providerId?: string | null): MediaProvider {
  const normalized = (providerId || 'deapi').trim().toLowerCase();
  if (normalized === 'deapi') {
    return defaultDeapiProvider;
  }
  if (normalized === 'kie') {
    return defaultKieProvider;
  }
  throw new ProviderHttpError('deapi', `Invalid provider '${normalized}'. Allowed providers: ['deapi', 'kie'].`, {
    statusCode: 400,
    errorCode: 'invalid_provider',
    retryable: false,
  });
}

export function listProviderDescriptors() {
  return [
    {
      id: 'deapi' as const,
      name: 'deAPI (Default)',
      description: 'DeAPI v2 image-to-video generation (dynamically reads model limits).',
      is_available: defaultDeapiProvider.isConfigured(),
      offline: false,
      default_video_model: process.env.DEAPI_DEFAULT_MODEL || 'Ltx2_5_22B_Dist_INT8',
      supports_image_to_video: true,
    },
    {
      id: 'kie' as const,
      name: 'Kie.ai',
      description: 'Kie.ai Wan 2.7 image-to-video (720p, 5–15s per clip).',
      is_available: defaultKieProvider.isConfigured(),
      offline: false,
      default_video_model: 'wan/2-7-image-to-video',
      supports_image_to_video: true,
    },
  ];
}
