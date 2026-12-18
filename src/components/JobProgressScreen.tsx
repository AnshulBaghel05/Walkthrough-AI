import React, { useEffect, useState, useRef } from 'react';
import {
  RotateCcw,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  Film,
  Sparkles,
  ArrowLeft,
} from 'lucide-react';
import { fetchJob, retryJob, JobDetail, ClipDetail, HealthResponse, StructuredApiError } from '../api/client';

interface JobProgressScreenProps {
  jobId: string;
  health?: HealthResponse | null;
  onCompleted: (job: JobDetail) => void;
  onBackToUpload: () => void;
}

export const JobProgressScreen: React.FC<JobProgressScreenProps> = ({
  jobId,
  health,
  onCompleted,
  onBackToUpload,
}) => {
  const [job, setJob] = useState<JobDetail | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isRetrying, setIsRetrying] = useState<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);
  const completedRef = useRef<boolean>(false);
  const consecutiveErrorsRef = useRef<number>(0);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const scheduleNextPoll = (delayMs = 5000) => {
    stopPolling();
    if (!mountedRef.current || completedRef.current) return;
    pollTimerRef.current = window.setTimeout(() => {
      void runPollLoop();
    }, delayMs);
  };

  const runPollLoop = async () => {
    if (!mountedRef.current || completedRef.current) return;
    let nextDelay = 5000;
    try {
      const data = await fetchJob(jobId);
      if (!mountedRef.current || completedRef.current) return;

      consecutiveErrorsRef.current = 0;
      setErrorMsg(null);
      setJob(data);

      if (data.status === 'completed') {
        const hasPlayableVideo = Boolean(
          data.output_url ||
            data.videoUrl ||
            (data.clip_urls && data.clip_urls.length > 0) ||
            (data.result_urls && data.result_urls.length > 0) ||
            data.per_clip_progress.some((c) => Boolean(c.path || c.remote_result_url))
        );
        if (hasPlayableVideo) {
          completedRef.current = true;
          stopPolling();
          onCompleted(data);
          return;
        }
        setErrorMsg('Generation completed on DeAPI, but no playable video URL was returned.');
        stopPolling();
        return;
      }

      if (data.status === 'failed') {
        stopPolling();
        return;
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      if (err instanceof StructuredApiError && err.status === 429 && err.retryable) {
        nextDelay = Math.max(10000, ((err.retryAfter ?? 15) + 1) * 1000);
        scheduleNextPoll(nextDelay);
        return;
      }
      consecutiveErrorsRef.current += 1;
      const msg = err instanceof Error ? err.message : 'Error fetching job progress.';
      // Keep polling through brief network hiccups; display banner if it persists
      if (consecutiveErrorsRef.current >= 2) {
        setErrorMsg(msg);
      }
    }

    scheduleNextPoll(nextDelay);
  };

  useEffect(() => {
    mountedRef.current = true;
    completedRef.current = false;
    consecutiveErrorsRef.current = 0;
    setErrorMsg(null);
    void runPollLoop();

    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [jobId]);

  const handleRetry = async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    setErrorMsg(null);
    completedRef.current = false;
    consecutiveErrorsRef.current = 0;
    stopPolling();
    try {
      await retryJob(jobId);
      await runPollLoop();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to retry job.');
    } finally {
      setIsRetrying(false);
    }
  };

  const getProviderLabel = (providerId?: string | null) => {
    if (!providerId || providerId === 'deapi') return 'deAPI';
    if (providerId === 'kie') return 'Kie.ai';
    return providerId;
  };

  const clips = job?.per_clip_progress || [];
  const totalClips = clips.length || 1;
  const completedClips = clips.filter((c) => c.status === 'completed').length;
  const failedClipsCount = clips.filter((c) => c.status === 'failed').length;

  // Real aggregated percentage from completed clips + active DeAPI remote_progress
  const weightedSum = clips.reduce((acc, c) => {
    if (c.status === 'completed') return acc + 100;
    if (c.status === 'generating' && typeof c.remote_progress === 'number') {
      return acc + Math.max(0, Math.min(99, c.remote_progress));
    }
    return acc;
  }, 0);
  const progressPercent = clips.length > 0 ? Math.min(100, Math.round(weightedSum / totalClips)) : 0;

  const getClipStatusBadge = (clip: ClipDetail) => {
    if (clip.status === 'completed') {
      return (
        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
          {clip.fallback_used
            ? 'Ken Burns (Fallback)'
            : clip.provider_used
            ? getProviderLabel(clip.provider_used)
            : 'Completed'}
        </span>
      );
    }
    if (clip.status === 'generating') {
      const pctLabel =
        typeof clip.remote_progress === 'number' && clip.remote_progress > 0
          ? ` ${Math.round(clip.remote_progress)}%`
          : '';
      return (
        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
          <Loader2 className="w-3 h-3 text-blue-600 animate-spin" />
          Generating ({getProviderLabel(job?.provider)}){pctLabel}
        </span>
      );
    }
    if (clip.status === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
          <AlertTriangle className="w-3 h-3 text-red-600" />
          Failed
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
        <Clock className="w-3 h-3 text-slate-400" />
        Queued
      </span>
    );
  };

  const isServerless = Boolean(health?.capabilities?.serverless);

  return (
    <div className="max-w-3xl mx-auto space-y-8 py-8 px-4">
      <div>
        <button
          type="button"
          onClick={onBackToUpload}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-800 transition"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Upload
        </button>
      </div>

      {/* Header status */}
      <div className="text-center space-y-3">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200">
          <Film className="w-3.5 h-3.5" />
          <span>Job {jobId.substring(0, 8)}</span>
          {job?.model && <span className="font-mono text-blue-800">• {job.model}</span>}
        </div>

        <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900">
          {job?.status === 'processing'
            ? 'Generating Your Property Walkthrough'
            : job?.status === 'completed'
            ? 'Walkthrough Video Complete!'
            : job?.status === 'failed'
            ? 'Generation Failed'
            : 'Walkthrough Queued in Pipeline'}
        </h1>

        <p className="text-sm text-slate-600 max-w-lg mx-auto">
          {isServerless
            ? `Generating each uploaded scene via ${getProviderLabel(job?.provider)} in exact room order.`
            : 'Processing clips sequentially with rate-limit protection and stitching 0.5s crossfades into one walkthrough MP4.'}
        </p>
      </div>

      {/* Error Banner */}
      {(errorMsg || job?.error) && (
        <div className="bg-red-50 border border-red-200 p-4 rounded-xl space-y-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="flex-1 text-sm text-red-800 font-medium">
              {job?.error || errorMsg}
            </div>
          </div>
          <div className="flex flex-wrap gap-3 pt-1">
            {!isServerless && (
              <button
                type="button"
                disabled={isRetrying}
                onClick={handleRetry}
                className="inline-flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-bold px-4 py-2 rounded-lg transition disabled:opacity-50"
              >
                <RotateCcw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
                {isRetrying
                  ? 'Retrying Failed Clips...'
                  : completedClips > 0
                  ? `Retry Failed Clips Only (${completedClips}/${totalClips} Kept)`
                  : 'Retry Job'}
              </button>
            )}
            <button
              type="button"
              onClick={onBackToUpload}
              className="inline-flex items-center gap-1.5 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold px-3.5 py-2 rounded-lg transition"
            >
              Start New Walkthrough
            </button>
          </div>
        </div>
      )}

      {/* Main Progress Card */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm space-y-4">
        <div className="flex items-center justify-between text-sm">
          <span className="font-semibold text-slate-700 flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-blue-600" />
            {job?.progress_label || `Clip ${Math.min(totalClips, completedClips + 1)} of ${totalClips}`}
          </span>
          <span className="font-mono font-bold text-slate-900 tabular-nums">{progressPercent}%</span>
        </div>

        <div className="w-full bg-slate-100 rounded-full h-3 overflow-hidden">
          <div
            className="bg-blue-600 h-3 rounded-full transition-all duration-500 ease-out"
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        <div className="flex items-center justify-between text-xs text-slate-500 pt-1 tabular-nums">
          <span>
            Engine:{' '}
            <strong className="text-slate-800">{getProviderLabel(job?.provider)}</strong>
            {job?.model ? ` (${job.model})` : ''}
          </span>
          <span>
            Completed: {completedClips} of {totalClips}
            {failedClipsCount > 0 ? ` (${failedClipsCount} failed)` : ''}
          </span>
        </div>
      </div>

      {/* Per-Clip Progress List */}
      <div className="space-y-3">
        <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">
          Tour Scenes & Live Status
        </h3>

        <div className="space-y-2.5">
          {job?.images?.map((img, idx) => {
            const clip = job.per_clip_progress.find((c) => c.image_id === img.id);

            return (
              <div
                key={img.id}
                className="bg-white border border-slate-200 rounded-lg p-3.5 flex items-center justify-between gap-4 shadow-sm"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="w-8 h-8 rounded-full bg-slate-100 flex-shrink-0 flex items-center justify-center font-bold text-xs text-slate-700 font-mono">
                    #{idx + 1}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-slate-900 flex items-center gap-2 flex-wrap">
                      <span>
                        Clip {idx + 1} of {totalClips}
                        {img.room_label ? ` • ${img.room_label}` : ''}
                      </span>
                      {clip?.remote_request_id && (
                        <span className="text-[11px] font-mono text-slate-400">
                          Task ID: {clip.remote_request_id.substring(0, 12)}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 truncate">
                      {img.preset || img.motion_hint || 'Real estate camera reveal'}
                      {img.custom_prompt ? ` • ${img.custom_prompt}` : ''}
                    </div>
                    {clip?.status === 'generating' && typeof clip.remote_progress === 'number' && (
                      <div className="mt-1.5 w-full max-w-xs bg-slate-100 rounded-full h-1.5 overflow-hidden">
                        <div
                          className="bg-blue-500 h-1.5 rounded-full transition-all duration-300"
                          style={{ width: `${Math.max(4, Math.min(100, clip.remote_progress))}%` }}
                        />
                      </div>
                    )}
                    {clip?.error && (
                      <div className="text-xs text-amber-700 mt-1">
                        {clip.error}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  {clip ? getClipStatusBadge(clip) : <span className="text-xs text-slate-400">Pending</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
