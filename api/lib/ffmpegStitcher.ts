import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

let cachedFfmpegAvailable: boolean | null = null;

export function isFfmpegAvailable(): boolean {
  if (process.env.VERCEL === '1') {
    return false;
  }
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  try {
    const ff = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 });
    const fp = spawnSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 3000 });
    cachedFfmpegAvailable = ff.status === 0 && fp.status === 0;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export function resetFfmpegCache(): void {
  cachedFfmpegAvailable = null;
}

function runProcess(cmd: string, args: string[], timeoutMs = 180000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${cmd} failed (exit ${code}): ${stderr.slice(-500)}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export async function probeMediaDuration(filePath: string): Promise<number> {
  const { stdout } = await runProcess(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    15000
  );
  const parsed = Number(stdout.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid duration from ffprobe for ${path.basename(filePath)}: '${stdout.trim()}'`);
  }
  return parsed;
}

export function resolveOutputResolutionForAspect(aspectRatio?: string): { width: number; height: number } {
  switch ((aspectRatio || '16:9').trim()) {
    case '9:16':
      return { width: 720, height: 1280 };
    case '1:1':
      return { width: 1024, height: 1024 };
    case '4:3':
      return { width: 960, height: 720 };
    case '16:9':
    default:
      return { width: 1280, height: 720 };
  }
}

export async function stitchClipsWithCrossfade(opts: {
  clipPaths: string[];
  outPath: string;
  transitionDurationS?: number;
  width?: number;
  height?: number;
  fps?: number;
}): Promise<{ outPath: string; totalDurationS: number }> {
  if (!isFfmpegAvailable()) {
    throw new Error('FFmpeg binary is not available on this host.');
  }
  if (!opts.clipPaths.length) {
    throw new Error('Cannot stitch an empty list of clips.');
  }

  const outW = Math.max(256, Math.round(opts.width ?? 1280));
  const outH = Math.max(256, Math.round(opts.height ?? 720));
  const evenW = outW - (outW % 2);
  const evenH = outH - (outH % 2);
  const outFps = Math.max(12, Math.min(60, Math.round(opts.fps ?? 24)));
  const transitionS = opts.transitionDurationS ?? 0.5;

  const dest = path.resolve(opts.outPath);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tempDest = `${dest}.tmp.mp4`;

  if (opts.clipPaths.length === 1) {
    const args = [
      '-y',
      '-i',
      opts.clipPaths[0],
      '-vf',
      `setpts=PTS-STARTPTS,scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,fps=${outFps},setsar=1,format=yuv420p`,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-r',
      String(outFps),
      '-movflags',
      '+faststart',
      tempDest,
    ];
    await runProcess('ffmpeg', args, 180000);
    await fs.rename(tempDest, dest);
    const totalDurationS = await probeMediaDuration(dest);
    return { outPath: dest, totalDurationS };
  }

  const durations: number[] = [];
  for (const clipPath of opts.clipPaths) {
    durations.push(await probeMediaDuration(clipPath));
  }

  const minClipDur = Math.min(...durations);
  const effectiveTransition = Math.min(transitionS, Math.max(0.05, minClipDur * 0.45));

  const ffmpegInputs: string[] = [];
  const filterParts: string[] = [];

  opts.clipPaths.forEach((clipPath, idx) => {
    ffmpegInputs.push('-i', clipPath);
    filterParts.push(
      `[${idx}:v]setpts=PTS-STARTPTS,scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,fps=${outFps},setsar=1,format=yuv420p[s${idx}]`
    );
  });

  let currentOffset = 0;
  for (let i = 1; i < opts.clipPaths.length; i += 1) {
    if (i === 1) {
      currentOffset = durations[0] - effectiveTransition;
    } else {
      currentOffset += durations[i - 1] - effectiveTransition;
    }
    const prevStream = i === 1 ? '[s0]' : `[v${i - 1}]`;
    const nextStream = `[s${i}]`;
    const outStream = i === opts.clipPaths.length - 1 ? '[vout]' : `[v${i}]`;
    const safeOffset = Math.max(0, currentOffset);
    filterParts.push(
      `${prevStream}${nextStream}xfade=transition=fade:duration=${effectiveTransition.toFixed(3)}:offset=${safeOffset.toFixed(3)}${outStream}`
    );
  }

  const args = [
    '-y',
    ...ffmpegInputs,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(outFps),
    '-movflags',
    '+faststart',
    tempDest,
  ];

  await runProcess('ffmpeg', args, 300000);
  await fs.rename(tempDest, dest);
  const totalDurationS = await probeMediaDuration(dest);
  return { outPath: dest, totalDurationS };
}
