import io
import logging
import math
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

import httpx
from PIL import Image as PILImage

from app.config import get_settings
from providers.base import ProviderError
from services.security import redact_secrets

logger = logging.getLogger(__name__)

DEAPI_SUPPORTED_IMAGE_FORMATS = {"JPEG", "JPG", "PNG", "GIF", "BMP", "WEBP"}
DEAPI_MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB official DeAPI image cap
DEAPI_MIN_IMAGE_PX = 64
DEAPI_MAX_IMAGE_PX = 5000


def extract_deapi_result_url(
    data: Optional[Dict[str, Any]],
    raw_body: Optional[Dict[str, Any]] = None,
) -> Optional[str]:
    """Extracts the generated video URL from DeAPI v2 job response structures."""
    candidates: List[Any] = []
    for source in (data, raw_body):
        if not isinstance(source, dict):
            continue
        candidates.extend(
            [
                source.get("result_url"),
                source.get("video_url"),
                source.get("output_url"),
                source.get("url"),
            ]
        )
        output = source.get("output")
        if isinstance(output, str):
            candidates.append(output)
        elif isinstance(output, dict):
            candidates.extend([output.get("url"), output.get("video_url"), output.get("result_url")])
        results = source.get("results")
        if isinstance(results, list) and results:
            first = results[0]
            if isinstance(first, str):
                candidates.append(first)
            elif isinstance(first, dict):
                candidates.extend([first.get("url"), first.get("result_url"), first.get("video_url")])

    for val in candidates:
        if isinstance(val, str) and val.strip().startswith(("http://", "https://")):
            return val.strip()
    return None


_ASPECT_RATIO_MAP: Dict[str, Tuple[int, int]] = {
    "16:9": (16, 9),
    "9:16": (9, 16),
    "1:1": (1, 1),
    "4:3": (4, 3),
    "3:4": (3, 4),
}


class DeapiError(ProviderError):
    """Structured DeAPI error carrying retryability, replacement model, and rate limit metadata."""

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        error_code: Optional[str] = None,
        retryable: bool = False,
        replacement_model: Optional[str] = None,
        rate_limit_type: Optional[str] = None,
        retry_after: Optional[int] = None,
        field_errors: Optional[Dict[str, List[str]]] = None,
    ):
        super().__init__(message, provider="deapi", status_code=status_code)
        self.error_code = error_code
        self.retryable = retryable
        self.replacement_model = replacement_model
        self.rate_limit_type = rate_limit_type
        self.retry_after = retry_after
        self.field_errors = field_errors or {}


@dataclass
class DeapiModelSpec:
    slug: str
    name: str
    status: str
    inference_types: List[str] = field(default_factory=list)
    limits: Dict[str, Any] = field(default_factory=dict)
    features: Dict[str, Any] = field(default_factory=dict)
    defaults: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_api_dict(cls, raw: Dict[str, Any]) -> "DeapiModelSpec":
        info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
        return cls(
            slug=str(raw.get("slug", "")),
            name=str(raw.get("name") or raw.get("slug") or ""),
            status=str(raw.get("status") or "standard_model"),
            inference_types=list(raw.get("inference_types") or []),
            limits=dict(info.get("limits") or {}),
            features=dict(info.get("features") or {}),
            defaults=dict(info.get("defaults") or {}),
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "slug": self.slug,
            "name": self.name,
            "status": self.status,
            "inference_types": self.inference_types,
            "limits": self.limits,
            "features": self.features,
            "defaults": self.defaults,
        }


# Documented DeAPI img2video model slugs verified from https://docs.deapi.ai/limits-and-quotas.md
# Used strictly as a fallback capability reference when DEAPI_API_KEY is unset; live deployments
# always query GET /api/v2/models?limit=50&filter[inference_types]=img2video dynamically.
REFERENCE_IMG2VIDEO_MODELS: List[DeapiModelSpec] = [
    DeapiModelSpec(
        slug="Ltx2_5_22B_Dist_INT8",
        name="LTX-2.5 22B Distilled INT8",
        status="standard_model",
        inference_types=["img2video", "txt2video"],
        limits={
            "min_width": 256,
            "max_width": 1280,
            "min_height": 256,
            "max_height": 1280,
            "dimension_multiple": 32,
            "min_frames": 25,
            "max_frames": 241,
            "min_fps": 24,
            "max_fps": 24,
            "min_steps": 4,
            "max_steps": 20,
        },
        features={
            "supports_steps": True,
            "supports_guidance": False,
            "supports_negative_prompt": True,
            "supports_last_frame": True,
        },
        defaults={
            "width": 768,
            "height": 448,
            "frames": 97,
            "fps": 24,
            "steps": 8,
        },
    ),
    DeapiModelSpec(
        slug="Ltx2_3_22B_Dist_INT8",
        name="LTX-2.3 22B Distilled INT8",
        status="standard_model",
        inference_types=["img2video", "txt2video"],
        limits={
            "min_width": 256,
            "max_width": 1280,
            "min_height": 256,
            "max_height": 1280,
            "dimension_multiple": 32,
            "min_frames": 25,
            "max_frames": 241,
            "min_fps": 24,
            "max_fps": 24,
            "min_steps": 4,
            "max_steps": 20,
        },
        features={
            "supports_steps": True,
            "supports_guidance": False,
            "supports_negative_prompt": True,
            "supports_last_frame": True,
        },
        defaults={
            "width": 768,
            "height": 448,
            "frames": 97,
            "fps": 24,
            "steps": 8,
        },
    ),
    DeapiModelSpec(
        slug="Ltxv_13B_0_9_8_Distilled_FP8",
        name="LTX-Video 13B 0.9.8 Distilled FP8",
        status="standard_model",
        inference_types=["img2video", "txt2video"],
        limits={
            "min_width": 256,
            "max_width": 1280,
            "min_height": 256,
            "max_height": 1280,
            "dimension_multiple": 32,
            "min_frames": 25,
            "max_frames": 241,
            "min_fps": 24,
            "max_fps": 30,
            "min_steps": 1,
            "max_steps": 20,
        },
        features={
            "supports_steps": True,
            "supports_guidance": False,
            "supports_negative_prompt": True,
            "supports_last_frame": True,
        },
        defaults={
            "width": 768,
            "height": 448,
            "frames": 97,
            "fps": 24,
            "steps": 8,
        },
    ),
    DeapiModelSpec(
        slug="MiniMaxH3_33B_Turbo_INT8",
        name="MiniMax Hailuo 33B Turbo INT8",
        status="standard_model",
        inference_types=["img2video", "txt2video"],
        limits={
            "min_width": 512,
            "max_width": 1280,
            "min_height": 512,
            "max_height": 1280,
            "dimension_multiple": 16,
            "min_frames": 25,
            "max_frames": 150,
            "min_fps": 24,
            "max_fps": 25,
        },
        features={
            "supports_steps": False,
            "supports_guidance": False,
            "supports_negative_prompt": True,
            "supports_last_frame": False,
        },
        defaults={
            "width": 1024,
            "height": 576,
            "frames": 120,
            "fps": 24,
        },
    ),
]


def _snap_down(value: int, step: int) -> int:
    if step <= 1:
        return value
    return (value // step) * step


def resolve_animation_params(
    model_spec: Optional[DeapiModelSpec],
    model_slug: str,
    width: Optional[int] = None,
    height: Optional[int] = None,
    aspect_ratio: Optional[str] = None,
    duration_s: Optional[float] = None,
    frames: Optional[int] = None,
    fps: Optional[int] = None,
    steps: Optional[int] = None,
    guidance: Optional[float] = None,
    negative_prompt: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Normalizes and clamps generation parameters strictly to the selected DeAPI model's
    `info.limits`, `info.features`, and `info.defaults` so requests conform to official constraints.
    """
    limits = model_spec.limits if model_spec else {}
    features = model_spec.features if model_spec else {}
    defaults = model_spec.defaults if model_spec else {}

    min_w = int(limits.get("min_width") or 256)
    max_w = int(limits.get("max_width") or 1280)
    min_h = int(limits.get("min_height") or 256)
    max_h = int(limits.get("max_height") or 1280)
    grid = int(limits.get("dimension_multiple") or limits.get("resolution_step") or 16)
    max_pixels = limits.get("max_pixels")
    max_ratio = limits.get("max_ratio")

    default_w = int(defaults.get("width") or 768)
    default_h = int(defaults.get("height") or 448)

    if width is not None and height is not None:
        target_w, target_h = int(width), int(height)
    elif aspect_ratio and aspect_ratio in _ASPECT_RATIO_MAP:
        rw, rh = _ASPECT_RATIO_MAP[aspect_ratio]
        base_long = max(default_w, default_h, 768)
        if rw >= rh:
            target_w = min(max_w, base_long)
            target_h = int(round(target_w * (rh / rw)))
        else:
            target_h = min(max_h, base_long)
            target_w = int(round(target_h * (rw / rh)))
    else:
        target_w, target_h = default_w, default_h

    # Clamp and snap down to grid
    target_w = max(min_w, min(max_w, target_w))
    target_h = max(min_h, min(max_h, target_h))
    target_w = max(min_w, _snap_down(target_w, grid))
    target_h = max(min_h, _snap_down(target_h, grid))

    # Enforce max_pixels if declared by model limits
    if max_pixels and target_w * target_h > int(max_pixels):
        scale = math.sqrt(int(max_pixels) / float(target_w * target_h))
        target_w = max(min_w, _snap_down(int(target_w * scale), grid))
        target_h = max(min_h, _snap_down(int(target_h * scale), grid))

    # Enforce max_ratio if declared
    if max_ratio and max_ratio > 0:
        ratio = max(target_w / max(1, target_h), target_h / max(1, target_w))
        if ratio > float(max_ratio):
            if target_w > target_h:
                target_w = max(min_w, _snap_down(int(target_h * float(max_ratio)), grid))
            else:
                target_h = max(min_h, _snap_down(int(target_w * float(max_ratio)), grid))

    # FPS resolution
    min_fps = int(limits.get("min_fps") or defaults.get("fps") or 24)
    max_fps = int(limits.get("max_fps") or defaults.get("fps") or 30)
    if min_fps > max_fps:
        min_fps, max_fps = max_fps, min_fps
    default_fps = int(defaults.get("fps") or min_fps)
    chosen_fps = int(fps) if fps is not None else default_fps
    chosen_fps = max(min_fps, min(max_fps, chosen_fps))

    # Frames resolution
    min_frames = int(limits.get("min_frames") or 24)
    max_frames = int(limits.get("max_frames") or 241)
    if frames is not None:
        chosen_frames = int(frames)
    elif duration_s is not None and duration_s > 0:
        chosen_frames = int(round(duration_s * chosen_fps))
    else:
        chosen_frames = int(defaults.get("frames") or min(max_frames, max(min_frames, chosen_fps * 4)))
    chosen_frames = max(min_frames, min(max_frames, chosen_frames))

    resolved: Dict[str, Any] = {
        "model": model_slug,
        "width": target_w,
        "height": target_h,
        "fps": chosen_fps,
        "frames": chosen_frames,
    }

    # Steps (required when supports_steps is True; optional/omitted otherwise)
    supports_steps = features.get("supports_steps")
    if supports_steps is True or (supports_steps is not False and (steps is not None or "steps" in defaults)):
        min_steps = int(limits.get("min_steps") or 1)
        max_steps = int(limits.get("max_steps") or 100)
        raw_steps = steps if steps is not None else defaults.get("steps")
        if raw_steps is not None:
            resolved["steps"] = max(min_steps, min(max_steps, int(raw_steps)))
        elif supports_steps is True:
            resolved["steps"] = min(max_steps, max(min_steps, 8))

    # Guidance (only when explicitly supported)
    if features.get("supports_guidance") is True:
        min_g = float(limits.get("min_guidance") if limits.get("min_guidance") is not None else 0.0)
        max_g = float(limits.get("max_guidance") if limits.get("max_guidance") is not None else 30.0)
        raw_g = guidance if guidance is not None else defaults.get("guidance", 7.5)
        resolved["guidance"] = max(min_g, min(max_g, float(raw_g)))

    # Negative prompt (only forwarded when model does not disable it)
    if negative_prompt and features.get("supports_negative_prompt") is not False:
        resolved["negative_prompt"] = negative_prompt.strip()

    return resolved


def prepare_image_for_deapi(image_path: Union[str, Path]) -> Tuple[str, bytes, str]:
    """
    Validates and prepares a local image file for DeAPI `first_frame_image` upload:
      - Enforces supported formats (JPG, JPEG, PNG, GIF, BMP, WebP)
      - Enforces 64–5000 px per side
      - Ensures payload <= 10 MB (re-encoding JPEG quality if needed)
    Returns `(filename, bytes, content_type)`.
    """
    src = Path(image_path)
    if not src.exists():
        raise FileNotFoundError(f"Source image file does not exist: {src}")

    raw_bytes = src.read_bytes()
    try:
        with PILImage.open(io.BytesIO(raw_bytes)) as img:
            fmt = (img.format or "").upper()
            width, height = img.size
            if fmt and fmt not in DEAPI_SUPPORTED_IMAGE_FORMATS:
                # Re-encode to JPEG if validated image happens to be non-standard
                rgb = img.convert("RGB")
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=92, optimize=True)
                raw_bytes = buf.getvalue()
                fmt = "JPEG"

            if width < DEAPI_MIN_IMAGE_PX or height < DEAPI_MIN_IMAGE_PX:
                raise DeapiError(
                    f"Image dimensions {width}x{height}px are below DeAPI minimum ({DEAPI_MIN_IMAGE_PX}px per side).",
                    status_code=422,
                    retryable=False,
                )

            if width > DEAPI_MAX_IMAGE_PX or height > DEAPI_MAX_IMAGE_PX:
                scale = DEAPI_MAX_IMAGE_PX / float(max(width, height))
                new_size = (max(DEAPI_MIN_IMAGE_PX, int(width * scale)), max(DEAPI_MIN_IMAGE_PX, int(height * scale)))
                resized = img.convert("RGB").resize(new_size, PILImage.Resampling.LANCZOS)
                buf = io.BytesIO()
                resized.save(buf, format="JPEG", quality=92, optimize=True)
                raw_bytes = buf.getvalue()
                fmt = "JPEG"
    except DeapiError:
        raise
    except Exception as exc:
        raise DeapiError(f"Could not read image '{src.name}': {exc}", status_code=422, retryable=False) from exc

    # Enforce 10 MB DeAPI binary upload cap cleanly
    if len(raw_bytes) > DEAPI_MAX_IMAGE_BYTES:
        with PILImage.open(io.BytesIO(raw_bytes)) as img:
            rgb = img.convert("RGB")
            for quality in (88, 78, 68, 55):
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=quality, optimize=True)
                candidate = buf.getvalue()
                if len(candidate) <= DEAPI_MAX_IMAGE_BYTES:
                    raw_bytes = candidate
                    fmt = "JPEG"
                    break
            if len(raw_bytes) > DEAPI_MAX_IMAGE_BYTES:
                raise DeapiError(
                    f"Image '{src.name}' exceeds DeAPI's 10 MB limit even after compression.",
                    status_code=413,
                    retryable=False,
                )

    mime_map = {
        "JPEG": ("image/jpeg", ".jpg"),
        "JPG": ("image/jpeg", ".jpg"),
        "PNG": ("image/png", ".png"),
        "WEBP": ("image/webp", ".webp"),
        "GIF": ("image/gif", ".gif"),
        "BMP": ("image/bmp", ".bmp"),
    }
    content_type, ext = mime_map.get(fmt, ("image/jpeg", ".jpg"))
    upload_name = f"{src.stem}{ext}"
    return upload_name, raw_bytes, content_type


def parse_deapi_http_error(response: httpx.Response) -> DeapiError:
    """
    Maps DeAPI v2 HTTP error responses according to https://docs.deapi.ai/api/v2/errors:
      - 401: missing_key / invalid_key / key_expired / key_revoked
      - 402: key_limit_exceeded
      - 403: AccountSuspended / forbidden
      - 404: endpoint or job not found
      - 410: model_retired (+ optional `replacement` slug)
      - 413: Payload Too Large
      - 422: ValidationError (`errors` dict) or `insufficient_balance`
      - 429: RateLimitExceeded (`X-RateLimit-Type`, `Retry-After`, `X-RateLimit-Reset`)
      - 5xx: Transient server failure (retryable=True)
    """
    status_code = response.status_code
    payload: Dict[str, Any] = {}
    try:
        parsed = response.json()
        if isinstance(parsed, dict):
            payload = parsed
    except Exception:
        payload = {}

    message = str(payload.get("message") or response.text[:300] or f"HTTP {status_code} error")
    error_code = payload.get("code")

    if status_code == 401:
        hint = (
            "Check that DEAPI_API_KEY is set to a valid, active DeAPI personal access token."
            if error_code in (None, "missing_key", "invalid_key", "key_expired", "key_revoked")
            else ""
        )
        return DeapiError(
            f"DeAPI authentication failed ({error_code or 'unauthorized'}): {message}. {hint}".strip(),
            status_code=401,
            error_code=error_code,
            retryable=False,
        )

    if status_code == 402:
        return DeapiError(
            f"DeAPI API key spend limit reached ({error_code or 'key_limit_exceeded'}): {message}",
            status_code=402,
            error_code=error_code,
            retryable=False,
        )

    if status_code == 403:
        return DeapiError(
            f"DeAPI access forbidden: {message}",
            status_code=403,
            error_code=error_code,
            retryable=False,
        )

    if status_code == 404:
        return DeapiError(
            f"DeAPI resource not found: {message}",
            status_code=404,
            error_code=error_code,
            retryable=False,
        )

    if status_code == 410:
        replacement = payload.get("replacement")
        extra = f" Suggested replacement model: '{replacement}'." if replacement else ""
        return DeapiError(
            f"Selected DeAPI model is retired: {message}.{extra}",
            status_code=410,
            error_code=error_code or "model_retired",
            retryable=bool(replacement),
            replacement_model=replacement,
        )

    if status_code == 413:
        return DeapiError(
            "Uploaded image exceeds DeAPI's 10 MB payload limit.",
            status_code=413,
            error_code=error_code,
            retryable=False,
        )

    if status_code == 422:
        if error_code == "insufficient_balance":
            return DeapiError(
                f"DeAPI account has insufficient credits (insufficient_balance): {message}",
                status_code=422,
                error_code="insufficient_balance",
                retryable=False,
            )

        raw_errors = payload.get("errors")
        field_errors: Dict[str, List[str]] = {}
        details: List[str] = []
        if isinstance(raw_errors, dict):
            for field_name, msgs in raw_errors.items():
                if isinstance(msgs, list):
                    str_msgs = [str(m) for m in msgs]
                    field_errors[str(field_name)] = str_msgs
                    details.append(f"{field_name}: {'; '.join(str_msgs)}")
                else:
                    field_errors[str(field_name)] = [str(msgs)]
                    details.append(f"{field_name}: {msgs}")
        detail_suffix = f" ({' | '.join(details)})" if details else ""
        return DeapiError(
            f"DeAPI parameter validation failed: {message}{detail_suffix}",
            status_code=422,
            error_code=error_code,
            retryable=False,
            field_errors=field_errors,
        )

    if status_code == 429:
        rl_type = response.headers.get("X-RateLimit-Type", "minute").lower()
        retry_after_hdr = response.headers.get("Retry-After")
        reset_hdr = response.headers.get("X-RateLimit-Reset")
        retry_after: Optional[int] = None
        if retry_after_hdr and retry_after_hdr.isdigit():
            retry_after = int(retry_after_hdr)
        elif reset_hdr and reset_hdr.isdigit():
            retry_after = max(1, int(reset_hdr) - int(time.time()))

        is_retryable = rl_type not in ("daily", "ip-not-allowed")
        if rl_type == "daily":
            msg = f"DeAPI daily rate limit exceeded (RPD). Retry after {retry_after or 'window reset'}s."
        elif rl_type == "ip-not-allowed":
            msg = "DeAPI rejected request IP address (key IP whitelist restriction)."
        else:
            msg = f"DeAPI rate limit exceeded ({rl_type}). Retry after {retry_after or 5}s."

        return DeapiError(
            msg,
            status_code=429,
            error_code="rate_limit_exceeded",
            retryable=is_retryable,
            rate_limit_type=rl_type,
            retry_after=retry_after,
        )

    if status_code >= 500:
        return DeapiError(
            f"DeAPI upstream server error (HTTP {status_code}): {message}",
            status_code=status_code,
            error_code=error_code,
            retryable=True,
        )

    return DeapiError(
        f"DeAPI unexpected error (HTTP {status_code}): {message}",
        status_code=status_code,
        error_code=error_code,
        retryable=False,
    )


class DeapiAsyncClient:
    """
    Modular async client for DeAPI v2 (https://docs.deapi.ai/quickstart).
    Reads DEAPI_API_KEY exclusively from environment/settings and never logs credentials.
    """

    _models_cache: List[DeapiModelSpec] = []
    _models_cache_expires_at: float = 0.0

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout_s: float = 60.0,
    ):
        settings = get_settings()
        self.api_key = (api_key if api_key is not None else settings.DEAPI_API_KEY) or ""
        self.base_url = (base_url or settings.DEAPI_BASE_URL).rstrip("/")
        self.timeout_s = timeout_s

    def _headers(self) -> Dict[str, str]:
        if not self.api_key:
            raise DeapiError(
                "DEAPI_API_KEY is not configured in environment. Set DEAPI_API_KEY to use DeAPI image-to-video generation.",
                status_code=401,
                error_code="missing_key",
                retryable=False,
            )
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "application/json",
        }

    @classmethod
    def invalidate_model_cache(cls) -> None:
        cls._models_cache = []
        cls._models_cache_expires_at = 0.0

    async def list_img2video_models(
        self,
        force_refresh: bool = False,
        cache_ttl_s: float = 600.0,
    ) -> Tuple[List[DeapiModelSpec], str]:
        """
        Fetches img2video models dynamically from GET /api/v2/models when DEAPI_API_KEY is set.
        Raises DeapiError if DEAPI_API_KEY is missing or if DeAPI returns an error.
        """
        headers = self._headers()

        now = time.time()
        if not force_refresh and self._models_cache and now < self._models_cache_expires_at:
            return list(self._models_cache), "live"

        collected: List[DeapiModelSpec] = []
        page = 1

        async with httpx.AsyncClient(timeout=self.timeout_s) as client:
            while True:
                resp = await client.get(
                    f"{self.base_url}/api/v2/models",
                    params={
                        "limit": 50,
                        "page": page,
                        "filter[inference_types]": "img2video",
                    },
                    headers=headers,
                )
                if resp.is_error:
                    raise parse_deapi_http_error(resp)

                body = resp.json()
                raw_items = body.get("data") or []
                for item in raw_items:
                    spec = DeapiModelSpec.from_api_dict(item)
                    if not spec.inference_types or "img2video" in spec.inference_types:
                        collected.append(spec)

                meta = body.get("meta") or {}
                last_page = int(meta.get("last_page") or 1)
                if page >= last_page:
                    break
                page += 1

        if collected:
            DeapiAsyncClient._models_cache = collected
            DeapiAsyncClient._models_cache_expires_at = now + cache_ttl_s

        return list(collected), "live"

    async def get_model_spec(self, model_slug: str) -> Optional[DeapiModelSpec]:
        """Resolves a DeapiModelSpec by slug from live catalog (or reference fallback if unauthenticated)."""
        try:
            models, _ = await self.list_img2video_models()
        except DeapiError as exc:
            if exc.status_code in (401, 403):
                raise
            logger.warning("DeAPI model lookup fell back to reference schema: %s", redact_secrets(str(exc)))
            models = REFERENCE_IMG2VIDEO_MODELS

        for m in models:
            if m.slug == model_slug:
                return m
        for m in REFERENCE_IMG2VIDEO_MODELS:
            if m.slug == model_slug:
                return m
        return None

    async def create_animation_job(
        self,
        image_path: Union[str, Path],
        prompt: str,
        model_slug: str,
        width: int,
        height: int,
        frames: int,
        fps: int,
        seed: int = 42,
        steps: Optional[int] = None,
        guidance: Optional[float] = None,
        negative_prompt: Optional[str] = None,
        last_frame_path: Optional[Union[str, Path]] = None,
    ) -> str:
        """
        Calls `POST /api/v2/videos/animations` (multipart/form-data) and returns `request_id`.
        """
        headers = self._headers()
        upload_name, img_bytes, content_type = prepare_image_for_deapi(image_path)

        form_data: Dict[str, str] = {
            "prompt": prompt,
            "model": model_slug,
            "width": str(width),
            "height": str(height),
            "seed": str(seed),
            "frames": str(frames),
            "fps": str(fps),
        }
        if steps is not None:
            form_data["steps"] = str(steps)
        if guidance is not None:
            form_data["guidance"] = str(guidance)
        if negative_prompt:
            form_data["negative_prompt"] = negative_prompt

        files_payload: Dict[str, Tuple[str, bytes, str]] = {
            "first_frame_image": (upload_name, img_bytes, content_type),
        }
        if last_frame_path:
            lf_name, lf_bytes, lf_ct = prepare_image_for_deapi(last_frame_path)
            files_payload["last_frame_image"] = (lf_name, lf_bytes, lf_ct)

        async with httpx.AsyncClient(timeout=self.timeout_s) as client:
            resp = await client.post(
                f"{self.base_url}/api/v2/videos/animations",
                headers=headers,
                data=form_data,
                files=files_payload,
            )
            if resp.is_error:
                raise parse_deapi_http_error(resp)

            body = resp.json()
            request_id = (body.get("data") or {}).get("request_id")
            if not request_id:
                raise DeapiError(
                    f"DeAPI animations response missing data.request_id: {redact_secrets(str(body)[:200])}",
                    status_code=502,
                    retryable=True,
                )
            return str(request_id)

    async def get_job_status(self, request_id: str) -> Dict[str, Any]:
        """Calls `GET /api/v2/jobs/{request_id}` and returns normalized `data` dictionary."""
        headers = self._headers()
        async with httpx.AsyncClient(timeout=self.timeout_s) as client:
            resp = await client.get(
                f"{self.base_url}/api/v2/jobs/{request_id}",
                headers=headers,
            )
            if resp.is_error:
                raise parse_deapi_http_error(resp)
            body = resp.json()
            data = dict(body.get("data") or (body if isinstance(body, dict) else {}))
            if not data.get("result_url"):
                extracted = extract_deapi_result_url(data, body if isinstance(body, dict) else None)
                if extracted:
                    data["result_url"] = extracted
            return data

    async def poll_until_done(
        self,
        request_id: str,
        poll_interval_s: float = 3.0,
        max_wait_s: float = 360.0,
        sleep_fn: Callable[[float], Any] = None,
        progress_callback: Optional[Callable[[str, float], Any]] = None,
    ) -> Dict[str, Any]:
        """
        Polls `GET /api/v2/jobs/{request_id}` until status reaches `'done'` or `'error'`.
        Handles transient 429/5xx polling errors with backoff without aborting early.
        """
        import asyncio

        sleeper = sleep_fn or asyncio.sleep
        deadline = time.monotonic() + max_wait_s
        last_progress = -1.0

        while time.monotonic() < deadline:
            try:
                data = await self.get_job_status(request_id)
            except DeapiError as exc:
                if exc.status_code == 429 and exc.retryable:
                    wait_s = min(65.0, float(exc.retry_after or poll_interval_s * 2))
                    await sleeper(wait_s)
                    continue
                if exc.status_code and exc.status_code >= 500:
                    await sleeper(max(1.0, poll_interval_s))
                    continue
                raise

            job_status = str(data.get("status") or "").strip().lower()
            raw_progress = data.get("progress")
            try:
                progress_val = float(str(raw_progress).rstrip("%")) if raw_progress is not None else 0.0
            except (TypeError, ValueError):
                progress_val = 0.0

            if progress_callback and progress_val != last_progress:
                last_progress = progress_val
                maybe_coro = progress_callback(request_id, progress_val)
                if asyncio.iscoroutine(maybe_coro):
                    await maybe_coro

            if job_status in ("done", "completed", "finished", "succeeded", "success"):
                result_url = data.get("result_url") or extract_deapi_result_url(data)
                if not result_url:
                    raise DeapiError(
                        f"DeAPI job {request_id} completed with status '{job_status}' but returned no result_url.",
                        status_code=502,
                        retryable=False,
                    )
                data["result_url"] = result_url
                if progress_callback:
                    maybe_coro = progress_callback(request_id, 100.0)
                    if asyncio.iscoroutine(maybe_coro):
                        await maybe_coro
                return data

            if job_status in ("error", "failed", "cancelled", "canceled", "rejected"):
                error_code = data.get("error_code")
                error_reason = data.get("error_reason") or data.get("message") or (
                    "JOB_CANCELLED" if job_status in ("cancelled", "canceled") else "PROCESSING_FAILED"
                )
                retryable = bool(data.get("retryable", False))
                refunded = data.get("refunded")
                refund_note = " (credits refunded)" if refunded else ""
                raise DeapiError(
                    f"DeAPI job {request_id} failed ({error_code or job_status.upper()}: {error_reason}){refund_note}.",
                    status_code=502 if retryable else 422,
                    error_code=str(error_code or error_reason),
                    retryable=retryable,
                )

            await sleeper(poll_interval_s)

        raise DeapiError(
            f"DeAPI job {request_id} timed out after {int(max_wait_s)}s waiting for completion.",
            status_code=504,
            error_code="WORKER_TIMEOUT",
            retryable=True,
        )

    async def download_result_video(
        self,
        result_url: str,
        out_path: Union[str, Path],
    ) -> Path:
        """Streams completed video from DeAPI `result_url` to disk atomically."""
        dest = Path(out_path).resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)
        part_path = dest.with_suffix(".mp4.part")

        async with httpx.AsyncClient(timeout=max(self.timeout_s, 120.0), follow_redirects=True) as client:
            async with client.stream("GET", result_url) as resp:
                if resp.is_error:
                    raise DeapiError(
                        f"Failed to download generated DeAPI clip (HTTP {resp.status_code}).",
                        status_code=resp.status_code,
                        retryable=resp.status_code >= 500,
                    )
                with open(part_path, "wb") as f:
                    async for chunk in resp.aiter_bytes(chunk_size=65536):
                        if chunk:
                            f.write(chunk)

        if not part_path.exists() or part_path.stat().st_size == 0:
            part_path.unlink(missing_ok=True)
            raise DeapiError(
                "Downloaded DeAPI video file was empty.",
                status_code=502,
                retryable=True,
            )

        part_path.replace(dest)
        return dest
