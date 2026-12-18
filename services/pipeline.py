import asyncio
import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import SessionLocal
from app.models import Clip, ClipStatus, Image, Job, JobStatus
from providers.base import ProviderError, VideoProvider
from providers.deapi_client import DeapiError
from providers.ffmpeg_kenburns import default_kenburns_provider
from providers.registry import get_provider
from services.prompts import DEFAULT_NEGATIVE_PROMPT, enhance_real_estate_prompt
from services.security import redact_secrets
from services.stitcher import default_stitcher
from services.storage import default_storage

logger = logging.getLogger(__name__)
settings = get_settings()

# Sequential concurrency for cloud generation avoids exceeding DeAPI basic/model RPM buckets
CLOUD_PROVIDER_SEMAPHORE = asyncio.Semaphore(1)
LOCAL_FFMPEG_SEMAPHORE = asyncio.Semaphore(4)

NON_RETRYABLE_STATUS_CODES = {400, 401, 402, 403, 404, 410, 413, 422}
FAIL_FAST_STATUS_CODES = {400, 401, 402, 403, 404, 410, 413, 422}


def _is_non_retryable_error(exc: Exception) -> bool:
    if isinstance(exc, FileNotFoundError):
        return True
    if isinstance(exc, DeapiError):
        return not exc.retryable
    if isinstance(exc, ProviderError):
        if exc.status_code in NON_RETRYABLE_STATUS_CODES:
            return True
        if "not configured" in str(exc).lower():
            return True
    return False


def _should_fail_without_fallback(exc: Optional[Exception]) -> bool:
    """
    Configuration, authentication, billing/balance, IP restriction, retired model, and
    validation errors must fail clearly rather than masking issues with Ken Burns fallback.
    Transient upstream outages (5xx, timeouts, network errors) safely fall back to Ken Burns
    unless disabled.
    """
    if exc is None:
        return False
    if isinstance(exc, FileNotFoundError):
        return True
    if isinstance(exc, DeapiError):
        if exc.status_code in FAIL_FAST_STATUS_CODES:
            return True
        if exc.rate_limit_type in ("daily", "ip-not-allowed"):
            return True
    if isinstance(exc, ProviderError):
        if exc.status_code in FAIL_FAST_STATUS_CODES:
            return True
        if "not configured" in str(exc).lower():
            return True
    return False


def get_today_provider_clip_count(db: Session) -> int:
    """Calculates the count of external AI clips successfully generated today."""
    today_midnight = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    count = (
        db.query(Clip)
        .join(Job)
        .filter(
            Job.created_at >= today_midnight,
            Clip.provider_used.isnot(None),
            Clip.provider_used != "ffmpeg",
            Clip.status == ClipStatus.COMPLETED.value,
        )
        .count()
    )
    return count


def _parse_job_settings(raw_json: Optional[str]) -> Dict[str, Any]:
    if not raw_json:
        return {}
    try:
        parsed = json.loads(raw_json)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


async def process_single_clip(
    job_id: str,
    clip_id: str,
    image_record_id: str,
    image_path: str,
    order_index: int,
    total_images: int,
    motion_hint: Optional[str],
    preset: Optional[str],
    custom_prompt: Optional[str],
    job_model: Optional[str],
    job_settings: Dict[str, Any],
    provider: VideoProvider,
    daily_budget_exceeded: bool,
    clips_dir: Path,
) -> Path:
    """
    Processes a single clip in sequence order, persisting live DeAPI request_id and progress.
    Guarantees every uploaded image is rendered without skipping.
    """
    semaphore = LOCAL_FFMPEG_SEMAPHORE if provider.name == "ffmpeg" else CLOUD_PROVIDER_SEMAPHORE

    async with semaphore:
        db = SessionLocal()
        try:
            clip = db.query(Clip).filter(Clip.id == clip_id).first()
            if not clip:
                raise RuntimeError(f"Clip {clip_id} not found in database")

            # Partial-retry guarantee: reuse existing completed clip file on disk
            if clip.status == ClipStatus.COMPLETED.value and clip.path:
                existing_path = Path(clip.path)
                if existing_path.exists() and existing_path.stat().st_size > 0:
                    return existing_path

            clip.status = ClipStatus.GENERATING.value
            clip.remote_progress = 0.0
            db.commit()

            effective_preset = preset or job_settings.get("preset")
            effective_custom = custom_prompt or job_settings.get("custom_prompt") or motion_hint
            prompt = enhance_real_estate_prompt(
                preset_id=effective_preset,
                custom_prompt=effective_custom,
                scene_index=order_index,
                total_scenes=total_images,
            )

            out_clip_path = clips_dir / f"clip_{order_index:03d}_{clip_id[:8]}.mp4"

            active_provider = default_kenburns_provider if daily_budget_exceeded else provider
            active_provider_name = active_provider.name
            if daily_budget_exceeded and provider.name != "ffmpeg":
                clip.fallback_used = "daily_spend_limit_exceeded"

            # Determine clip duration cleanly (adaptive >=15s walkthrough when <4 photos)
            duration_s = float(job_settings.get("duration_s") or 5.0)
            if total_images < 4:
                min_per_clip = (15.0 + max(0, total_images - 1) * 0.5) / max(1, total_images)
                duration_s = max(duration_s, float(int(min_per_clip + 0.999)))
            if job_settings.get("frames") and job_settings.get("fps"):
                try:
                    duration_s = max(duration_s, float(job_settings["frames"]) / float(job_settings["fps"]))
                except (ValueError, ZeroDivisionError):
                    pass

            def on_remote_progress(request_id: str, progress: float) -> None:
                prog_db = SessionLocal()
                try:
                    c = prog_db.query(Clip).filter(Clip.id == clip_id).first()
                    if c:
                        c.remote_request_id = request_id
                        c.remote_progress = round(float(progress), 1)
                        prog_db.commit()
                except Exception:
                    prog_db.rollback()
                finally:
                    prog_db.close()

            def on_remote_result(request_id: str, result_url: str) -> None:
                res_db = SessionLocal()
                try:
                    c = res_db.query(Clip).filter(Clip.id == clip_id).first()
                    if c:
                        c.remote_request_id = request_id
                        c.remote_result_url = result_url
                        res_db.commit()
                except Exception:
                    res_db.rollback()
                finally:
                    res_db.close()

            negative_prompt = job_settings.get("negative_prompt")
            if negative_prompt is None and active_provider_name == "deapi":
                negative_prompt = DEFAULT_NEGATIVE_PROMPT

            provider_kwargs: Dict[str, Any] = {
                "model": job_model or job_settings.get("model"),
                "width": job_settings.get("width"),
                "height": job_settings.get("height"),
                "aspect_ratio": job_settings.get("aspect_ratio"),
                "frames": job_settings.get("frames"),
                "fps": job_settings.get("fps"),
                "steps": job_settings.get("steps"),
                "guidance": job_settings.get("guidance"),
                "negative_prompt": negative_prompt,
                "preset": effective_preset,
                "zoom_direction": job_settings.get("zoom_direction"),
                "zoom_intensity": job_settings.get("zoom_intensity"),
                "pan_direction": job_settings.get("pan_direction"),
                "speed": job_settings.get("speed"),
                "progress_callback": on_remote_progress,
                "result_callback": on_remote_result,
            }

            generated_path: Optional[Path] = None
            last_error: Optional[Exception] = None

            max_attempts = 2 if active_provider_name == "ffmpeg" else 2
            for attempt in range(max_attempts):
                try:
                    logger.info(
                        "Processing scene %d/%d via %s (attempt %d/%d)...",
                        order_index + 1,
                        total_images,
                        active_provider_name,
                        attempt + 1,
                        max_attempts,
                    )
                    generated_path = await active_provider.generate_clip(
                        image_path=image_path,
                        prompt=prompt,
                        duration_s=duration_s,
                        out_path=out_clip_path,
                        index=order_index,
                        **provider_kwargs,
                    )
                    if generated_path and generated_path.exists() and generated_path.stat().st_size > 0:
                        clip.provider_used = active_provider_name
                        break
                except Exception as exc:
                    last_error = exc
                    safe_err = redact_secrets(str(exc))
                    logger.warning(
                        "Scene %d attempt %d with %s failed: %s",
                        order_index + 1,
                        attempt + 1,
                        active_provider_name,
                        safe_err,
                    )
                    if _is_non_retryable_error(exc):
                        break
                    if attempt < max_attempts - 1:
                        backoff = 2.0 * (2 ** attempt)
                        await asyncio.sleep(backoff)

            if generated_path is None or not generated_path.exists() or generated_path.stat().st_size == 0:
                if active_provider_name != "ffmpeg" and not _should_fail_without_fallback(last_error):
                    fallback_out = clips_dir / f"clip_{order_index:03d}_{clip_id[:8]}_fallback.mp4"
                    logger.warning(
                        "Falling back to Ken Burns for scene %d after transient provider outage.",
                        order_index + 1,
                    )
                    try:
                        generated_path = await default_kenburns_provider.generate_clip(
                            image_path=image_path,
                            prompt=prompt,
                            duration_s=duration_s,
                            out_path=fallback_out,
                            index=order_index,
                        )
                        clip.provider_used = "ffmpeg"
                        clip.fallback_used = f"fallback_from_{active_provider_name}"
                        clip.error = redact_secrets(
                            f"Primary provider failed ({type(last_error).__name__}); fell back to Ken Burns."
                        )
                    except Exception as fb_exc:
                        clip.status = ClipStatus.FAILED.value
                        clip.error = redact_secrets(f"Fallback Ken Burns also failed: {fb_exc}")
                        db.commit()
                        raise RuntimeError(f"Clip {clip_id} failed completely: {fb_exc}") from fb_exc
                else:
                    clip.status = ClipStatus.FAILED.value
                    clip.error = redact_secrets(f"{last_error}")
                    db.commit()
                    if last_error is not None:
                        raise last_error
                    raise RuntimeError(f"Clip {clip_id} generation failed with empty output")

            clip = db.query(Clip).filter(Clip.id == clip_id).first()
            clip.status = ClipStatus.COMPLETED.value
            clip.path = str(generated_path)
            clip.remote_progress = 100.0
            db.commit()
            return generated_path
        finally:
            db.close()


async def run_pipeline_for_job(job_id: str, custom_provider: Optional[VideoProvider] = None) -> None:
    """
    Main background pipeline for a walkthrough job:
    1. Sets status to 'processing'
    2. Schedules clip generation for ALL uploaded images (semaphore-bounded, order-preserved)
    3. Verifies that no image was skipped and all clips exist
    4. Stitches all clips with smooth crossfades into a final walkthrough video
    5. Marks job 'completed' or 'failed'
    """
    from services.security import current_job_id
    current_job_id.set(job_id)

    db = SessionLocal()
    job: Optional[Job] = None
    clips_dir: Optional[Path] = None

    try:
        job = db.query(Job).filter(Job.id == job_id).first()
        if not job:
            return

        job.status = JobStatus.PROCESSING.value
        job.error = None
        db.commit()

        provider = custom_provider or get_provider(job.provider)
        job_settings = _parse_job_settings(job.settings_json)

        curr_settings = get_settings()
        today_external_count = get_today_provider_clip_count(db)
        daily_budget_exceeded = (
            provider.name != "ffmpeg" and today_external_count >= curr_settings.MAX_PROVIDER_CLIPS_PER_DAY
        )

        clips_dir = default_storage.get_job_clips_dir(job_id)

        images = sorted(job.images, key=lambda x: x.order_index)
        clip_map = {c.image_id: c for c in job.clips}
        total_images = len(images)

        if total_images == 0:
            raise ValueError("No uploaded images found for job.")

        logger.info(
            "Starting walkthrough pipeline for job %s with %d images (provider: %s, model: %s)",
            job_id,
            total_images,
            provider.name,
            job.model or curr_settings.DEAPI_DEFAULT_MODEL,
        )

        tasks = []
        for img in images:
            clip = clip_map.get(img.id)
            if not clip:
                raise RuntimeError(f"Missing clip record for image {img.id} ({Path(img.path).name})")

            tasks.append(
                process_single_clip(
                    job_id=job_id,
                    clip_id=clip.id,
                    image_record_id=img.id,
                    image_path=img.path,
                    order_index=img.order_index,
                    total_images=total_images,
                    motion_hint=img.motion_hint,
                    preset=img.preset,
                    custom_prompt=img.custom_prompt,
                    job_model=job.model,
                    job_settings=job_settings,
                    provider=provider,
                    daily_budget_exceeded=daily_budget_exceeded,
                    clips_dir=clips_dir,
                )
            )

        generated_clip_paths: List[Path] = list(await asyncio.gather(*tasks))

        if len(generated_clip_paths) != total_images:
            raise RuntimeError(
                f"Verification failed: Expected {total_images} clips for {total_images} uploaded images, "
                f"but only {len(generated_clip_paths)} clips were generated."
            )

        for idx, (img, path) in enumerate(zip(images, generated_clip_paths)):
            if not path or not path.exists() or path.stat().st_size == 0:
                raise RuntimeError(
                    f"Verification failed: Generated clip at step {idx + 1} ('{Path(img.path).name}') is missing or empty."
                )

        logger.info("All %d clips verified. Stitching final walkthrough video with continuous crossfades...", total_images)

        final_video_path = default_storage.get_job_dir(job_id) / f"walkthrough_{job_id}.mp4"
        stitch_w = int(job_settings.get("width") or 1920)
        stitch_h = int(job_settings.get("height") or 1080)
        stitch_fps = int(job_settings.get("fps") or 30)
        if provider.name != "ffmpeg":
            # DeAPI clips normalize nicely to standard 1080p@30fps crossfade output
            stitch_w, stitch_h, stitch_fps = 1920, 1080, 30
        await default_stitcher.stitch_clips(
            clip_paths=generated_clip_paths,
            out_path=final_video_path,
            transition_duration_s=0.5,
            width=stitch_w,
            height=stitch_h,
            fps=stitch_fps,
        )

        if not final_video_path.exists() or final_video_path.stat().st_size == 0:
            raise RuntimeError(f"Stitched walkthrough video {final_video_path} was not created.")

        job = db.query(Job).filter(Job.id == job_id).first()
        if job:
            job.status = JobStatus.COMPLETED.value
            job.output_path = str(final_video_path)
            job.error = None
            db.commit()

        logger.info("Walkthrough video successfully generated for job %s (%d bytes)", job_id, final_video_path.stat().st_size)

    except Exception as exc:
        db.rollback()
        safe_message = redact_secrets(f"Video generation failed: {type(exc).__name__} - {str(exc)[:300]}")
        logger.error("Walkthrough pipeline error for job %s: %s", job_id, safe_message, exc_info=True)
        job = db.query(Job).filter(Job.id == job_id).first()
        if job:
            job.status = JobStatus.FAILED.value
            job.error = safe_message
            db.commit()
    finally:
        db.close()
