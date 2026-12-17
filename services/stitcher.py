import asyncio
from pathlib import Path
from typing import List, Optional, Union

from services.ffmpeg_utils import (
    FFmpegError,
    probe_media_duration,
    run_ffmpeg_command,
)


class StitcherService:
    """
    Concatenates video clips into a single seamless walkthrough video with
    smooth 0.5s xfade crossfade transitions, normalization, and faststart MP4 flags.
    """

    async def normalize_clip(
        self,
        input_path: Union[str, Path],
        output_path: Union[str, Path],
    ) -> Path:
        """
        Normalizes any input clip to standard 1920x1080, 30fps, H.264, yuv420p.
        """
        src = Path(input_path).resolve()
        dst = Path(output_path).resolve()
        dst.parent.mkdir(parents=True, exist_ok=True)

        args = [
            "-i",
            str(src),
            "-vf",
            "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,fps=30",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-r",
            "30",
            str(dst),
        ]
        await run_ffmpeg_command(args, timeout_s=120.0)
        return dst

    async def stitch_clips(
        self,
        clip_paths: List[Union[str, Path]],
        out_path: Union[str, Path],
        transition_duration_s: float = 0.5,
        width: int = 1920,
        height: int = 1080,
        fps: int = 30,
    ) -> Path:
        """
        Concatenates multiple video clips using crossfades.
        Total output duration ~= sum(durations) - (N - 1) * transition_duration_s.
        """
        if not clip_paths:
            raise ValueError("Cannot stitch an empty list of clips.")

        out_w = max(256, int(width) - (int(width) % 2))
        out_h = max(256, int(height) - (int(height) % 2))
        out_fps = max(12, min(60, int(fps)))

        resolved_clips = [Path(p).resolve() for p in clip_paths]
        for c in resolved_clips:
            if not c.exists():
                raise FileNotFoundError(f"Clip file not found: {c}")

        dest_mp4 = Path(out_path).resolve()
        dest_mp4.parent.mkdir(parents=True, exist_ok=True)

        # Single clip case: normalize to target resolution/fps yuv420p and add faststart flag
        if len(resolved_clips) == 1:
            args = [
                "-i",
                str(resolved_clips[0]),
                "-vf",
                f"setpts=PTS-STARTPTS,scale={out_w}:{out_h}:force_original_aspect_ratio=decrease,pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2,fps={out_fps},setsar=1,format=yuv420p",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-r",
                str(out_fps),
                "-movflags",
                "+faststart",
                str(dest_mp4),
            ]
            await run_ffmpeg_command(args, timeout_s=120.0)
            return dest_mp4

        # Multi-clip case: extract durations and compute accurate xfade offsets
        durations: List[float] = []
        for clip in resolved_clips:
            dur = await probe_media_duration(clip)
            durations.append(dur)

        # Ensure transition never exceeds half the shortest clip duration
        min_clip_dur = min(durations) if durations else transition_duration_s
        effective_transition = min(transition_duration_s, max(0.05, min_clip_dur * 0.45))

        # Build ffmpeg input arguments and normalize streams with clean PTS
        ffmpeg_inputs: List[str] = []
        filter_parts: List[str] = []

        for idx, clip in enumerate(resolved_clips):
            ffmpeg_inputs.extend(["-i", str(clip)])
            filter_parts.append(
                f"[{idx}:v]setpts=PTS-STARTPTS,scale={out_w}:{out_h}:force_original_aspect_ratio=decrease,pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2,fps={out_fps},setsar=1,format=yuv420p[s{idx}]"
            )

        current_offset = 0.0

        for i in range(1, len(resolved_clips)):
            # Offset formula: offset_i = offset_{i-1} + duration_{i-1} - effective_transition
            if i == 1:
                current_offset = durations[0] - effective_transition
                prev_stream = "[s0]"
            else:
                current_offset += durations[i - 1] - effective_transition
                prev_stream = f"[v{i-1}]"

            next_stream = f"[s{i}]"
            out_stream = "[vout]" if i == len(resolved_clips) - 1 else f"[v{i}]"

            # Clamp offset to non-negative
            safe_offset = max(0.0, current_offset)
            filter_parts.append(
                f"{prev_stream}{next_stream}xfade=transition=fade:duration={effective_transition:.3f}:offset={safe_offset:.3f}{out_stream}"
            )

        filter_complex_str = ";".join(filter_parts)

        args = [
            *ffmpeg_inputs,
            "-filter_complex",
            filter_complex_str,
            "-map",
            "[vout]",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-r",
            str(out_fps),
            "-movflags",
            "+faststart",
            str(dest_mp4),
        ]

        await run_ffmpeg_command(args, timeout_s=300.0)

        if not dest_mp4.exists():
            raise RuntimeError(f"Stitched video output {dest_mp4} was not generated.")

        return dest_mp4


default_stitcher = StitcherService()
