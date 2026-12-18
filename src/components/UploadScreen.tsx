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
  roomLabel: string;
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
const ROOM_LABELS = [
  'Exterior',
  'Entrance',
  'Living Room',
  'Kitchen',
  'Bedroom',
  'Bathroom',
  'Garden / Patio',
];
const CROSSFADE_S = 0.5;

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

export const UploadScreen: React.FC<UploadScreenProps> = ({
  health,
  onJobStarted,
}) => {
  const [items, setItems] = useState<FileWithMeta[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<'deapi' | 'kie'>('deapi');
  const [providersError, setProvidersError] = useState<string | null>(null);

  // DeAPI dynamic model & preset state
  const [models, setModels] = useState<DeapiModel[]>([]);
  const [modelsIsLive, setModelsIsLive] = useState<boolean>(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [selectedModelSlug, setSelectedModelSlug] = useState<string>(DEFAULT_MODEL_SLUG);

  const [presets, setPresets] = useState<MotionPreset[]>([]);
  const [globalPreset, setGlobalPreset] = useState<string>('slow_push_in');
  const [globalCustomPrompt, setGlobalCustomPrompt] = useState<string>('');
  const [negativePrompt, setNegativePrompt] = useState<string>('');

  // Generation settings derived dynamically from selected DeAPI model or Kie 5s default
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const [kieClipDurationS, setKieClipDurationS] = useState<number>(5);
  const [frames, setFrames] = useState<number>(120);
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
    const fiveSecTarget = Math.min(maxFr, nextFps * 5);
    const nextFr = Math.max(minFr, Math.min(maxFr, defs.frames && defs.frames >= fiveSecTarget ? defs.frames : fiveSecTarget));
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

    const baseOffset = items.length;
    const newItems: FileWithMeta[] = valid.map((file, i) => ({
      id: Math.random().toString(36).substring(2, 9),
      file,
      previewUrl: URL.createObjectURL(file),
      sizeMb: file.size / (1024 * 1024),
      preset: '',
      customPrompt: '',
      roomLabel: ROOM_LABELS[(baseOffset + i) % ROOM_LABELS.length],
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

  const updateSceneMeta = (index: number, field: 'preset' | 'customPrompt' | 'roomLabel', value: string) => {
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
        await createSampleBlob('4. Primary Bedroom', '#1e3a8a'),
      ];
      const presetDefaults = ['slow_push_in', 'slow_pan', 'kitchen_showcase', 'bedroom_showcase'];
      const roomDefaults = ['Exterior', 'Living Room', 'Kitchen', 'Bedroom'];
      const newItems: FileWithMeta[] = sampleFiles.map((file, idx) => ({
        id: Math.random().toString(36).substring(2, 9),
        file,
        previewUrl: URL.createObjectURL(file),
        sizeMb: file.size / (1024 * 1024),
        preset: presetDefaults[idx] || '',
        customPrompt: '',
        roomLabel: roomDefaults[idx] || 'Room',
      }));

      setItems(newItems);
    } catch {
      setErrorMsg('Failed to generate sample photos.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const activeProviderMeta = providers.find((p) => p.id === selectedProvider);
  const isProviderReady = activeProviderMeta
    ? activeProviderMeta.is_available
    : selectedProvider === 'kie'
    ? Boolean(health?.kie_configured)
    : Boolean(health?.deapi_configured);
  const isServerlessRuntime = Boolean(health?.capabilities?.serverless ?? false);
  const hasFfmpegStitching = Boolean(health?.capabilities?.multi_clip_stitching ?? true);

  const walkthroughEstimate = useMemo(() => {
    const count = items.length;
    const baseClipS =
      selectedProvider === 'kie'
        ? kieClipDurationS
        : Number((frames / Math.max(1, fps)).toFixed(1));
    const maxClipS =
      selectedProvider === 'kie'
        ? 15
        : Math.max(5, Math.floor((selectedModel?.limits?.max_frames ?? 241) / Math.max(1, fps)));
    let effectiveClipS = Math.max(5, Math.min(maxClipS, baseClipS));
    let autoExtended = false;
    if (count > 0 && count < 4) {
      const neededPerClip = Math.ceil((15.0 + Math.max(0, count - 1) * CROSSFADE_S) / count);
      if (neededPerClip > effectiveClipS) {
        effectiveClipS = Math.min(maxClipS, neededPerClip);
        autoExtended = true;
      }
    }
    const stitchedTotalS =
      count === 0
        ? 0
        : Number(Math.max(effectiveClipS, count * effectiveClipS - Math.max(0, count - 1) * CROSSFADE_S).toFixed(1));
    return { count, effectiveClipS, stitchedTotalS, autoExtended };
  }, [items.length, selectedProvider, kieClipDurationS, frames, fps, selectedModel]);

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
        selectedProvider === 'kie'
          ? 'Kie.ai requires KIE_API_KEY configured on the server before generating videos.'
          : modelsError ||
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
    const chosenModel =
      selectedProvider === 'kie'
        ? 'wan/2-7-image-to-video'
        : selectedModelSlug || DEFAULT_MODEL_SLUG;
    const durationS = walkthroughEstimate.effectiveClipS;

    try {
      if (!isServerlessRuntime) {
        const rawFiles = items.map((i) => i.file);
        const sceneSettings = items.map((i) => ({
          preset: i.preset || undefined,
          custom_prompt: i.customPrompt.trim() || undefined,
          room_label: i.roomLabel || undefined,
        }));
        const res = await createJob(rawFiles, {
          provider: selectedProvider,
          model: chosenModel,
          aspectRatio,
          width: selectedProvider === 'deapi' ? computedResolution.width : undefined,
          height: selectedProvider === 'deapi' ? computedResolution.height : undefined,
          durationS,
          frames: selectedProvider === 'deapi' ? frames : undefined,
          fps: selectedProvider === 'deapi' ? fps : 24,
          steps: selectedProvider === 'deapi' && supportsSteps ? steps : undefined,
          guidance: selectedProvider === 'deapi' && supportsGuidance ? guidance : undefined,
          negativePrompt: supportsNeg ? negativePrompt : undefined,
          preset: globalPreset,
          customPrompt: globalCustomPrompt.trim() || undefined,
          sceneSettings,
        });
        onJobStarted(res.job_id);
        return;
      }

      // Serverless per-scene submission
      const collectedClips: Array<{ r: string; p?: string; n: string; pr?: 'deapi' | 'kie' }> = [];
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
            message: `Preparing Clip ${idx + 1} of ${items.length} for ${selectedProvider === 'kie' ? 'Kie.ai' : 'deAPI'}...`,
          });
          await sleepWithAbort(1000, abortController.signal);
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
            message: `Submitting Clip ${idx + 1} of ${items.length} to ${selectedProvider === 'kie' ? 'Kie.ai' : 'deAPI'}...`,
          });

          try {
            clipResp = await submitClipToServerless(
              preparedFile,
              idx,
              items.length,
              {
                provider: selectedProvider,
                model: actualModelUsed,
                aspectRatio,
                width: selectedProvider === 'deapi' ? computedResolution.width : undefined,
                height: selectedProvider === 'deapi' ? computedResolution.height : undefined,
                durationS,
                frames: selectedProvider === 'deapi' ? frames : undefined,
                fps: selectedProvider === 'deapi' ? fps : 24,
                steps: selectedProvider === 'deapi' && supportsSteps ? steps : undefined,
                guidance: selectedProvider === 'deapi' && supportsGuidance ? guidance : undefined,
                negativePrompt: supportsNeg ? negativePrompt : undefined,
                preset: scenePreset,
                customPrompt: sceneCustom,
                roomLabel: item.roomLabel,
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
                  message: `Rate-limit window active (${idx} of ${items.length} queued). Automatically submitting Clip ${idx + 1} in ${remaining}s...`,
                });
                await sleepWithAbort(1000, abortController.signal);
              }
              continue;
            }
            throw err;
          }
        }

        if (!clipResp) {
          throw new Error(`Unable to submit Clip ${idx + 1} after rate-limit cooldown retries.`);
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
          pr: selectedProvider,
          p: clipResp.preset,
          n: clipResp.filename,
        });
      }

      setSubmissionProgress({
        sceneIndex: items.length - 1,
        totalScenes: items.length,
        phase: 'finalizing',
        cooldownSec: 0,
        message: 'All clips queued! Opening live walkthrough tracker...',
      });

      const finalized = await finalizeServerlessJob({
        provider: selectedProvider,
        model: actualModelUsed,
        settings: {
          aspect_ratio: aspectRatio,
          width: resolvedDimensions.width,
          height: resolvedDimensions.height,
          duration_s: durationS,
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
          Multi-Photo Property Walkthroughs
        </h1>
        <p className="text-slate-600 max-w-2xl mx-auto text-sm sm:text-base">
          Upload 3–6 property photos in room order (Exterior, Entrance, Living, Kitchen, Bedroom, Bathroom), pick your provider (deAPI or Kie.ai), and produce a 15–30s walkthrough MP4.
        </p>
      </div>

      {/* Serverless FFmpeg Disclosure */}
      {health && !hasFfmpegStitching && (
        <div className="bg-amber-50 border border-amber-200 p-4 rounded-xl flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-xs sm:text-sm text-amber-900">
            <strong>Serverless Mode Active:</strong> Serverless hosts such as Vercel do not include FFmpeg, so individual clips play sequentially in the result player. Deploy via Docker, Railway, Render, Fly.io, or Cloud Run to stitch all clips with 0.5s crossfades into one downloadable MP4.
          </div>
        </div>
      )}

      {/* Error Alert */}
      {errorMsg && (
        <div className="bg-red-50 border border-red-200 p-4 rounded-xl flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-red-800 flex-1">{errorMsg}</div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-red-600 hover:text-red-800 text-xs font-semibold uppercase"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Live Submission / Cooldown Progress Banner */}
      {submissionProgress && (
        <div
          className={`border p-4 rounded-xl flex items-center justify-between gap-3 ${
            submissionProgress.phase === 'cooldown'
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : 'bg-blue-50 border-blue-200 text-blue-900'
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

                  {/* Per-scene room label, preset & prompt override */}
                  <div className="p-3 space-y-2 border-t border-slate-100 text-xs">
                    <select
                      aria-label={`Scene ${idx + 1} room tag`}
                      value={item.roomLabel}
                      onChange={(e) => updateSceneMeta(idx, 'roomLabel', e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-md px-2 py-1.5 font-semibold text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                      {ROOM_LABELS.map((room) => (
                        <option key={room} value={room}>
                          Room: {room}
                        </option>
                      ))}
                    </select>
                    <select
                      value={item.preset}
                      onChange={(e) => updateSceneMeta(idx, 'preset', e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-md px-2 py-1.5 text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                      <option value="">Use Walkthrough Default Motion</option>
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

      {/* STEP 2: Video Provider & Generation Settings */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm space-y-6">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold inline-flex items-center justify-center">
              2
            </span>
            Video Provider & Output Format
          </h2>
          {selectedProvider === 'deapi' && (
            <button
              type="button"
              onClick={() => void loadModels(true)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh deAPI Models
            </button>
          )}
        </div>

        {providersError && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div>{providersError}</div>
          </div>
        )}

        {/* Provider Dropdown + Engine Summary */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
          <div className="space-y-1.5">
            <label
              htmlFor="walkthrough-provider-select"
              className="text-xs font-bold text-slate-700 uppercase tracking-wide block"
            >
              Video Generation Provider
            </label>
            <select
              id="walkthrough-provider-select"
              value={selectedProvider}
              onChange={(e) => setSelectedProvider(e.target.value as 'deapi' | 'kie')}
              className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2.5 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="deapi">deAPI (Default)</option>
              <option value="kie">Kie.ai</option>
            </select>
            <p className="text-[11px] text-slate-500">
              {selectedProvider === 'kie'
                ? 'Model: wan/2-7-image-to-video (720p, first_frame_url, 5–15s per clip)'
                : 'Uses deAPI v2 (/api/v2/videos/animations) with live model limits'}
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <div className="font-bold text-sm text-slate-900 flex items-center gap-2">
                <Cpu className="w-4 h-4 text-blue-600 flex-shrink-0" />
                <span className="truncate">
                  {activeProviderMeta?.name || (selectedProvider === 'kie' ? 'Kie.ai' : 'deAPI')}
                </span>
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                {walkthroughEstimate.count > 0
                  ? `${walkthroughEstimate.count} clip(s) × ${walkthroughEstimate.effectiveClipS}s${
                      walkthroughEstimate.autoExtended ? ' (auto-extended for ≥15s)' : ''
                    } → ~${walkthroughEstimate.stitchedTotalS}s walkthrough`
                  : 'Target: 3–6 photos → 15–30s stitched MP4'}
              </div>
            </div>
            <span
              className={`text-[11px] font-semibold px-2.5 py-1 rounded-md border flex-shrink-0 ${
                isProviderReady
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
            >
              {isProviderReady ? 'API Connected' : 'Key Required'}
            </span>
          </div>
        </div>

        {!isProviderReady && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-xs text-amber-900 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div>
              <strong>
                {selectedProvider === 'kie' ? 'KIE_API_KEY' : 'DEAPI_API_KEY'} is not configured on the server.
              </strong>{' '}
              Add{' '}
              <code className="bg-amber-100 px-1 py-0.5 rounded">
                {selectedProvider === 'kie' ? 'KIE_API_KEY' : 'DEAPI_API_KEY'}
              </code>{' '}
              to your server environment variables to generate videos with this provider.
            </div>
          </div>
        )}

        {/* Provider-Specific Parameters */}
        <div className="space-y-5 border-t border-slate-100 pt-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {selectedProvider === 'deapi' ? (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center justify-between">
                  <span>deAPI Video Model</span>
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
                      {isProviderReady ? `${DEFAULT_MODEL_SLUG} (Default)` : 'No live deAPI models loaded'}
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
            ) : (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center justify-between">
                  <span>Kie.ai Video Model</span>
                  <span className="text-[11px] font-mono font-semibold text-blue-600">720p</span>
                </label>
                <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm font-mono font-medium text-slate-800">
                  wan/2-7-image-to-video (5–15s, first_frame_url)
                </div>
              </div>
            )}

            {/* Aspect Ratio Selector */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center justify-between">
                <span>Aspect Ratio & Output</span>
                <span className="text-[11px] font-mono font-semibold text-blue-600 tabular-nums">
                  {selectedProvider === 'kie'
                    ? aspectRatio === '9:16'
                      ? '720×1280px'
                      : '1280×720px'
                    : `${computedResolution.width}×${computedResolution.height}px`}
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

          {selectedProvider === 'kie' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center justify-between tabular-nums">
                  <span>Clip Duration (per photo)</span>
                  <span className="font-mono text-blue-600">{kieClipDurationS}s</span>
                </label>
                <input
                  type="range"
                  min={5}
                  max={10}
                  step={1}
                  value={kieClipDurationS}
                  onChange={(e) => setKieClipDurationS(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
                <div className="flex justify-between text-[11px] text-slate-400">
                  <span>5s (6 photos ≈ 27.5s)</span>
                  <span>10s</span>
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-600 flex items-center">
                Rate limit queue enforces ≤20 new requests per 10s, persists every taskId, and skips completed clips on retry.
              </div>
            </div>
          ) : (
            <>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
            {/* Frames / Duration */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>Clip Length ({frames} frames)</span>
                <span className="font-mono text-blue-600 tabular-nums">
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
          </>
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
            Prompt preservation rule automatically appended: &ldquo;keep the room exactly as photographed; do not add, remove or change furniture, walls, windows or layout.&rdquo;
          </p>
        </div>

        {/* Submit Bar */}
        <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="text-xs text-slate-600 flex items-center gap-1.5 tabular-nums">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
            <span>
              {walkthroughEstimate.count > 0
                ? `${walkthroughEstimate.count} clip(s) × ${walkthroughEstimate.effectiveClipS}s${
                    hasFfmpegStitching ? ' with 0.5s crossfades' : ''
                  } (~${walkthroughEstimate.stitchedTotalS}s total)`
                : 'Ready to generate 15–30s property walkthrough'}
            </span>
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
