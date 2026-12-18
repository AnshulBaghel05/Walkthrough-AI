import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  RotateCcw,
  AlertCircle,
  CheckCircle2,
  Play,
  Loader2,
  RefreshCw,
  ExternalLink,
} from 'lucide-react';
import {
  HealthResponse,
  JobDetail,
  fetchJob,
  getVideoDownloadUrl,
  getVideoUrl,
  resolveClipUrl,
} from '../api/client';

interface VideoResultScreenProps {
  job: JobDetail;
  health?: HealthResponse | null;
  onNewWalkthrough: () => void;
}

export const VideoResultScreen: React.FC<VideoResultScreenProps> = ({
  job,
  health,
  onNewWalkthrough,
}) => {
  const [liveJob, setLiveJob] = useState<JobDetail>(job);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [sourceAttemptIndex, setSourceAttemptIndex] = useState<number>(0);
  const [isLoadingVideo, setIsLoadingVideo] = useState<boolean>(true);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [isRefreshingUrls, setIsRefreshingUrls] = useState<boolean>(false);
  const [refreshedOnce, setRefreshedOnce] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  useEffect(() => {
    setLiveJob(job);
    setActiveIndex(0);
    setSourceAttemptIndex(0);
    setPlaybackError(null);
    setRefreshedOnce(false);
  }, [job]);

  const isServerless = Boolean(health?.capabilities?.serverless);
  const providerLabel = liveJob.provider === 'kie' ? 'Kie.ai' : 'deAPI';
  const isStitched = Boolean(
    !isServerless &&
      (health?.capabilities?.multi_clip_stitching ||
        (liveJob.actual_duration_s != null && liveJob.actual_duration_s > 0) ||
        !(liveJob.clip_urls && liveJob.clip_urls.length > 1))
  );

  // Build ordered playback candidate URLs for every scene clip.
  // - Serverless (Vercel): prefer direct DeAPI result_url first (avoids 4.5 MB Lambda cap & supports native 206 ranges),
  //   with /api/jobs/:id/video?clip=N as automatic proxy fallback.
  // - Local / FFmpeg stitched server: prefer local inline MP4 endpoint first, with direct result_url fallback if present.
  const sceneSources = useMemo<string[][]>(() => {
    const proxyClips = (liveJob.clip_urls || []).map(resolveClipUrl);
    const directClips = (liveJob.result_urls && liveJob.result_urls.length > 0
      ? liveJob.result_urls
      : (liveJob.per_clip_progress || [])
          .map((c) => c.remote_result_url)
          .filter((u): u is string => Boolean(u))
    ).map(resolveClipUrl);

    if (!isServerless && liveJob.output_url && proxyClips.length <= 1) {
      const candidates = [resolveClipUrl(liveJob.output_url)];
      if (liveJob.videoUrl) {
        const resolvedVideoUrl = resolveClipUrl(liveJob.videoUrl);
        if (!candidates.includes(resolvedVideoUrl)) candidates.push(resolvedVideoUrl);
      }
      if (directClips[0] && !candidates.includes(directClips[0])) {
        candidates.push(directClips[0]);
      }
      return [candidates];
    }

    const totalCount = Math.max(proxyClips.length, directClips.length, 1);
    const scenes: string[][] = [];

    for (let i = 0; i < totalCount; i++) {
      const candidates: string[] = [];
      const proxy = proxyClips[i] || (liveJob.output_url && i === 0 ? resolveClipUrl(liveJob.output_url) : getVideoUrl(liveJob.id, i));
      const direct = directClips[i] || (i === 0 && liveJob.videoUrl ? resolveClipUrl(liveJob.videoUrl) : undefined);

      if (isServerless) {
        if (direct) candidates.push(direct);
        if (proxy && !candidates.includes(proxy)) candidates.push(proxy);
      } else {
        if (proxy) candidates.push(proxy);
        if (direct && !candidates.includes(direct)) candidates.push(direct);
      }
      scenes.push(candidates);
    }

    return scenes;
  }, [liveJob, isServerless]);

  const totalClips = sceneSources.length;
  const isPlaylist = totalClips > 1;
  const activeCandidates = sceneSources[activeIndex] || sceneSources[0] || [getVideoUrl(liveJob.id)];
  const currentSrc = activeCandidates[Math.min(sourceAttemptIndex, activeCandidates.length - 1)] || activeCandidates[0];
  const s = (liveJob.settings || {}) as Record<string, unknown>;

  useEffect(() => {
    setSourceAttemptIndex(0);
    setPlaybackError(null);
    setIsLoadingVideo(true);
  }, [activeIndex]);

  useEffect(() => {
    setIsLoadingVideo(true);
  }, [currentSrc]);

  const refreshVideoUrls = async (silent = false) => {
    if (isRefreshingUrls) return false;
    setIsRefreshingUrls(true);
    if (!silent) {
      setPlaybackError(null);
    }
    try {
      const updated = await fetchJob(liveJob.id);
      setLiveJob(updated);
      setSourceAttemptIndex(0);
      setPlaybackError(null);
      setIsLoadingVideo(true);
      return true;
    } catch (err: unknown) {
      if (!silent) {
        setPlaybackError(
          err instanceof Error
            ? `Unable to refresh video link: ${err.message}`
            : 'Unable to refresh video link.'
        );
      }
      return false;
    } finally {
      setIsRefreshingUrls(false);
    }
  };

  const handleVideoError = async () => {
    // Try next fallback URL for the current scene automatically
    if (sourceAttemptIndex + 1 < activeCandidates.length) {
      setSourceAttemptIndex((prev) => prev + 1);
      setIsLoadingVideo(true);
      return;
    }

    // If both direct + proxy URLs failed once, refresh job status to obtain a fresh signed result_url
    if (!refreshedOnce) {
      setRefreshedOnce(true);
      const ok = await refreshVideoUrls(true);
      if (ok) return;
    }

    setIsLoadingVideo(false);
    setPlaybackError(
      'Unable to play the generated MP4 directly in this browser. Try refreshing the link, opening the direct MP4, or downloading the file.'
    );
  };

  const handleEnded = () => {
    if (isPlaylist) {
      setActiveIndex((prev) => (prev + 1) % totalClips);
    }
  };

  const triggerAnchorDownload = (href: string, filename: string, newTab = false) => {
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = filename;
    if (newTab) {
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  const handleDownload = async () => {
    if (isDownloading) return;
    const filename = isPlaylist
      ? `walkthrough_scene_${activeIndex + 1}.mp4`
      : `walkthrough_${liveJob.id.substring(0, 8)}.mp4`;

    setIsDownloading(true);
    setDownloadNotice(null);

    try {
      // Fetch as Blob when CORS / size permits so browsers always honor the .mp4 download filename
      const downloadCandidate = isServerless
        ? currentSrc
        : getVideoDownloadUrl(liveJob.id, isPlaylist ? activeIndex : undefined);

      const resp = await fetch(downloadCandidate);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      triggerAnchorDownload(objUrl, filename);
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 15000);
    } catch {
      // Fallback to server download endpoint (redirects on Vercel >3.8MB or sets Content-Disposition: attachment)
      const fallbackUrl = getVideoDownloadUrl(
        liveJob.id,
        !isServerless && !isPlaylist ? undefined : activeIndex
      );
      triggerAnchorDownload(fallbackUrl, filename, true);
      setDownloadNotice('Started browser download via direct MP4 stream.');
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6 py-8 px-4">
      {/* Header */}
      <div className="text-center space-y-2">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
          <CheckCircle2 className="w-3.5 h-3.5" />
          <span>Walkthrough Ready</span>
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900">
          Your Property Video Walkthrough
        </h1>
        <p className="text-sm text-slate-600 max-w-xl mx-auto">
          {isPlaylist
            ? `Playing all ${totalClips} ${providerLabel} scene clips sequentially. Select any scene below or download individual MP4 clips.`
            : `Single stitched walkthrough MP4${
                liveJob.actual_duration_s ? ` (${liveJob.actual_duration_s.toFixed(1)}s)` : ''
              } with 0.5s crossfade transitions.`}
        </p>
      </div>

      {/* HTML5 Video Player */}
      <div className="bg-slate-950 rounded-2xl overflow-hidden shadow-2xl border border-slate-800">
        <div className="aspect-video w-full relative bg-black flex items-center justify-center">
          <video
            key={currentSrc}
            src={currentSrc}
            controls
            autoPlay
            muted
            loop={!isPlaylist}
            preload="metadata"
            onLoadStart={() => setIsLoadingVideo(true)}
            onLoadedData={() => {
              setIsLoadingVideo(false);
              setPlaybackError(null);
            }}
            onCanPlay={() => {
              setIsLoadingVideo(false);
              setPlaybackError(null);
            }}
            onError={() => {
              void handleVideoError();
            }}
            onEnded={handleEnded}
            playsInline
            className="w-full h-full object-contain"
          >
            Your browser does not support the video tag.
          </video>

          {isLoadingVideo && !playbackError && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/45 text-white gap-2">
              <Loader2 className="w-8 h-8 animate-spin text-blue-400" />
              <span className="text-xs font-medium text-slate-200">
                Loading DeAPI video stream...
              </span>
            </div>
          )}

          {playbackError && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 text-center p-6 gap-4">
              <AlertCircle className="w-9 h-9 text-amber-400" />
              <p className="text-sm text-slate-200 max-w-md">{playbackError}</p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={isRefreshingUrls}
                  onClick={() => {
                    void refreshVideoUrls(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingUrls ? 'animate-spin' : ''}`} />
                  {isRefreshingUrls ? 'Refreshing...' : 'Refresh Video Link'}
                </button>
                <a
                  href={currentSrc}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-semibold border border-slate-700 transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open Direct Video
                </a>
              </div>
            </div>
          )}
        </div>

        {isPlaylist && (
          <div className="bg-slate-900 border-t border-slate-800 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-300">
              Playing Scene {activeIndex + 1} of {totalClips}
            </span>
            <div className="flex flex-wrap gap-1.5">
              {sceneSources.map((_candidates, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold transition ${
                    idx === activeIndex
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  <Play className="w-3 h-3" />
                  Scene {idx + 1}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {downloadNotice && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-2.5 text-xs text-blue-800 font-medium">
          {downloadNotice}
        </div>
      )}

      {/* Mandated Legal Disclaimer */}
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center gap-3 shadow-sm">
        <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0" />
        <div className="text-xs sm:text-sm text-amber-900 font-medium">
          <strong>Notice:</strong> AI-generated; not an exact representation of the property.
        </div>
      </div>

      {/* Generation Metadata & Export Controls */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="text-xs text-slate-600 space-y-1 tabular-nums">
          <div>
            Engine:{' '}
            <strong className="font-mono text-slate-900">
              {providerLabel}
            </strong>
            {liveJob.model ? ` • Model: ${liveJob.model}` : ''}
          </div>
          <div>
            Output:{' '}
            <strong>
              {isStitched
                ? `${s.width && s.height ? `${String(s.width)}×${String(s.height)}` : '1280×720'} Walkthrough MP4${
                    liveJob.actual_duration_s ? ` (${liveJob.actual_duration_s.toFixed(1)}s)` : ''
                  }`
                : `${totalClips} ${providerLabel} Scene MP4 Clip(s)`}
            </strong>{' '}
            • {liveJob.images?.length || totalClips} Scene(s)
          </div>
          {(Boolean(s.aspect_ratio) || Boolean(s.preset) || Boolean(s.duration_s)) && (
            <div className="text-slate-500">
              {s.aspect_ratio ? `Aspect: ${String(s.aspect_ratio)} ` : ''}
              {s.duration_s ? `• ${String(s.duration_s)}s/clip ` : ''}
              {s.preset ? `• Motion: ${String(s.preset)}` : ''}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
          <button
            type="button"
            onClick={onNewWalkthrough}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg border border-slate-300 text-slate-700 bg-white hover:bg-slate-50 font-semibold text-sm transition"
          >
            <RotateCcw className="w-4 h-4" />
            <span>New Walkthrough</span>
          </button>

          <button
            type="button"
            disabled={isDownloading}
            onClick={() => {
              void handleDownload();
            }}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow transition disabled:opacity-60"
          >
            {isDownloading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>
              {isDownloading
                ? 'Downloading...'
                : isPlaylist
                ? `Download Scene ${activeIndex + 1} MP4`
                : 'Download MP4'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
