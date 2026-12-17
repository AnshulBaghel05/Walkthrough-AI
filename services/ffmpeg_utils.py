import asyncio
import shutil
import subprocess
from pathlib import Path
from typing import List, Optional, Union


class FFmpegError(RuntimeError):
    """Raised when an ffmpeg or ffprobe subprocess fails."""

    def __init__(self, message: str, cmd: List[str], returncode: int, stderr: str):
        super().__init__(f"{message}\nCommand: {' '.join(cmd)}\nExit Code: {returncode}\nStderr:\n{stderr}")
        self.cmd = cmd
        self.returncode = returncode
        self.stderr = stderr


async def run_ffmpeg_command(
    args: List[str],
    timeout_s: float = 120.0,
) -> str:
    """
    Executes ffmpeg as a subprocess safely using argument lists (no shell=True).
    Captures stdout and stderr, enforces timeout, and raises FFmpegError on failure.
    """
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg executable not found in system PATH")

    cmd = ["ffmpeg", "-y", *args]

    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=timeout_s)
    except asyncio.TimeoutError:
        process.kill()
        await process.communicate()
        raise FFmpegError(
            f"ffmpeg command timed out after {timeout_s} seconds",
            cmd=cmd,
            returncode=-1,
            stderr="Process killed due to timeout.",
        )

    stderr_text = stderr.decode("utf-8", errors="replace")
    stdout_text = stdout.decode("utf-8", errors="replace")

    if process.returncode != 0:
        raise FFmpegError(
            f"ffmpeg process failed with code {process.returncode}",
            cmd=cmd,
            returncode=process.returncode,
            stderr=stderr_text,
        )

    return stderr_text or stdout_text


async def probe_media_duration(file_path: Union[str, Path]) -> float:
    """Uses ffprobe to extract exact media duration in seconds."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(file_path),
    ]

    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=15.0)

    if process.returncode != 0:
        stderr_text = stderr.decode("utf-8", errors="replace")
        raise FFmpegError("ffprobe failed to probe media duration", cmd=cmd, returncode=process.returncode, stderr=stderr_text)

    try:
        return float(stdout.decode("utf-8").strip())
    except ValueError as e:
        raise RuntimeError(f"Unable to parse duration from ffprobe output: '{stdout.decode()}'") from e
