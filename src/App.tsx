import React, { useState, useEffect } from 'react';
import { Film, CheckCircle, AlertCircle, Sparkles } from 'lucide-react';
import { UploadScreen } from './components/UploadScreen';
import { JobProgressScreen } from './components/JobProgressScreen';
import { VideoResultScreen } from './components/VideoResultScreen';
import { fetchHealth, fetchJob, JobDetail, HealthResponse } from './api/client';

type ScreenState = 'upload' | 'job' | 'result';
const ACTIVE_JOB_STORAGE_KEY = 'walkthrough_active_job_id';

function readPersistedJobId(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('job');
    if (fromQuery) return fromQuery;
    return sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writePersistedJobId(jobId: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (jobId) {
      sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
      if (jobId.length <= 1500) {
        url.searchParams.set('job', jobId);
      } else {
        url.searchParams.delete('job');
      }
    } else {
      sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
      url.searchParams.delete('job');
    }
    window.history.replaceState({}, '', url.toString());
  } catch {
    // ignore storage/history errors
  }
}

export function App() {
  const [currentScreen, setCurrentScreen] = useState<ScreenState>('upload');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [completedJob, setCompletedJob] = useState<JobDetail | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [restoringJob, setRestoringJob] = useState<boolean>(false);

  useEffect(() => {
    fetchHealth()
      .then((data) => {
        setHealth(data);
        setHealthError(null);
      })
      .catch((err) => {
        console.warn('Health check error:', err);
        setHealthError(err instanceof Error ? err.message : 'Backend API unreachable.');
      });

    const savedJobId = readPersistedJobId();
    if (savedJobId) {
      setRestoringJob(true);
      fetchJob(savedJobId)
        .then((job) => {
          setActiveJobId(job.id);
          const hasPlayableVideo = Boolean(
            job.output_url ||
              job.videoUrl ||
              (job.clip_urls && job.clip_urls.length > 0) ||
              (job.result_urls && job.result_urls.length > 0)
          );
          if (job.status === 'completed' && hasPlayableVideo) {
            setCompletedJob(job);
            setCurrentScreen('result');
          } else {
            setCurrentScreen('job');
          }
        })
        .catch(() => {
          writePersistedJobId(null);
        })
        .finally(() => {
          setRestoringJob(false);
        });
    }
  }, []);

  const handleJobStarted = (jobId: string) => {
    writePersistedJobId(jobId);
    setActiveJobId(jobId);
    setCompletedJob(null);
    setCurrentScreen('job');
  };

  const handleJobCompleted = (job: JobDetail) => {
    writePersistedJobId(job.id);
    setCompletedJob(job);
    setCurrentScreen('result');
  };

  const handleNewWalkthrough = () => {
    writePersistedJobId(null);
    setActiveJobId(null);
    setCompletedJob(null);
    setCurrentScreen('upload');
  };

  const isServerless = Boolean(health?.capabilities?.serverless);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col font-sans">
      {/* Top Navigation Bar */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-50">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between">
          <div
            onClick={handleNewWalkthrough}
            className="flex items-center gap-3 cursor-pointer group"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-600 flex items-center justify-center text-white shadow-sm group-hover:bg-blue-700 transition">
              <Film className="w-5 h-5" />
            </div>
            <div>
              <span className="font-extrabold text-slate-900 text-lg tracking-tight">
                Walkthrough <span className="text-blue-600">AI</span>
              </span>
              <span className="hidden sm:inline-block ml-2 text-xs text-slate-400 font-medium">
                Real Estate Video Engine
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {health && (
              <>
                <div
                  className={`hidden sm:flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border ${
                    health.deapi_configured
                      ? 'bg-blue-50 text-blue-700 border-blue-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{health.deapi_configured ? 'DeAPI Connected' : 'DeAPI Key Unset'}</span>
                </div>
                {!isServerless ? (
                  <div
                    className={`hidden md:flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border ${
                      health.ffmpeg_available
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200'
                    }`}
                    title={`Default Engine: ${health.provider}`}
                  >
                    {health.ffmpeg_available ? (
                      <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
                    )}
                    <span>{health.ffmpeg_available ? 'FFmpeg Ready' : 'FFmpeg Missing'}</span>
                  </div>
                ) : (
                  <div
                    className="hidden md:flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border bg-slate-100 text-slate-700 border-slate-200"
                    title="Vercel Serverless API connected"
                  >
                    <CheckCircle className="w-3.5 h-3.5 text-blue-600" />
                    <span>Serverless API</span>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </header>

      {/* Backend Connectivity Alert */}
      {healthError && (
        <div className="bg-red-50 border-b border-red-200 px-4 py-2.5 text-xs text-red-800 text-center">
          <strong>Backend Connection Issue:</strong> {healthError}
        </div>
      )}

      {/* Main Screen Content */}
      <main className="flex-1">
        {restoringJob ? (
          <div className="max-w-3xl mx-auto py-20 px-4 text-center text-sm text-slate-500">
            Restoring active walkthrough session...
          </div>
        ) : (
          <>
            {currentScreen === 'upload' && (
              <UploadScreen health={health} onJobStarted={handleJobStarted} />
            )}
            {currentScreen === 'job' && activeJobId && (
              <JobProgressScreen
                jobId={activeJobId}
                health={health}
                onCompleted={handleJobCompleted}
                onBackToUpload={handleNewWalkthrough}
              />
            )}
            {currentScreen === 'result' && completedJob && (
              <VideoResultScreen
                job={completedJob}
                health={health}
                onNewWalkthrough={handleNewWalkthrough}
              />
            )}
          </>
        )}
      </main>

      {/* Footer */}
      <footer className="bg-white border-t border-slate-200 py-6 text-center text-xs text-slate-500">
        <div className="max-w-6xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>Walkthrough AI • Real Estate Property Video Generator</span>
          <span>Notice: AI-generated; not an exact representation of the property.</span>
        </div>
      </footer>
    </div>
  );
}

export default App;
