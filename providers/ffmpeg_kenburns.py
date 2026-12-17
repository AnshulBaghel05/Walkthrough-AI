from pathlib import Path
from typing import Any, Dict, Optional, Tuple, Union

from providers.base import VideoProvider
from services.ffmpeg_utils import run_ffmpeg_command
from services.prompts import _LEGACY_PRESET_ALIASES

_PRESET_MOTION_PROFILES: Dict[str, Dict[str, Any]] = {
    "luxury_room_reveal": {"zoom_dir": "in", "intensity": 1.16, "pan_dir": "right", "speed": "slow"},
    "elegant_interior_showcase": {"zoom_dir": "out", "intensity": 1.18, "pan_dir": "none", "speed": "slow"},
    "architectural_focus": {"zoom_dir": "in", "intensity": 1.15, "pan_dir": "up", "speed": "slow"},
    "living_room_cinematic": {"zoom_dir": "in", "intensity": 1.16, "pan_dir": "diagonal_bl_tr", "speed": "slow"},
    "kitchen_showcase": {"zoom_dir": "in", "intensity": 1.14, "pan_dir": "right", "speed": "medium"},
    "bedroom_showcase": {"zoom_dir": "in", "intensity": 1.13, "pan_dir": "none", "speed": "slow"},
    "exterior_property_reveal": {"zoom_dir": "out", "intensity": 1.20, "pan_dir": "down", "speed": "slow"},
    "garden_landscape": {"zoom_dir": "out", "intensity": 1.14, "pan_dir": "left", "speed": "slow"},
    "static_cinematic": {"zoom_dir": "in", "intensity": 1.06, "pan_dir": "none", "speed": "slow"},
    "custom_movement": {"zoom_dir": "in", "intensity": 1.15, "pan_dir": "right", "speed": "medium"},
}


class FFmpegKenBurnsProvider(VideoProvider):
    """
    Offline video provider that converts still real-estate images into smooth
    Ken Burns MP4 clips using ffmpeg's zoompan filter.
    Supports all 10 real estate motion presets, custom zoom/pan controls,
    custom resolutions/aspect ratios/FPS, and blurred edge-fill for non-matching ratios.
    """

    name: str = "ffmpeg"

    @staticmethod
    def resolve_motion_config(index: int, kwargs: Dict[str, Any]) -> Dict[str, Any]:
        preset_raw = kwargs.get("preset")
        preset_id = _LEGACY_PRESET_ALIASES.get(preset_raw, preset_raw) if preset_raw else None
        base = _PRESET_MOTION_PROFILES.get(preset_id or "")
        if not base:
            keys = list(_PRESET_MOTION_PROFILES.keys())
            base = _PRESET_MOTION_PROFILES[keys[index % len(keys)]]

        zoom_dir = str(kwargs.get("zoom_direction") or base["zoom_dir"]).lower()
        if zoom_dir not in {"in", "out", "none"}:
            zoom_dir = base["zoom_dir"]

        try:
            intensity = float(kwargs.get("zoom_intensity") or base["intensity"])
        except (TypeError, ValueError):
            intensity = float(base["intensity"])
        intensity = max(1.0, min(1.40, intensity))

        pan_dir = str(kwargs.get("pan_direction") or base["pan_dir"]).lower()
        speed = str(kwargs.get("speed") or base["speed"]).lower()
        return {
            "zoom_dir": zoom_dir,
            "intensity": intensity,
            "pan_dir": pan_dir,
            "speed": speed,
        }

    @staticmethod
    def _get_motion_expressions(
        total_frames: int,
        zoom_dir: str,
        intensity: float,
        pan_dir: str,
        speed: str,
    ) -> Tuple[str, str, str]:
        """Build smooth, clamped zoompan (z, x, y) expressions across total_frames."""
        frames = max(2, total_frames)
        speed_mult = {"slow": 0.85, "medium": 1.0, "brisk": 1.2}.get(speed, 1.0)
        eff_max = min(1.40, max(1.08 if pan_dir != "none" else 1.04, 1.0 + (intensity - 1.0) * speed_mult))
        eff_min = 1.06 if pan_dir != "none" else 1.001

        # Smooth progress t = on / frames in [0, 1]
        t_expr = f"min(1\\,on/{frames})"
        if zoom_dir == "in":
            zoom_expr = f"{eff_min:.4f}+{eff_max - eff_min:.4f}*{t_expr}"
        elif zoom_dir == "out":
            zoom_expr = f"{eff_max:.4f}-{eff_max - eff_min:.4f}*{t_expr}"
        else:
            zoom_expr = f"{eff_min:.4f}"

        center_x = "iw/2-(iw/zoom/2)"
        center_y = "ih/2-(ih/zoom/2)"
        slack_x = "(iw-iw/zoom)"
        slack_y = "(ih-ih/zoom)"

        if pan_dir == "left":
            x_expr = f"{slack_x}*(1-{t_expr})"
            y_expr = center_y
        elif pan_dir == "right":
            x_expr = f"{slack_x}*{t_expr}"
            y_expr = center_y
        elif pan_dir == "up":
            x_expr = center_x
            y_expr = f"{slack_y}*(1-{t_expr})"
        elif pan_dir == "down":
            x_expr = center_x
            y_expr = f"{slack_y}*{t_expr}"
        elif pan_dir == "diagonal_bl_tr":
            x_expr = f"{slack_x}*{t_expr}"
            y_expr = f"{slack_y}*(1-{t_expr})"
        elif pan_dir == "diagonal_tl_br":
            x_expr = f"{slack_x}*{t_expr}"
            y_expr = f"{slack_y}*{t_expr}"
        else:
            x_expr = center_x
            y_expr = center_y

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
        Generate an H.264 Ken Burns MP4 clip from a still image preserving aspect ratio.
        """
        src_image = Path(image_path).resolve()
        if not src_image.exists():
            raise FileNotFoundError(f"Input image not found: {src_image}")

        dest_clip = Path(out_path).resolve()
        dest_clip.parent.mkdir(parents=True, exist_ok=True)

        out_w = int(kwargs.get("width") or 1920)
        out_h = int(kwargs.get("height") or 1080)
        out_w -= out_w % 2
        out_h -= out_h % 2
        fps = max(12, min(60, int(kwargs.get("fps") or 30)))

        total_frames = max(1, int(round(duration_s * fps)))
        cfg = self.resolve_motion_config(index, kwargs)
        zoom_expr, x_expr, y_expr = self._get_motion_expressions(
            total_frames=total_frames,
            zoom_dir=cfg["zoom_dir"],
            intensity=cfg["intensity"],
            pan_dir=cfg["pan_dir"],
            speed=cfg["speed"],
        )

        filter_complex = (
            f"[0:v]scale={out_w}:{out_h}:force_original_aspect_ratio=increase,crop={out_w}:{out_h},boxblur=25:5[bg];"
            f"[0:v]scale={out_w}:{out_h}:force_original_aspect_ratio=decrease[fg];"
            "[bg][fg]overlay=(W-w)/2:(H-h)/2[base];"
            f"[base]zoompan=z='{zoom_expr}':x='{x_expr}':y='{y_expr}':d={total_frames}:s={out_w}x{out_h}:fps={fps}[v]"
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
            str(fps),
            str(dest_clip),
        ]

        await run_ffmpeg_command(args, timeout_s=120.0)

        if not dest_clip.exists():
            raise RuntimeError(f"Expected output clip {dest_clip} was not created.")

        return dest_clip


default_kenburns_provider = FFmpegKenBurnsProvider()
