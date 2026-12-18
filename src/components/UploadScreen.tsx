import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Upload,
  Image as ImageIcon,
  Trash2,
  MoveUp,
  MoveDown,
  GripVertical,
  AlertCircle,
  Sparkles,
  Cpu,
  Film,
  CheckCircle2,
  RefreshCw,
  Compass,
  Wand2,
  Clock,
  X,
} from 'lucide-react';
import {
  createJob,
  fetchModels,
  fetchPresets,
  fetchProviders,
  finalizeServerlessJob,
  prepareImagesForServerless,
  submitClipToServerless,
  DeapiModel,
  HealthResponse,
  MotionPreset,
  ProviderItem,
  StructuredApiError,
} from '../api/client';

interface FileWithMeta {
  id: string;
  file: File;
  previewUrl: string;
  sizeMb: number;
  preset: string;
  customPrompt: string;
}

interface SubmissionProgress {
  sceneIndex: number;
  totalScenes: number;
  phase: 'submitting' | 'cooldown' | 'finalizing';
  cooldownSec: number;
  message: string;
}

interface UploadScreenProps {
  health?: HealthResponse | null;
  onJobStarted: (jobId: string) => void;
}

const MAX_UPLOAD_MB = 25;
const MAX_IMAGES = 50;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const DEFAULT_MODEL_SLUG = 'Ltx2_5_22B_Dist_INT8';

const ASPECT_OPTIONS: { id: string; label: string; rw: number; rh: number }[] = [
  { id: '16:9', label: '16:9 Landscape', rw: 16, rh: 9 },
  { id: '9:16', label: '9:16 Vertical (Reels/Shorts)', rw: 9, rh: 16 },
  { id: '1:1', label: '1:1 Square', rw: 1, rh: 1 },
  { id: '4:3', label: '4:3 Classic', rw: 4, rh: 3 },
];

function snapDown(val: number, grid: number): number {
  if (grid <= 1) return val;
  return Math.floor(val / grid) * grid;
}

function computeModelResolution(
  model: DeapiModel | undefined,
  aspectRatioId: string
): { width: number; height: number } {
  const limits = model?.limits || {};
  const defaults = model?.defaults || {};
  const minW = limits.min_width ?? 256;
  const maxW = limits.max_width ?? 1280;
  const minH = limits.min_height ?? 256;
  const maxH = limits.max_height ?? 1280;
  const grid = limits.dimension_multiple ?? limits.resolution_step ?? 32;

  const opt = ASPECT_OPTIONS.find((a) => a.id === aspectRatioId);
  if (!opt) {
    return {
      width: defaults.width ?? 768,
      height: defaults.height ?? 448,
    };
  }

  const baseLong = Math.max(defaults.width ?? 768, defaults.height ?? 768, 768);
  let w: number;
  let h: number;
  if (opt.rw >= opt.rh) {
    w = Math.min(maxW, baseLong);
    h = Math.round(w * (opt.rh / opt.rw));
  } else {
    h = Math.min(maxH, baseLong);
    w = Math.round(h * (opt.rw / opt.rh));
  }

  w = Math.max(minW, snapDown(Math.min(maxW, w), grid));
  h = Math.max(minH, snapDown(Math.min(maxH, h), grid));
  return { width: w, height: h };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Submission cancelled.', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Submission cancelled.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const UploadScreen: React.FC<UploadScreenProps> = ({ health, onJobStarted }) => {
  const [items, setItems] = useState<FileWithMeta[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [providersError, setProvidersError] = useState<string | null>(null);

  // DeAPI dynamic model & preset state
  const [models, setModels] = useState<DeapiModel[]>([]);
  const [modelsIsLive, setModelsIsLive] = useState<boolean>(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [selectedModelSlug, setSelectedModelSlug] = useState<string>(DEFAULT_MODEL_SLUG);

  const [presets, setPresets] = useState<MotionPreset[]>([]);
  const [globalPreset, setGlobalPreset] = useState<string>('luxury_room_reveal');
  const [globalCustomPrompt, setGlobalCustomPrompt] = useState<string>('');
  const [negativePrompt, setNegativePrompt] = useState<string>('');

  // Generation settings derived dynamically from selected DeAPI model
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const [frames, setFrames] = useState<number>(97);
  const [fps, setFps] = useState<number>(24);
  const [steps, setSteps] = useState<number>(8);
  const [guidance, setGuidance] = useState<number>(7.5);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submissionProgress, setSubmissionProgress] = useState<SubmissionProgress | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState<boolean>(false);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [replaceIndex, setReplaceIndex] = useState<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<FileWithMeta[]>([]);
  const submitAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
      itemsRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    };
  }, []);

  const loadModels = async (refresh = false) => {
    try {
      const data = await fetchModels(refresh);
      setModels(data.models || []);
      setModelsIsLive(Boolean(data.is_live));
      setModelsError(data.error || null);
      if (data.models && data.models.length > 0) {
        const defaultFound = data.models.find((m) => m.slug === data.default_model);
        setSelectedModelSlug((prev) =>
          data.models.some((m) => m.slug === prev)
            ? prev
            : defaultFound?.slug || data.models[0].slug
        );
      } else {
        setSelectedModelSlug(data.default_model || DEFAULT_MODEL_SLUG);
      }
    } catch (err: unknown) {
      console.warn('Could not fetch DeAPI models:', err);
      setModels([]);
      setModelsIsLive(false);
      setModelsError(err instanceof Error ? err.message : 'Unable to load DeAPI models from backend.');
    }
  };

  useEffect(() => {
    fetchProviders()
      .then((data) => {
        setProviders(data.providers || []);
        setProvidersError(null);
      })
      .catch((err: unknown) => {
        console.warn('Could not load providers list:', err);
        setProviders([]);
        setProvidersError(err instanceof Error ? err.message : 'Failed to load DeAPI provider info.');
      });

    void loadModels(false);

    fetchPresets()
      .then((data) => {
        setPresets(data.presets || []);
        if (data.presets && data.presets.length > 0) {
          setGlobalPreset(data.presets[0].id);
        }
        if (data.default_negative_prompt) {
          setNegativePrompt(data.default_negative_prompt);
        }
      })
      .catch((err) => console.warn('Could not fetch motion presets:', err));
  }, []);

  const selectedModel = useMemo(
    () => models.find((m) => m.slug === selectedModelSlug) || models[0],
    [models, selectedModelSlug]
  );

  // Sync numeric bounds whenever selected DeAPI model changes
  useEffect(() => {
    if (!selectedModel) return;
    const lim = selectedModel.limits || {};
    const defs = selectedModel.defaults || {};

    const minFps = lim.min_fps ?? defs.fps ?? 24;
    const maxFps = lim.max_fps ?? defs.fps ?? 30;
    const nextFps = Math.max(minFps, Math.min(maxFps, defs.fps ?? minFps));
    setFps(nextFps);

    const minFr = lim.min_frames ?? 25;
    const maxFr = lim.max_frames ?? 241;
    const nextFr = Math.max(minFr, Math.min(maxFr, defs.frames ?? Math.min(maxFr, nextFps * 4)));
    setFrames(nextFr);

    const minSt = lim.min_steps ?? 1;
    const maxSt = lim.max_steps ?? 20;
    const nextSt = Math.max(minSt, Math.min(maxSt, defs.steps ?? 8));
    setSteps(nextSt);

    const minG = lim.min_guidance ?? 0;
    const maxG = lim.max_guidance ?? 30;
    const nextG = Math.max(minG, Math.min(maxG, defs.guidance ?? 7.5));
    setGuidance(nextG);
  }, [selectedModelSlug, selectedModel]);

  const computedResolution = useMemo(
    () => computeModelResolution(selectedModel, aspectRatio),
    [selectedModel, aspectRatio]
  );

  const validateFiles = (newFiles: File[]): { valid: File[]; errors: string[] } => {
    const valid: File[] = [];
    const errors: string[] = [];

    newFiles.forEach((f) => {
      if (!ALLOWED_TYPES.includes(f.type) && !/\.(jpe?g|png|webp)$/i.test(f.name)) {
        errors.push(`"${f.name}": Unsupported format. Only JPEG, PNG, and WebP are allowed.`);
        return;
      }
      const sizeMb = f.size / (1024 * 1024);
      if (sizeMb > MAX_UPLOAD_MB) {
        errors.push(`"${f.name}": File size (${sizeMb.toFixed(1)}MB) exceeds max limit of ${MAX_UPLOAD_MB}MB.`);
        return;
      }
      valid.push(f);
    });

    return { valid, errors };
  };

  const handleAddFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setErrorMsg(null);

    const incoming = Array.from(fileList);
    const { valid, errors } = validateFiles(incoming);

    if (errors.length > 0) {
      setErrorMsg(errors.join(' '));
    }
    if (valid.length === 0) return;

    if (items.length + valid.length > MAX_IMAGES) {
      setErrorMsg(`Cannot add ${valid.length} image(s). Maximum allowed is ${MAX_IMAGES} photos total.`);
      return;
    }

    const newItems: FileWithMeta[] = valid.map((file) => ({
      id: Math.random().toString(36).substring(2, 9),
      file,
      previewUrl: URL.createObjectURL(file),
      sizeMb: file.size / (1024 * 1024),
      preset: '',
      customPrompt: '',
    }));

    setItems((prev) => [...prev, ...newItems]);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleReplaceFile = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || replaceIndex === null) return;
    const { valid, errors } = validateFiles([fileList[0]]);
    if (errors.length > 0) {
      setErrorMsg(errors.join(' '));
      return;
    }
    if (valid.length === 0) return;

    const replacement = valid[0];
    setItems((prev) => {
      const copy = [...prev];
      const target = copy[replaceIndex];
      if (!target) return prev;
      URL.revokeObjectURL(target.previewUrl);
      copy[replaceIndex] = {
        ...target,
        file: replacement,
        previewUrl: URL.createObjectURL(replacement),
        sizeMb: replacement.size / (1024 * 1024),
      };
      return copy;
    });
    setReplaceIndex(null);
    if (replaceInputRef.current) {
      replaceInputRef.current.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingOver(false);
    handleAddFiles(e.dataTransfer.files);
  };

  const handleRemove = (index: number) => {
    setItems((prev) => {
      const copy = [...prev];
      URL.revokeObjectURL(copy[index].previewUrl);
      copy.splice(index, 1);
      return copy;
    });
  };

  const handleClearAll = () => {
    setItems((prev) => {
      prev.forEach((item) => URL.revokeObjectURL(item.previewUrl));
      return [];
    });
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleMove = (index: number, direction: 'up' | 'down') => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= items.length) return;

    setItems((prev) => {
      const copy = [...prev];
      const temp = copy[index];
      copy[index] = copy[targetIndex];
      copy[targetIndex] = temp;
      return copy;
    });
  };

  const handleDragStartItem = (index: number) => setDraggedIndex(index);

  const handleDragOverItem = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === index) return;

    setItems((prev) => {
      const copy = [...prev];
      const draggedItem = copy[draggedIndex];
      copy.splice(draggedIndex, 1);
      copy.splice(index, 0, draggedItem);
      return copy;
    });
    setDraggedIndex(index);
  };

  const handleDragEndItem = () => setDraggedIndex(null);

  const updateSceneMeta = (index: number, field: 'preset' | 'customPrompt', value: string) => {
    setItems((prev) => {
      const copy = [...prev];
      if (!copy[index]) return prev;
      copy[index] = { ...copy[index], [field]: value };
      return copy;
    });
  };

  const handleLoadSamples = async () => {
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const createSampleBlob = (label: string, color: string, w = 1280, h = 720): Promise<File> => {
        return new Promise((resolve) => {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, w, h);
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 10;
          ctx.strokeRect(50, 50, w - 100, h - 100);
          ctx.fillStyle = '#FFFFFF';
          ctx.font = 'bold 44px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(label, w / 2, h / 2);
          ctx.font = '24px sans-serif';
          ctx.fillText('Real Estate Property Tour', w / 2, h / 2 + 50);

          canvas.toBlob((blob) => {
            resolve(new File([blob!], `${label.toLowerCase().replace(/\s+/g, '_')}.jpg`, { type: 'image/jpeg' }));
          }, 'image/jpeg');
        });
      };

      const sampleFiles = [
        await createSampleBlob('1. Exterior Facade', '#1e293b'),
        await createSampleBlob('2. Living Room', '#0f766e'),
        await createSampleBlob('3. Chef Kitchen', '#334155'),
      ];
      const presetDefaults = ['exterior_property_reveal', 'luxury_room_reveal', 'kitchen_showcase'];
      const newItems: FileWithMeta[] = sampleFiles.map((file, idx) => ({
        id: Math.random().toString(36).substring(2, 9),
        file,
        previewUrl: URL.createObjectURL(file),
        sizeMb: file.size / (1024 * 1024),
        preset: presetDefaults[idx] || '',
        customPrompt: '',
      }));

      setItems(newItems);
    } catch {
      setErrorMsg('Failed to generate sample photos.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const deapiProvider = providers.find((p) => p.id === 'deapi');
  const isProviderReady = deapiProvider ? deapiProvider.is_available : Boolean(health?.deapi_configured);
  const isServerlessRuntime = Boolean(health?.capabilities?.serverless ?? true);

  const handleCancelSubmit = () => {
    submitAbortRef.current?.abort();
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    if (items.length === 0) {
      setErrorMsg('Please upload at least one property photo before generating.');
      return;
    }
    if (!isProviderReady) {
      setErrorMsg(
        modelsError ||
          'DeAPI AI requires DEAPI_API_KEY configured on the server before generating videos.'
      );
      return;
    }

    setErrorMsg(null);
    setIsSubmitting(true);
    setSubmissionProgress(null);

    const abortController = new AbortController();
    submitAbortRef.current = abortController;

    const supportsSteps = selectedModel?.features?.supports_steps !== false;
    const supportsGuidance = selectedModel?.features?.supports_guidance === true;
    const supportsNeg = selectedModel?.features?.supports_negative_prompt !== false;
    const chosenModel = selectedModelSlug || DEFAULT_MODEL_SLUG;
    const durationS = Number((frames / Math.max(1, fps)).toFixed(2));

    try {
      if (!isServerlessRuntime) {
        const rawFiles = items.map((i) => i.file);
        const sceneSettings = items.map((i) => ({
          preset: i.preset || undefined,
          custom_prompt: i.customPrompt.trim() || undefined,
        }));
        const res = await createJob(rawFiles, {
          provider: 'deapi',
          model: chosenModel,
          aspectRatio,
          width: computedResolution.width,
          height: computedResolution.height,
          durationS,
          frames,
          fps,
          steps: supportsSteps ? steps : undefined,
          guidance: supportsGuidance ? guidance : undefined,
          negativePrompt: supportsNeg ? negativePrompt : undefined,
          preset: globalPreset,
          customPrompt: globalCustomPrompt.trim() || undefined,
          sceneSettings,
        });
        onJobStarted(res.job_id);
        return;
      }

      // Serverless per-scene submission: keeps every payload small and handles DeAPI per-minute 429 cooldowns gracefully
      const collectedClips: Array<{ r: string; p?: string; n: string }> = [];
      let actualModelUsed = chosenModel;
      let resolvedDimensions = computedResolution;
      let resolvedFrames = frames;
      let resolvedFps = fps;

      for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        const [preparedFile] = await prepareImagesForServerless([item.file]);
        const scenePreset = (item.preset || globalPreset).trim();
        const sceneCustom = item.customPrompt.trim() || globalCustomPrompt.trim() || undefined;

        if (idx > 0) {
          setSubmissionProgress({
            sceneIndex: idx,
            totalScenes: items.length,
            phase: 'submitting',
            cooldownSec: 0,
            message: `Preparing Scene ${idx + 1} of ${items.length} for DeAPI...`,
          });
          await sleepWithAbort(1500, abortController.signal);
        }

        let clipResp = null;
        const maxCooldownCycles = 6;

        for (let attempt = 0; attempt <= maxCooldownCycles; attempt += 1) {
          if (abortController.signal.aborted) {
            throw new DOMException('Submission cancelled.', 'AbortError');
          }
          setSubmissionProgress({
            sceneIndex: idx,
            totalScenes: items.length,
            phase: 'submitting',
            cooldownSec: 0,
            message: `Submitting Scene ${idx + 1} of ${items.length} to DeAPI AI...`,
          });

          try {
            clipResp = await submitClipToServerless(
              preparedFile,
              idx,
              items.length,
              {
                model: actualModelUsed,
                aspectRatio,
                width: computedResolution.width,
                height: computedResolution.height,
                durationS,
                frames,
                fps,
                steps: supportsSteps ? steps : undefined,
                guidance: supportsGuidance ? guidance : undefined,
                negativePrompt: supportsNeg ? negativePrompt : undefined,
                preset: scenePreset,
                customPrompt: sceneCustom,
              },
              abortController.signal
            );
            break;
          } catch (err: unknown) {
            if (err instanceof DOMException && err.name === 'AbortError') {
              throw err;
            }
            if (
              err instanceof StructuredApiError &&
              err.status === 429 &&
              err.retryable &&
              attempt < maxCooldownCycles
            ) {
              const waitSec = Math.max(2, (err.retryAfter ?? 15) + 1);
              for (let remaining = waitSec; remaining > 0; remaining -= 1) {
                setSubmissionProgress({
                  sceneIndex: idx,
                  totalScenes: items.length,
                  phase: 'cooldown',
                  cooldownSec: remaining,
                  message: `DeAPI minute rate-limit window active (${idx} of ${items.length} queued). Automatically submitting Scene ${idx + 1} in ${remaining}s...`,
                });
                await sleepWithAbort(1000, abortController.signal);
              }
              continue;
            }
            throw err;
          }
        }

        if (!clipResp) {
          throw new Error(`Unable to submit Scene ${idx + 1} after rate-limit cooldown retries.`);
        }

        actualModelUsed = clipResp.model_used || actualModelUsed;
        resolvedDimensions = {
          width: clipResp.resolved.width,
          height: clipResp.resolved.height,
        };
        resolvedFrames = clipResp.resolved.frames;
        resolvedFps = clipResp.resolved.fps;

        collectedClips.push({
          r: clipResp.request_id,
          p: clipResp.preset,
          n: clipResp.filename,
        });
      }

      setSubmissionProgress({
        sceneIndex: items.length - 1,
        totalScenes: items.length,
        phase: 'finalizing',
        cooldownSec: 0,
        message: 'All scenes queued on DeAPI! Opening live generation tracker...',
      });

      const finalized = await finalizeServerlessJob({
        model: actualModelUsed,
        settings: {
          aspect_ratio: aspectRatio,
          width: resolvedDimensions.width,
          height: resolvedDimensions.height,
          frames: resolvedFrames,
          fps: resolvedFps,
          preset: globalPreset,
        },
        clips: collectedClips,
      });
      onJobStarted(finalized.job_id);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMsg('Walkthrough submission cancelled.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to start video generation.');
      }
      setIsSubmitting(false);
      setSubmissionProgress(null);
    } finally {
      if (submitAbortRef.current === abortController) {
        submitAbortRef.current = null;
      }
    }
  };

  const minFrames = selectedModel?.limits?.min_frames ?? 25;
  const maxFrames = selectedModel?.limits?.max_frames ?? 241;
  const minFps = selectedModel?.limits?.min_fps ?? selectedModel?.defaults?.fps ?? 24;
  const maxFps = selectedModel?.limits?.max_fps ?? selectedModel?.defaults?.fps ?? 30;
  const minSteps = selectedModel?.limits?.min_steps ?? 1;
  const maxSteps = selectedModel?.limits?.max_steps ?? 20;
  const supportsSteps = selectedModel?.features?.supports_steps !== false;
  const supportsGuidance = selectedModel?.features?.supports_guidance === true;
  const supportsNegative = selectedModel?.features?.supports_negative_prompt !== false;

  return (
    <div className="max-w-5xl mx-auto space-y-8 py-6 px-4">
      {/* Hidden input for replacing a single photo */}
      <input
        ref={replaceInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={(e) => handleReplaceFile(e.target.files)}
      />

      {/* Hero Header */}
      <div className="text-center space-y-2">
        <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 sm:text-4xl">
          Transform Real Estate Photos into Cinematic Walkthroughs
        </h1>
        <p className="text-slate-600 max-w-2xl mx-auto text-sm sm:text-base">
          Upload property photos, sequence rooms, choose architectural camera motions powered by DeAPI
          image-to-video, and export your walkthrough scenes.
        </p>
      </div>

      {/* Error Alert */}
      {errorMsg && (
        <div className="bg-red-50 border-l-4 border-red-500 p-4 rounded-md flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-red-800 flex-1">{errorMsg}</div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-red-500 hover:text-red-700 text-xs font-semibold uppercase"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Live Submission / Cooldown Progress Banner */}
      {submissionProgress && (
        <div
          className={`border-l-4 p-4 rounded-md flex items-center justify-between gap-3 ${
            submissionProgress.phase === 'cooldown'
              ? 'bg-amber-50 border-amber-500 text-amber-900'
              : 'bg-blue-50 border-blue-500 text-blue-900'
          }`}
        >
          <div className="flex items-center gap-3 text-sm font-medium">
            {submissionProgress.phase === 'cooldown' ? (
              <Clock className="w-5 h-5 text-amber-600 flex-shrink-0" />
            ) : (
              <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin flex-shrink-0" />
            )}
            <span>{submissionProgress.message}</span>
          </div>
          <button
            type="button"
            onClick={handleCancelSubmit}
            className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded border border-current/25 hover:bg-black/5"
          >
            <X className="w-3.5 h-3.5" />
            Cancel
          </button>
        </div>
      )}

      {/* STEP 1: Upload Property Photos */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold inline-flex items-center justify-center">
              1
            </span>
            Upload Property Photos
          </h2>
          {items.length > 0 && (
            <button
              type="button"
              onClick={handleClearAll}
              className="text-xs font-semibold text-slate-500 hover:text-red-600 transition"
            >
              Clear All ({items.length})
            </button>
          )}
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingOver(true);
          }}
          onDragLeave={() => setIsDraggingOver(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all ${
            isDraggingOver
              ? 'border-blue-500 bg-blue-50/50 scale-[1.01]'
              : 'border-slate-300 hover:border-slate-400 bg-white'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => handleAddFiles(e.target.files)}
          />
          <div className="flex flex-col items-center justify-center space-y-3">
            <div className="w-12 h-12 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center">
              <Upload className="w-6 h-6" />
            </div>
            <div>
              <span className="font-semibold text-blue-600 hover:underline">Click to browse</span> or drag and drop listing photos here
            </div>
            <p className="text-xs text-slate-500">
              JPEG, PNG, or WebP • Auto-normalized for DeAPI (≤10MB) • Max {MAX_UPLOAD_MB}MB upload • Up to {MAX_IMAGES} scenes
            </p>
          </div>
        </div>

        {items.length === 0 && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={handleLoadSamples}
              disabled={isSubmitting}
              className="inline-flex items-center gap-2 text-sm text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 px-4 py-2 rounded-lg font-medium transition"
            >
              <Sparkles className="w-4 h-4 text-amber-500" />
              Load Sample Real Estate Photos (1-Click Demo)
            </button>
          </div>
        )}

        {/* Uploaded Scene Cards */}
        {items.length > 0 && (
          <div className="space-y-3 pt-2">
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span className="flex items-center gap-1.5 font-semibold text-slate-700">
                <ImageIcon className="w-4 h-4 text-slate-500" />
                Tour Sequence ({items.length} of {MAX_IMAGES} scenes)
              </span>
              <span>Drag cards or use arrows to reorder room progression</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {items.map((item, idx) => (
                <div
                  key={item.id}
                  draggable
                  onDragStart={() => handleDragStartItem(idx)}
                  onDragOver={(e) => handleDragOverItem(e, idx)}
                  onDragEnd={handleDragEndItem}
                  className={`bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm hover:shadow-md transition ${
                    draggedIndex === idx ? 'opacity-40 border-blue-500' : ''
                  }`}
                >
                  {/* Preview */}
                  <div className="aspect-video bg-slate-100 relative overflow-hidden cursor-grab active:cursor-grabbing">
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="w-full h-full object-cover"
                    />
                    <div className="absolute top-2 left-2 bg-slate-950/80 text-white text-xs px-2 py-0.5 rounded font-mono font-bold">
                      Scene #{idx + 1}
                    </div>
                    <div className="absolute top-2 right-2 flex gap-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setReplaceIndex(idx);
                          replaceInputRef.current?.click();
                        }}
                        className="p-1.5 bg-slate-900/80 hover:bg-slate-900 text-white rounded-md shadow"
                        title="Replace photo"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemove(idx);
                        }}
                        className="p-1.5 bg-red-600/90 hover:bg-red-600 text-white rounded-md shadow"
                        title="Remove photo"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Card Header & Reorder */}
                  <div className="px-3 py-2 flex items-center justify-between text-xs text-slate-600 border-t border-slate-100 bg-slate-50/50">
                    <div className="truncate max-w-[155px] font-medium" title={item.file.name}>
                      {item.file.name} ({item.sizeMb.toFixed(1)}MB)
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => handleMove(idx, 'up')}
                        className="p-1 hover:bg-slate-200 rounded disabled:opacity-30"
                        title="Move earlier"
                      >
                        <MoveUp className="w-3.5 h-3.5 text-slate-600" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === items.length - 1}
                        onClick={() => handleMove(idx, 'down')}
                        className="p-1 hover:bg-slate-200 rounded disabled:opacity-30"
                        title="Move later"
                      >
                        <MoveDown className="w-3.5 h-3.5 text-slate-600" />
                      </button>
                      <div className="p-1 text-slate-400" title="Drag to reorder">
                        <GripVertical className="w-3.5 h-3.5" />
                      </div>
                    </div>
                  </div>

                  {/* Per-scene preset & prompt override */}
                  <div className="p-3 space-y-2 border-t border-slate-100 text-xs">
                    <select
                      value={item.preset}
                      onChange={(e) => updateSceneMeta(idx, 'preset', e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-md px-2 py-1.5 text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                      <option value="">Use Walkthrough Default Preset</option>
                      {presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={item.customPrompt}
                      onChange={(e) => updateSceneMeta(idx, 'customPrompt', e.target.value)}
                      placeholder="Optional scene note (e.g. highlight bay window)"
                      className="w-full bg-white border border-slate-200 rounded-md px-2 py-1.5 text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* STEP 2: DeAPI AI Engine & Generation Settings */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm space-y-6">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold inline-flex items-center justify-center">
              2
            </span>
            DeAPI AI Engine & Generation Settings
          </h2>
          <button
            type="button"
            onClick={() => void loadModels(true)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh DeAPI Models
          </button>
        </div>

        {providersError && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div>{providersError}</div>
          </div>
        )}

        {/* Active DeAPI Engine Card */}
        <div className="p-4 rounded-xl border border-blue-600 bg-blue-50/40 flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="font-bold text-sm text-slate-900 flex items-center gap-2">
              <Cpu className="w-4 h-4 text-blue-600" />
              {deapiProvider?.name || 'DeAPI AI (Image-to-Video)'}
            </div>
            <p className="text-xs text-slate-600">
              {deapiProvider?.description ||
                'Realistic AI property walkthrough generation via DeAPI v2 (/api/v2/videos/animations).'}
            </p>
          </div>
          <span
            className={`text-[11px] font-semibold px-2.5 py-1 rounded-full flex-shrink-0 ${
              isProviderReady ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-800'
            }`}
          >
            {isProviderReady ? 'API Connected' : 'Key Required'}
          </span>
        </div>

        {!isProviderReady && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-xs text-amber-900 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div>
              <strong>DEAPI_API_KEY is not configured on the server.</strong> Add{' '}
              <code className="bg-amber-100 px-1 py-0.5 rounded">DEAPI_API_KEY</code> to your Vercel
              environment variables to generate walkthrough videos.
            </div>
          </div>
        )}

        {/* Dynamic DeAPI Model Parameters */}
        <div className="space-y-5 border-t border-slate-100 pt-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Model Selector */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center justify-between">
                <span>DeAPI Video Model</span>
                <span className="text-[11px] font-medium normal-case text-slate-500">
                  {modelsIsLive ? 'Live API Catalog' : isProviderReady ? 'Default Model Ready' : 'Disconnected'}
                </span>
              </label>
              <select
                value={selectedModelSlug}
                disabled={models.length === 0 && !isProviderReady}
                onChange={(e) => setSelectedModelSlug(e.target.value)}
                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm font-medium text-slate-900 disabled:bg-slate-100 disabled:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {models.length === 0 ? (
                  <option value={DEFAULT_MODEL_SLUG}>
                    {isProviderReady ? `${DEFAULT_MODEL_SLUG} (Default)` : 'No live DeAPI models loaded'}
                  </option>
                ) : (
                  models.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.name} ({m.slug})
                    </option>
                  ))
                )}
              </select>
              {modelsError && (
                <p className="text-[11px] text-amber-700 font-medium">{modelsError}</p>
              )}
            </div>

            {/* Aspect Ratio / Computed Model Resolution */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center justify-between">
                <span>Aspect Ratio & Canvas</span>
                <span className="text-[11px] font-mono font-semibold text-blue-600">
                  {computedResolution.width}×{computedResolution.height}px
                </span>
              </label>
              <select
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value)}
                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {ASPECT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
            {/* Frames / Duration */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>Clip Length ({frames} frames)</span>
                <span className="font-mono text-blue-600">
                  {(frames / Math.max(1, fps)).toFixed(1)}s
                </span>
              </label>
              <input
                type="range"
                min={minFrames}
                max={maxFrames}
                step={1}
                value={frames}
                onChange={(e) => setFrames(Number(e.target.value))}
                className="w-full accent-blue-600"
              />
              <div className="flex justify-between text-[11px] text-slate-400">
                <span>{minFrames}f</span>
                <span>{maxFrames}f</span>
              </div>
            </div>

            {/* FPS */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>Frame Rate (FPS)</span>
                <span className="font-mono text-slate-800">{fps} fps</span>
              </label>
              {minFps === maxFps ? (
                <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                  Fixed by model: <strong>{minFps} FPS</strong>
                </div>
              ) : (
                <input
                  type="range"
                  min={minFps}
                  max={maxFps}
                  step={1}
                  value={fps}
                  onChange={(e) => setFps(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
              )}
            </div>

            {/* Steps (only when model supports steps) */}
            {supportsSteps && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                  <span>Inference Steps</span>
                  <span className="font-mono text-slate-800">{steps}</span>
                </label>
                <input
                  type="range"
                  min={minSteps}
                  max={maxSteps}
                  step={1}
                  value={steps}
                  onChange={(e) => setSteps(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
                <div className="flex justify-between text-[11px] text-slate-400">
                  <span>Fast ({minSteps})</span>
                  <span>High Detail ({maxSteps})</span>
                </div>
              </div>
            )}

            {/* Guidance (only when model declares supports_guidance: true) */}
            {supportsGuidance && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                  <span>Guidance Scale</span>
                  <span className="font-mono text-slate-800">{guidance}</span>
                </label>
                <input
                  type="range"
                  min={selectedModel?.limits?.min_guidance ?? 1}
                  max={selectedModel?.limits?.max_guidance ?? 20}
                  step={0.5}
                  value={guidance}
                  onChange={(e) => setGuidance(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
              </div>
            )}
          </div>

          {supportsNegative && (
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">
                Negative Prompt (Architectural Artifacts Protection)
              </label>
              <input
                type="text"
                value={negativePrompt}
                onChange={(e) => setNegativePrompt(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          )}
        </div>
      </section>

      {/* STEP 3: Real Estate Motion Presets & Prompt Editor */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold inline-flex items-center justify-center">
              3
            </span>
            Real Estate Camera Motion & Prompt Direction
          </h2>
          <span className="text-xs text-slate-500 flex items-center gap-1">
            <Compass className="w-3.5 h-3.5 text-blue-600" />
            {presets.length || 10} Architectural Presets
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {presets.map((p) => {
            const active = globalPreset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setGlobalPreset(p.id)}
                className={`text-left p-3 rounded-lg border transition ${
                  active
                    ? 'border-blue-600 bg-blue-50 text-blue-950 ring-1 ring-blue-500'
                    : 'border-slate-200 hover:border-slate-300 bg-white text-slate-700'
                }`}
              >
                <div className="text-xs font-bold">{p.name}</div>
                <div className="text-[11px] text-slate-500 mt-1 line-clamp-2">{p.description}</div>
              </button>
            );
          })}
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
            <Wand2 className="w-3.5 h-3.5 text-blue-600" />
            Custom Real Estate Prompt Enhancement (Optional)
          </label>
          <textarea
            rows={2}
            value={globalCustomPrompt}
            onChange={(e) => setGlobalCustomPrompt(e.target.value)}
            placeholder="Describe desired focus across scenes (e.g. Showcase warm natural sunlight through floor-to-ceiling windows, hardwood floors, and open-concept flow)"
            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <p className="text-[11px] text-slate-500">
            Our real estate prompt enhancer automatically preserves room geometry, lighting balance, and furniture layout.
          </p>
        </div>

        {/* Submit Bar */}
        <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span>Live DeAPI v2 Scene Generation • Sequential MP4 Playback & Downloads</span>
          </div>

          <button
            type="button"
            disabled={items.length === 0 || isSubmitting || !isProviderReady}
            onClick={() => void handleSubmit()}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white font-bold px-8 py-3 rounded-lg shadow-sm transition"
          >
            {isSubmitting ? (
              <>
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>
                  {submissionProgress?.phase === 'cooldown'
                    ? `Resuming in ${submissionProgress.cooldownSec}s...`
                    : submissionProgress
                    ? `Submitting ${submissionProgress.sceneIndex + 1}/${submissionProgress.totalScenes}...`
                    : 'Submitting Walkthrough...'}
                </span>
              </>
            ) : (
              <>
                <Film className="w-4 h-4" />
                <span>Generate Walkthrough Video</span>
              </>
            )}
          </button>
        </div>
      </section>
    </div>
  );
};
