import asyncio
from pathlib import Path
from typing import Any, Optional, Union

from providers.base import VideoProvider
from services.ffmpeg_utils import FFmpegError, run_ffmpeg_command


class FFmpegKenBurnsProvider(VideoProvider):
    """
    Offline video provider that converts still real-estate images into smooth
    1080p 30fps Ken Burns video clips using ffmpeg's zoompan filter.
    Includes automatic blurred background fill for portrait / non-16:9 images,
    and alternates pan/zoom motion per clip index.
    """

    name: str = "ffmpeg"

    def _get_motion_expressions(self, mode: int) -> tuple[str, str, str]:
        """
        Return (zoom_expr, x_expr, y_expr) for zoompan based on alternating motion index.
        """
        pattern = mode % 4

        if pattern == 0:
            # 1. Slow Zoom-In Center
            zoom_expr = "min(zoom+0.0015,1.25)"
            x_expr = "iw/2-(iw/zoom/2)"
            y_expr = "ih/2-(ih/zoom/2)"
        elif pattern == 1:
            # 2. Gentle Pan Left-to-Right with slight zoom
            zoom_expr = "1.15"
            x_expr = "if(lte(on,1),0,min(x+1.5,iw-iw/zoom))"
            y_expr = "ih/2-(ih/zoom/2)"
        elif pattern == 2:
            # 3. Slow Zoom-Out Center
            zoom_expr = "if(lte(on,1),1.25,max(1.001,zoom-0.0015))"
            x_expr = "iw/2-(iw/zoom/2)"
            y_expr = "ih/2-(ih/zoom/2)"
        else:
            # 4. Gentle Pan Right-to-Left with slight zoom
            zoom_expr = "1.15"
            x_expr = "if(lte(on,1),iw-iw/zoom,max(0,x-1.5))"
            y_expr = "ih/2-(ih/zoom/2)"

        return zoom_expr, x_expr, y_expr

    async def generate_clip(
        self,
        image_path: Union[str, Path],
        prompt: Optional[str] = None,
        duration_s: float = 3.0,
        out_path: Union[str, Path] = "clip.mp4",
        index: int = 0,
        **kwargs: Any,
    ) -> Path:
        """
        Generate a 1920x1080 30fps H.264 Ken Burns MP4 clip from a still image.
        """
        src_image = Path(image_path).resolve()
        if not src_image.exists():
            raise FileNotFoundError(f"Input image not found: {src_image}")

        dest_clip = Path(out_path).resolve()
        dest_clip.parent.mkdir(parents=True, exist_ok=True)

        total_frames = max(1, int(round(duration_s * 30)))
        zoom_expr, x_expr, y_expr = self._get_motion_expressions(index)

        # Build filtergraph:
        # 1. Background scaled to fill 1920x1080 and blurred
        # 2. Foreground scaled to fit within 1920x1080 preserving aspect ratio
        # 3. Overlay centered
        # 4. zoompan with alternating pan/zoom expressions
        filter_complex = (
            "[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=25:5[bg];"
            "[0:v]scale=1920:1080:force_original_aspect_ratio=decrease[fg];"
            "[bg][fg]overlay=(W-w)/2:(H-h)/2[base];"
            f"[base]zoompan=z='{zoom_expr}':x='{x_expr}':y='{y_expr}':d={total_frames}:s=1920x1080:fps=30[v]"
        )

        args = [
            "-loop",
            "1",
            "-i",
            str(src_image),
            "-filter_complex",
            filter_complex,
            "-map",
            "[v]",
            "-t",
            f"{duration_s:.3f}",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-r",
            "30",
            str(dest_clip),
        ]

        # Execute ffmpeg subprocess with timeout and captured stderr
        await run_ffmpeg_command(args, timeout_s=120.0)

        if not dest_clip.exists():
            raise RuntimeError(f"Expected output clip {dest_clip} was not created.")

        return dest_clip


default_kenburns_provider = FFmpegKenBurnsProvider()
