import asyncio
import json
import os
import shutil
import tempfile
import uuid
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_db, init_db
from app.models import Clip, ClipStatus, Image, Job, JobStatus
from app.schemas import (
    JobCreateResponse,
    JobDetailResponse,
    ReorderImagesRequest,
    ReorderResponse,
)
from providers.deapi_client import (
    DeapiAsyncClient,
    DeapiError,
)
from services.cleanup import cleanup_expired_jobs
from services.prompts import DEFAULT_NEGATIVE_PROMPT, list_real_estate_presets
from services.security import (
    check_rate_limit,
    check_request_size,
    current_job_id,
    redact_secrets,
    setup_structured_logging,
)
from services.storage import StorageSecurityError, default_storage
from services.validation import (
    ImageValidationError,
    validate_and_process_image_list,
)
from workers.runner import enqueue_job_task

# Initialize structured JSON logging with secret redacting
setup_structured_logging()
logger = logging.getLogger(__name__)

settings = get_settings()

VALID_PROVIDERS = {"deapi", "kie", "ffmpeg"}


def verify_ffmpeg_installed() -> bool:
    """Verifies that the ffmpeg executable exists in system PATH."""
    return shutil.which("ffmpeg") is not None


def _validate_job_id(job_id: str) -> str:
    """Rejects path traversal tokens in job_id parameters."""
    if not job_id or "/" in job_id or "\\" in job_id or ".." in job_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid job ID format.",
        )
    return job_id


def _is_safe_video_path(video_path: Path) -> bool:
    """Ensure video file resides inside configured storage dir or system temp dir."""
    resolved = video_path.resolve()
    allowed_roots = [
        default_storage.base_dir.resolve(),
        Path(tempfile.gettempdir()).resolve(),
    ]
    for root in allowed_roots:
        try:
            resolved.relative_to(root)
            return True
        except ValueError:
            continue
    return False


async def _periodic_cleanup_loop(interval_seconds: int = 3600) -> None:
    """Periodically purges expired jobs and storage directories."""
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            purged = await asyncio.to_thread(cleanup_expired_jobs, 24)
            if purged > 0:
                logger.info("[Cleanup] Periodic purge removed %d expired job(s).", purged)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("[Cleanup] Periodic cleanup warning: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not verify_ffmpeg_installed():
        raise RuntimeError(
            "FATAL: ffmpeg binary was not found in system PATH. "
            "Please install ffmpeg (e.g. `sudo apt install ffmpeg` or `winget install Gyan.FFmpeg`) "
            "and ensure it is accessible in PATH."
        )

    init_db()

    from workers.runner import recover_stuck_jobs
    recovered = recover_stuck_jobs()
    if recovered > 0:
        logger.warning("[Recovery] Marked %d stuck processing jobs as failed on startup.", recovered)

    purged = cleanup_expired_jobs(max_age_hours=24)
    if purged > 0:
        logger.info("[Cleanup] Purged %d expired jobs and storage directories older than 24h.", purged)

    Path(settings.STORAGE_DIR).mkdir(parents=True, exist_ok=True)

    cleanup_task = asyncio.create_task(_periodic_cleanup_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        try:
            await cleanup_task
        except asyncio.CancelledError:
            pass


app = FastAPI(
    title="Walkthrough AI API",
    description="Real estate photo-to-walkthrough video generator powered by DeAPI & FFmpeg",
    version="0.4.0",
    lifespan=lifespan,
)

_raw_origins = os.getenv("ALLOWED_ORIGINS", "")
_configured_origins = [o.strip() for o in _raw_origins.split(",") if o.strip()]
_app_url = os.getenv("APP_URL", "").strip()
if _app_url and _app_url not in _configured_origins:
    _configured_origins.append(_app_url)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_configured_origins if _configured_origins else ["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


@app.middleware("http")
async def normalize_api_prefix(request: Request, call_next):
    path = request.scope.get("path", "")
    if path.startswith("/api/"):
        stripped = path[4:] or "/"
        if stripped == "/health" or stripped.startswith(("/providers", "/models", "/presets", "/jobs")):
            request.scope["path"] = stripped
    return await call_next(request)


@app.exception_handler(ImageValidationError)
async def handle_image_validation_error(request: Request, exc: ImageValidationError):
    """Return clear 422 errors listing each rejected file and specific reason."""
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={
            "detail": {
                "message": exc.message,
                "errors": exc.errors,
            }
        },
    )


@app.exception_handler(StorageSecurityError)
async def handle_storage_security_error(request: Request, exc: StorageSecurityError):
    return JSONResponse(
        status_code=status.HTTP_400_BAD_REQUEST,
        content={"detail": str(exc)},
    )


@app.get(
    "/health",
    status_code=status.HTTP_200_OK,
    summary="Service Health Check",
    response_model=Dict[str, Any],
)
async def health_check() -> Dict[str, Any]:
    curr = get_settings()
    is_ffmpeg_ready = verify_ffmpeg_installed()
    return {
        "status": "healthy" if is_ffmpeg_ready else "degraded",
        "ffmpeg_available": is_ffmpeg_ready,
        "deapi_configured": bool(curr.DEAPI_API_KEY),
        "kie_configured": bool(curr.KIE_API_KEY),
        "provider": curr.VIDEO_PROVIDER,
        "runtime": "python-fastapi",
        "capabilities": {
            "multi_clip_stitching": is_ffmpeg_ready,
            "offline_kenburns": is_ffmpeg_ready,
            "serverless": False,
            "max_upload_mb": curr.MAX_UPLOAD_MB,
        },
    }


@app.get(
    "/providers",
    summary="List available video generation providers",
)
def list_providers() -> Dict[str, Any]:
    curr = get_settings()
    deapi_ready = bool(curr.DEAPI_API_KEY)
    kie_ready = bool(curr.KIE_API_KEY)
    default_provider = curr.VIDEO_PROVIDER
    if default_provider == "deapi" and not deapi_ready:
        default_provider = "ffmpeg"

    return {
        "default": default_provider,
        "providers": [
            {
                "id": "deapi",
                "name": "DeAPI AI (Image-to-Video)",
                "description": "Realistic AI property walkthrough generation via DeAPI v2 (/api/v2/videos/animations).",
                "is_available": deapi_ready,
                "offline": False,
            },
            {
                "id": "kie",
                "name": "Kie.ai (wan/2-7-image-to-video)",
                "description": "720p 5-15s image-to-video via wan/2-7-image-to-video.",
                "is_available": kie_ready,
                "offline": False,
            },
            {
                "id": "ffmpeg",
                "name": "Ken Burns (Offline FFmpeg)",
                "description": "Zero network access. Deterministic 1080p zoom/pan with portrait blurred fill.",
                "is_available": True,
                "offline": True,
            },
        ],
    }


@app.get(
    "/models",
    summary="List available DeAPI image-to-video models and supported parameter schemas",
)
async def list_models(refresh: bool = Query(False)):
    curr = get_settings()
    if not curr.DEAPI_API_KEY:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "is_live": False,
                "source": "unconfigured",
                "deapi_configured": False,
                "default_model": curr.DEAPI_DEFAULT_MODEL,
                "error": "DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY in .env or environment variables.",
                "models": [],
            },
        )

    client = DeapiAsyncClient(api_key=curr.DEAPI_API_KEY, base_url=curr.DEAPI_BASE_URL)
    try:
        models, source = await client.list_img2video_models(force_refresh=refresh)
        return {
            "is_live": source == "live",
            "source": source,
            "deapi_configured": True,
            "default_model": curr.DEAPI_DEFAULT_MODEL,
            "error": None,
            "models": [m.to_dict() for m in models],
        }
    except DeapiError as exc:
        error_note = redact_secrets(str(exc))
        logger.warning("DeAPI /models fetch failed: %s", error_note)
        return JSONResponse(
            status_code=exc.status_code or status.HTTP_502_BAD_GATEWAY,
            content={
                "is_live": False,
                "source": "error",
                "deapi_configured": True,
                "default_model": curr.DEAPI_DEFAULT_MODEL,
                "error": error_note,
                "models": [],
            },
        )
    except Exception as exc:
        error_note = redact_secrets(f"Could not reach DeAPI models endpoint: {type(exc).__name__}")
        logger.warning("Unexpected DeAPI /models error: %s", error_note)
        return JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={
                "is_live": False,
                "source": "error",
                "deapi_configured": True,
                "default_model": curr.DEAPI_DEFAULT_MODEL,
                "error": error_note,
                "models": [],
            },
        )


@app.get(
    "/presets",
    summary="List Real Estate camera motion presets and default negative prompt",
)
def list_presets() -> Dict[str, Any]:
    return {
        "presets": list_real_estate_presets(),
        "default_negative_prompt": DEFAULT_NEGATIVE_PROMPT,
    }


def _parse_job_settings_dict(raw_json: Optional[str]) -> Optional[Dict[str, Any]]:
    if not raw_json:
        return None
    try:
        parsed = json.loads(raw_json)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


@app.post(
    "/jobs",
    status_code=status.HTTP_201_CREATED,
    response_model=JobCreateResponse,
    summary="Create a new Walkthrough Job",
    dependencies=[Depends(check_rate_limit), Depends(check_request_size)],
)
async def create_job(
    background_tasks: BackgroundTasks,
    files: List[UploadFile] = File(..., description="Uploaded real estate photos"),
    provider: Optional[str] = Form(None, description="Video generation provider ('deapi' or 'ffmpeg')"),
    model: Optional[str] = Form(None, description="DeAPI model slug"),
    aspect_ratio: Optional[str] = Form(None, description="Aspect ratio (e.g. '16:9', '9:16', '1:1', '4:3')"),
    width: Optional[int] = Form(None, description="Target generation width (px)"),
    height: Optional[int] = Form(None, description="Target generation height (px)"),
    duration_s: Optional[float] = Form(None, description="Clip duration in seconds"),
    frames: Optional[int] = Form(None, description="Explicit DeAPI frame count"),
    fps: Optional[int] = Form(None, description="Frames per second"),
    steps: Optional[int] = Form(None, description="Inference steps (model-dependent)"),
    guidance: Optional[float] = Form(None, description="Guidance scale (model-dependent)"),
    negative_prompt: Optional[str] = Form(None, description="Negative prompt (if supported)"),
    preset: Optional[str] = Form(None, description="Real estate motion preset ID"),
    custom_prompt: Optional[str] = Form(None, description="Custom scene direction prompt"),
    zoom_direction: Optional[str] = Form(None, description="Ken Burns zoom direction ('in', 'out', 'none')"),
    zoom_intensity: Optional[float] = Form(None, description="Ken Burns zoom intensity (1.0 - 1.4)"),
    pan_direction: Optional[str] = Form(None, description="Ken Burns pan direction"),
    speed: Optional[str] = Form(None, description="Ken Burns speed ('slow', 'medium', 'brisk')"),
    scene_settings_json: Optional[str] = Form(
        None,
        description="Optional JSON array of per-scene {preset, custom_prompt} overrides aligned to files",
    ),
    db: Session = Depends(get_db),
) -> JobCreateResponse:
    curr = get_settings()

    if not files or len(files) == 0:
        raise ImageValidationError(
            errors=[{"file": "files", "reason": "No image files provided. At least 1 image is required."}],
            message="No files uploaded",
        )

    if len(files) > curr.MAX_IMAGES:
        raise ImageValidationError(
            errors=[
                {
                    "file": "files",
                    "reason": f"Too many images. Maximum allowed is {curr.MAX_IMAGES}, received {len(files)}.",
                }
            ],
            message="Image count limit exceeded",
        )

    selected_provider = (provider or curr.VIDEO_PROVIDER).strip().lower()
    if selected_provider not in VALID_PROVIDERS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid provider '{selected_provider}'. Allowed providers: {sorted(list(VALID_PROVIDERS))}.",
        )

    if selected_provider == "deapi" and not curr.DEAPI_API_KEY:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="DEAPI_API_KEY is not configured on the server. Add DEAPI_API_KEY to .env or select Offline FFmpeg.",
        )

    if selected_provider == "kie" and not curr.KIE_API_KEY:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="KIE_API_KEY is not configured on the server. Add KIE_API_KEY to .env or select another provider.",
        )

    # Parse optional per-scene settings safely
    scene_overrides: List[Dict[str, Any]] = []
    if scene_settings_json:
        try:
            parsed_scenes = json.loads(scene_settings_json)
            if not isinstance(parsed_scenes, list):
                raise ValueError("scene_settings_json must be a JSON array.")
            scene_overrides = [s if isinstance(s, dict) else {} for s in parsed_scenes]
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid scene_settings_json: {exc}",
            )

    file_tuples: List[tuple[str, bytes]] = []
    for upload in files:
        contents = await upload.read()
        file_tuples.append((upload.filename or "unknown.jpg", contents))

    processed_images_bytes = validate_and_process_image_list(file_tuples)

    chosen_model = (
        (model or curr.DEAPI_DEFAULT_MODEL).strip()
        if selected_provider == "deapi"
        else ("wan/2-7-image-to-video" if selected_provider == "kie" else None)
    )
    job_settings_payload: Dict[str, Any] = {
        k: v
        for k, v in {
            "model": chosen_model,
            "aspect_ratio": aspect_ratio,
            "width": width,
            "height": height,
            "duration_s": duration_s,
            "frames": frames,
            "fps": fps,
            "steps": steps,
            "guidance": guidance,
            "negative_prompt": negative_prompt,
            "preset": preset,
            "custom_prompt": custom_prompt,
            "zoom_direction": zoom_direction,
            "zoom_intensity": zoom_intensity,
            "pan_direction": pan_direction,
            "speed": speed,
        }.items()
        if v is not None and v != ""
    }

    job_id = str(uuid.uuid4())
    current_job_id.set(job_id)
    logger.info(
        "Initiating new walkthrough job %s with %d images (provider: %s, model: %s)",
        job_id,
        len(processed_images_bytes),
        selected_provider,
        chosen_model,
    )

    new_job = Job(
        id=job_id,
        status=JobStatus.QUEUED.value,
        provider=selected_provider,
        model=chosen_model,
        settings_json=json.dumps(job_settings_payload) if job_settings_payload else None,
    )
    db.add(new_job)

    try:
        for idx, processed_bytes in enumerate(processed_images_bytes):
            image_id = str(uuid.uuid4())
            saved_path = default_storage.save_image(
                job_id=job_id,
                image_bytes=processed_bytes,
                image_id=image_id,
            )

            scene_cfg = scene_overrides[idx] if idx < len(scene_overrides) else {}
            scene_preset = scene_cfg.get("preset") or preset
            scene_custom_prompt = scene_cfg.get("custom_prompt") or custom_prompt

            image_record = Image(
                id=image_id,
                job_id=job_id,
                order_index=idx,
                path=str(saved_path),
                motion_hint=scene_preset,
                preset=scene_preset,
                custom_prompt=scene_custom_prompt,
            )
            db.add(image_record)

            clip_record = Clip(
                id=str(uuid.uuid4()),
                job_id=job_id,
                image_id=image_id,
                status=ClipStatus.QUEUED.value,
                path=None,
                error=None,
            )
            db.add(clip_record)

        db.commit()
    except Exception:
        db.rollback()
        default_storage.delete_job(job_id)
        raise

    enqueue_job_task(background_tasks, job_id)
    return JobCreateResponse(job_id=job_id)


@app.get(
    "/jobs/{job_id}",
    response_model=JobDetailResponse,
    summary="Get Job Status and Clip Progress",
)
def get_job(job_id: str, db: Session = Depends(get_db)) -> JobDetailResponse:
    _validate_job_id(job_id)
    job = db.query(Job).filter(Job.id == job_id).first()
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Job '{job_id}' not found.",
        )

    output_url = f"/jobs/{job.id}/video" if (job.status == JobStatus.COMPLETED.value and job.output_path) else None
    sorted_images = sorted(job.images, key=lambda x: x.order_index)
    result_urls = [c.remote_result_url for c in job.clips if getattr(c, "remote_result_url", None)]

    return JobDetailResponse(
        id=job.id,
        jobId=job.id,
        status=job.status,
        provider=job.provider,
        model=job.model,
        settings=_parse_job_settings_dict(job.settings_json),
        error=job.error,
        output_url=output_url,
        videoUrl=output_url,
        thumbnailUrl=None,
        clip_urls=[output_url] if output_url else [],
        result_urls=result_urls,
        created_at=job.created_at,
        images=sorted_images,
        per_clip_progress=job.clips,
    )


@app.get(
    "/jobs/{job_id}/video",
    summary="Stream Walkthrough MP4 Video",
)
def get_job_video(job_id: str, download: bool = Query(False), db: Session = Depends(get_db)):
    _validate_job_id(job_id)
    job = db.query(Job).filter(Job.id == job_id).first()
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Job '{job_id}' not found.",
        )

    if job.status != JobStatus.COMPLETED.value:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Video is not ready. Current job status is '{job.status}'.",
        )

    if not job.output_path or not os.path.exists(job.output_path):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Generated video file was not found on server.",
        )

    resolved_video = Path(job.output_path).resolve()
    if not _is_safe_video_path(resolved_video):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access to video path is outside allowed storage boundaries.",
        )

    return FileResponse(
        path=str(resolved_video),
        media_type="video/mp4",
        filename=f"walkthrough_{job.id}.mp4",
        content_disposition_type="attachment" if download else "inline",
    )


@app.put(
    "/jobs/{job_id}/order",
    response_model=ReorderResponse,
    summary="Reorder Job Images (only allowed while queued)",
)
def reorder_job_images(
    job_id: str,
    payload: ReorderImagesRequest,
    db: Session = Depends(get_db),
) -> ReorderResponse:
    _validate_job_id(job_id)
    job = db.query(Job).filter(Job.id == job_id).first()
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Job '{job_id}' not found.",
        )

    if job.status != JobStatus.QUEUED.value:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot reorder images: job is already '{job.status}'. Reordering is only allowed while queued.",
        )

    existing_images = {img.id: img for img in job.images}
    incoming_ids = payload.image_ids

    if len(incoming_ids) != len(existing_images) or set(incoming_ids) != set(existing_images.keys()):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The image_ids list must contain exactly all existing image IDs for this job without duplicates.",
        )

    for new_idx, img_id in enumerate(incoming_ids):
        existing_images[img_id].order_index = new_idx

    db.commit()
    updated_images = sorted(job.images, key=lambda x: x.order_index)

    return ReorderResponse(
        status="reordered",
        images=updated_images,
    )


@app.post(
    "/jobs/{job_id}/retry",
    summary="Retry a failed or queued job",
    dependencies=[Depends(check_rate_limit)],
)
def retry_job(
    job_id: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    _validate_job_id(job_id)
    job = db.query(Job).filter(Job.id == job_id).first()
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Job '{job_id}' not found.",
        )

    if job.status not in (JobStatus.FAILED.value, JobStatus.QUEUED.value):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot retry job in '{job.status}' status.",
        )

    if not job.images or any(not os.path.exists(img.path) for img in job.images):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot retry job: one or more source image files are no longer present on disk.",
        )

    job.status = JobStatus.QUEUED.value
    job.error = None
    job.output_path = None

    for clip in job.clips:
        if clip.status in (ClipStatus.FAILED.value, ClipStatus.GENERATING.value):
            clip.status = ClipStatus.QUEUED.value
            clip.error = None
            clip.path = None
            clip.provider_used = None
            clip.fallback_used = None
            clip.remote_request_id = None
            clip.remote_progress = None

    db.commit()
    enqueue_job_task(background_tasks, job_id)

    return {"status": "retrying", "job_id": job.id}


_dist_dir = Path(__file__).resolve().parent.parent / "dist"
if _dist_dir.is_dir():
    _assets_dir = _dist_dir / "assets"
    if _assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(_assets_dir)), name="assets")

    @app.get("/", include_in_schema=False)
    async def serve_spa_root():
        index_file = _dist_dir / "index.html"
        if index_file.exists():
            return FileResponse(str(index_file))
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Frontend build not found.")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa_fallback(full_path: str):
        if full_path.startswith(("api", "jobs", "providers", "models", "presets", "health", "docs", "openapi.json", "redoc")):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
        candidate = (_dist_dir / full_path).resolve()
        try:
            candidate.relative_to(_dist_dir.resolve())
        except ValueError:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")
        if candidate.is_file():
            return FileResponse(str(candidate))
        index_file = _dist_dir / "index.html"
        if index_file.exists():
            return FileResponse(str(index_file))
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
