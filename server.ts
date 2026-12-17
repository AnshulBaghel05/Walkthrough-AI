import express from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from './api/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const PYTHON_PORT = Number(process.env.PYTHON_PORT || 8001);

let pythonProcess: ChildProcess | null = null;
let isShuttingDown = false;
let restartAttempts = 0;

function resolvePythonExecutable(): string {
  const venvUnix = path.resolve(__dirname, '.venv', 'bin', 'python');
  if (fs.existsSync(venvUnix)) {
    return venvUnix;
  }
  const venvWin = path.resolve(__dirname, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvWin)) {
    return venvWin;
  }
  return 'python3';
}

function hasPythonUvicorn(pythonBin: string): boolean {
  try {
    const res = spawnSync(pythonBin, ['-c', 'import uvicorn, fastapi'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function startPythonBackend(pythonBin: string) {
  if (isShuttingDown) return;
  console.log(`[Server] Launching FastAPI backend (${pythonBin}) on port ${PYTHON_PORT}...`);

  pythonProcess = spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(PYTHON_PORT)],
    {
      stdio: 'inherit',
      env: process.env,
    }
  );

  pythonProcess.on('spawn', () => {
    restartAttempts = 0;
  });

  pythonProcess.on('exit', (code, signal) => {
    pythonProcess = null;
    if (isShuttingDown) return;
    restartAttempts += 1;
    const delayMs = Math.min(15000, 2000 * Math.pow(2, Math.min(restartAttempts - 1, 3)));
    console.warn(
      `[Server] Python backend exited with code ${code} (${signal}). Restarting in ${delayMs / 1000}s...`
    );
    setTimeout(() => startPythonBackend(pythonBin), delayMs);
  });
}

async function waitForPythonHealth(timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PYTHON_PORT}/health`);
      if (res.ok) return;
    } catch {
      // Backend still starting up
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function startServer() {
  const pythonBin = resolvePythonExecutable();
  const usePythonBackend = hasPythonUvicorn(pythonBin);

  const app = express();

  if (usePythonBackend) {
    startPythonBackend(pythonBin);

    app.use(
      createProxyMiddleware({
        target: `http://127.0.0.1:${PYTHON_PORT}`,
        changeOrigin: true,
        pathFilter: (pathname) =>
          pathname.startsWith('/api/') ||
          pathname.startsWith('/jobs') ||
          pathname.startsWith('/providers') ||
          pathname.startsWith('/models') ||
          pathname.startsWith('/presets') ||
          pathname.startsWith('/health'),
        on: {
          error: (_err, _req, res) => {
            if ('writeHead' in res && !res.headersSent) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  detail: 'Video processing backend is starting up. Please retry in a moment.',
                })
              );
            }
          },
        },
      })
    );
  } else {
    console.log(
      '[Server] Python FastAPI/uvicorn not found in runtime; serving Node.js /api handler directly.'
    );
    app.use('/api', apiRouter);
    app.use((req, res, next) => {
      if (/^\/(health|providers|models|presets|jobs)(\/|$)/.test(req.path)) {
        return apiRouter(req, res, next);
      }
      return next();
    });
  }

  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  if (usePythonBackend) {
    await waitForPythonHealth();
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Walkthrough AI running on http://0.0.0.0:${PORT}`);
  });

  const cleanup = () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    if (pythonProcess) {
      pythonProcess.kill('SIGTERM');
    }
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

startServer().catch((err) => {
  console.error('[Server] Fatal error during startup:', err);
  process.exit(1);
});
