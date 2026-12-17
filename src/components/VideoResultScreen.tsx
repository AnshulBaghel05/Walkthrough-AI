import React, { useState } from 'react';
import { Download, RotateCcw, AlertCircle, CheckCircle2, Play } from 'lucide-react';
import { HealthResponse, JobDetail, getVideoUrl, resolveClipUrl } from '../api/client';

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
  const clipUrls = React.useMemo(() => {
    if (job.clip_urls && job.clip_urls.length > 0) {
      return job.clip_urls.map(resolveClipUrl);
    }
    if (job.output_url) {
      return [resolveClipUrl(job.output_url)];
    }
    return [getVideoUrl(job.id)];
  }, [job.id, job.output_url, job.clip_urls]);

  const [activeIndex, setActiveIndex] = useState<number>(0);
  const activeVideoUrl = clipUrls[activeIndex] || clipUrls[0];
  const isPlaylist = clipUrls.length > 1;
  const s = (job.settings || {}) as Record<string, unknown>;
  const isStitched = Boolean(health?.capabilities?.multi_clip_stitching ?? !isPlaylist);

  const handleEnded = () => {
    if (isPlaylist) {
      setActiveIndex((prev) => (prev + 1) % clipUrls.length);
    }
  };

  const handleDownload = (url: string, filename: string) => {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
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
            ? `Playing all ${clipUrls.length} DeAPI AI scene clips sequentially. Select any scene below or download individual MP4 clips.`
            : 'High-definition 1080p walkthrough video ready for listing portals, MLS, virtual tours, and social media.'}
        </p>
      </div>

      {/* HTML5 Video Player */}
      <div className="bg-slate-950 rounded-2xl overflow-hidden shadow-2xl border border-slate-800">
        <div className="aspect-video w-full relative bg-black flex items-center justify-center">
          <video
            key={activeVideoUrl}
            src={activeVideoUrl}
            controls
            autoPlay
            loop={!isPlaylist}
            onEnded={handleEnded}
            playsInline
            className="w-full h-full object-contain"
          >
            Your browser does not support the video tag.
          </video>
        </div>

        {isPlaylist && (
          <div className="bg-slate-900 border-t border-slate-800 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-300">
              Playing Scene {activeIndex + 1} of {clipUrls.length}
            </span>
            <div className="flex flex-wrap gap-1.5">
              {clipUrls.map((_url, idx) => (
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

      {/* Mandated Legal Disclaimer */}
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center gap-3 shadow-sm">
        <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0" />
        <div className="text-xs sm:text-sm text-amber-900 font-medium">
          <strong>Notice:</strong> AI-generated; not an exact representation of the property.
        </div>
      </div>

      {/* Generation Metadata & Export Controls */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="text-xs text-slate-600 space-y-1">
          <div>
            Engine:{' '}
            <strong className="uppercase font-mono text-slate-900">
              {job.provider === 'deapi' ? 'DeAPI AI' : 'Ken Burns (FFmpeg)'}
            </strong>
            {job.model ? ` • Model: ${job.model}` : ''}
          </div>
          <div>
            Output:{' '}
            <strong>
              {isStitched
                ? '1920×1080 MP4 (H.264 @ 30 FPS)'
                : `${clipUrls.length} DeAPI Scene MP4 Clip(s)`}
            </strong>{' '}
            • {job.images?.length || clipUrls.length} Scene(s)
          </div>
          {(Boolean(s.aspect_ratio) || Boolean(s.preset) || Boolean(s.frames)) && (
            <div className="text-slate-500">
              {s.aspect_ratio ? `Aspect: ${String(s.aspect_ratio)} ` : ''}
              {s.width && s.height ? `(${String(s.width)}×${String(s.height)}) ` : ''}
              {s.frames ? `• ${String(s.frames)} frames ` : ''}
              {s.fps ? `@ ${String(s.fps)}fps ` : ''}
              {s.preset ? `• Preset: ${String(s.preset)}` : ''}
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
            onClick={() =>
              handleDownload(
                activeVideoUrl,
                isPlaylist
                  ? `walkthrough_scene_${activeIndex + 1}.mp4`
                  : `walkthrough_${job.id.substring(0, 8)}.mp4`
              )
            }
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow transition"
          >
            <Download className="w-4 h-4" />
            <span>{isPlaylist ? `Download Scene ${activeIndex + 1} MP4` : 'Download MP4'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
