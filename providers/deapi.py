import asyncio
import logging
from pathlib import Path
from typing import Any, Callable, Optional, Union

import httpx

from app.config import get_settings
from providers.base import VideoProvider
from providers.deapi_client import (
    DeapiAsyncClient,
    DeapiError,
    resolve_animation_params,
)
from services.security import redact_secrets

logger = logging.getLogger(__name__)


class DeapiVideoProvider(VideoProvider):
    """
    VideoProvider adapter powered by DeAPI (https://docs.deapi.ai/quickstart).
    Handles model parameter snapping, multipart image-to-video submission,
    real progress polling, 410 retired-model replacement, rate-limit backoff,
    and atomic MP4 result download.
    """

    name: str = "deapi"

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        default_model: Optional[str] = None,
    ):
        self._explicit_api_key = api_key
        self._explicit_base_url = base_url
        self._explicit_model = default_model

    async def generate_clip(
        self,
        image_path: Union[str, Path],
        prompt: Optional[str],
        duration_s: float,
        out_path: Union[str, Path],
        index: int = 0,
        **kwargs: Any,
    ) -> Path:
        settings = get_settings()
        api_key = self._explicit_api_key if self._explicit_api_key is not None else settings.DEAPI_API_KEY
        if not api_key:
            raise DeapiError(
                "DEAPI_API_KEY is not configured in environment. Add DEAPI_API_KEY to generate AI walkthrough clips.",
                status_code=401,
                error_code="missing_key",
                retryable=False,
            )

        client = DeapiAsyncClient(
            api_key=api_key,
            base_url=self._explicit_base_url or settings.DEAPI_BASE_URL,
        )

        active_model = str(
            kwargs.get("model")
            or self._explicit_model
            or settings.DEAPI_DEFAULT_MODEL
        )
        poll_interval_s = float(kwargs.get("poll_interval_s") or settings.DEAPI_POLL_INTERVAL_S)
        max_wait_s = float(kwargs.get("max_wait_s") or settings.DEAPI_MAX_WAIT_S)
        progress_callback: Optional[Callable[[str, float], Any]] = kwargs.get("progress_callback")
        result_callback: Optional[Callable[[str, str], Any]] = kwargs.get("result_callback")

        model_spec = await client.get_model_spec(active_model)
        params = resolve_animation_params(
            model_spec=model_spec,
            model_slug=active_model,
            width=kwargs.get("width"),
            height=kwargs.get("height"),
            aspect_ratio=kwargs.get("aspect_ratio"),
            duration_s=duration_s,
            frames=kwargs.get("frames"),
            fps=kwargs.get("fps"),
            steps=kwargs.get("steps"),
            guidance=kwargs.get("guidance"),
            negative_prompt=kwargs.get("negative_prompt"),
        )

        effective_prompt = (prompt or "Smooth cinematic real estate camera reveal preserving room architecture").strip()
        seed = int(kwargs.get("seed") if kwargs.get("seed") is not None else (42 + index))
        last_frame_path = kwargs.get("last_frame_image")

        max_attempts = int(kwargs.get("max_attempts") or 3)
        last_exc: Optional[Exception] = None

        for attempt in range(max_attempts):
            try:
                logger.info(
                    "[DeAPI] Submitting scene %d (model=%s, %dx%d, frames=%d, fps=%d, attempt=%d/%d)",
                    index + 1,
                    params["model"],
                    params["width"],
                    params["height"],
                    params["frames"],
                    params["fps"],
                    attempt + 1,
                    max_attempts,
                )
                request_id = await client.create_animation_job(
                    image_path=image_path,
                    prompt=effective_prompt,
                    model_slug=params["model"],
                    width=params["width"],
                    height=params["height"],
                    frames=params["frames"],
                    fps=params["fps"],
                    seed=seed,
                    steps=params.get("steps"),
                    guidance=params.get("guidance"),
                    negative_prompt=params.get("negative_prompt"),
                    last_frame_path=last_frame_path,
                )

                if progress_callback:
                    maybe_coro = progress_callback(request_id, 0.0)
                    if asyncio.iscoroutine(maybe_coro):
                        await maybe_coro

                job_data = await client.poll_until_done(
                    request_id=request_id,
                    poll_interval_s=poll_interval_s,
                    max_wait_s=max_wait_s,
                    progress_callback=progress_callback,
                )

                result_url = str(job_data["result_url"])
                if result_callback:
                    maybe_res = result_callback(request_id, result_url)
                    if asyncio.iscoroutine(maybe_res):
                        await maybe_res
                saved_path = await client.download_result_video(result_url=result_url, out_path=out_path)
                logger.info("[DeAPI] Completed scene %d -> %s (request_id=%s)", index + 1, saved_path.name, request_id)
                return saved_path

            except DeapiError as exc:
                last_exc = exc
                # Handle retired model automatically if DeAPI returns 410 with a replacement slug
                if exc.status_code == 410 and exc.replacement_model and attempt < max_attempts - 1:
                    logger.warning(
                        "[DeAPI] Model '%s' retired (410); refreshing catalog and retrying with replacement '%s'.",
                        params["model"],
                        exc.replacement_model,
                    )
                    DeapiAsyncClient.invalidate_model_cache()
                    active_model = exc.replacement_model
                    model_spec = await client.get_model_spec(active_model)
                    params = resolve_animation_params(
                        model_spec=model_spec,
                        model_slug=active_model,
                        width=kwargs.get("width"),
                        height=kwargs.get("height"),
                        aspect_ratio=kwargs.get("aspect_ratio"),
                        duration_s=duration_s,
                        frames=kwargs.get("frames"),
                        fps=kwargs.get("fps"),
                        steps=kwargs.get("steps"),
                        guidance=kwargs.get("guidance"),
                        negative_prompt=kwargs.get("negative_prompt"),
                    )
                    continue

                if not exc.retryable or attempt >= max_attempts - 1:
                    raise

                # Honor DeAPI rate-limit headers cleanly
                if exc.status_code == 429 and exc.retry_after:
                    wait_s = min(65.0, float(exc.retry_after) + 0.5)
                else:
                    wait_s = 2.0 * (2 ** attempt)

                logger.warning(
                    "[DeAPI] Transient error on scene %d (%s). Retrying in %.1fs...",
                    index + 1,
                    redact_secrets(str(exc)),
                    wait_s,
                )
                await asyncio.sleep(wait_s)

            except httpx.RequestError as exc:
                last_exc = DeapiError(
                    f"Network error calling DeAPI: {type(exc).__name__}",
                    status_code=503,
                    retryable=True,
                )
                if attempt >= max_attempts - 1:
                    raise last_exc from exc
                wait_s = 2.0 * (2 ** attempt)
                await asyncio.sleep(wait_s)

        if last_exc:
            raise last_exc
        raise DeapiError("DeAPI clip generation failed unexpectedly.", status_code=500, retryable=True)
