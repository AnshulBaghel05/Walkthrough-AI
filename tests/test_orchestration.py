import json
from pathlib import Path
from PIL import Image
import pytest
import respx
import httpx

from app.database import Base, engine, SessionLocal
from app.models import Clip, ClipStatus, Image as ImageModel, Job, JobStatus
from providers.base import ProviderError, VideoProvider
from providers.deapi import DeapiVideoProvider
from providers.deapi_client import DeapiAsyncClient
from providers.ffmpeg_kenburns import default_kenburns_provider
from services.ffmpeg_utils import run_ffmpeg_command
from services.pipeline import run_pipeline_for_job
from workers.runner import recover_stuck_jobs


@pytest.fixture(autouse=True)
def clean_db():
    from app.config import get_settings
    get_settings.cache_clear()
    DeapiAsyncClient.invalidate_model_cache()
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    get_settings.cache_clear()
    DeapiAsyncClient.invalidate_model_cache()
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)


def make_test_photo(tmp_path, name: str = "photo.jpg") -> Path:
    p = tmp_path / name
    img = Image.new("RGB", (1280, 720), color="teal")
    img.save(p, "JPEG")
    return p


class FlakyFakeProvider(VideoProvider):
    """
    Fake provider that succeeds on clip index 0,
    but consistently fails on clip index 1 to test Ken Burns fallback.
    """

    name: str = "flaky_ai"

    def __init__(self):
        self.call_count = 0

    async def generate_clip(
        self,
        image_path,
        prompt,
        duration_s,
        out_path,
        index: int = 0,
        **kwargs,
    ) -> Path:
        self.call_count += 1
        if index == 1:
            raise ProviderError("Simulated upstream GPU out of memory / 503 error", provider=self.name)

        return await default_kenburns_provider.generate_clip(
            image_path=image_path,
            prompt=prompt,
            duration_s=duration_s,
            out_path=out_path,
            index=index,
        )


@pytest.mark.asyncio
async def test_crash_recovery_marks_processing_jobs_as_failed():
    """Verify that startup crash recovery finds stuck 'processing' jobs and marks them 'failed'."""
    db = SessionLocal()
    stuck_job = Job(
        id="stuck-job-uuid",
        status=JobStatus.PROCESSING.value,
        provider="ffmpeg",
    )
    db.add(stuck_job)
    db.commit()
    db.close()

    recovered_count = recover_stuck_jobs()
    assert recovered_count == 1

    db = SessionLocal()
    refreshed = db.query(Job).filter(Job.id == "stuck-job-uuid").first()
    assert refreshed.status == JobStatus.FAILED.value
    assert "crash recovery" in refreshed.error.lower()
    db.close()


@pytest.mark.asyncio
async def test_fallback_on_clip_failure(tmp_path):
    """
    Fake provider fails transiently on clip 2 (index 1) ->
    Job completes successfully with 1 fallback clip recorded in database.
    """
    db = SessionLocal()
    job_id = "test-fallback-job"
    job = Job(id=job_id, status=JobStatus.QUEUED.value, provider="flaky_ai")
    db.add(job)

    p1 = make_test_photo(tmp_path, "room1.jpg")
    p2 = make_test_photo(tmp_path, "room2.jpg")

    img1 = ImageModel(id="img-1", job_id=job_id, order_index=0, path=str(p1))
    img2 = ImageModel(id="img-2", job_id=job_id, order_index=1, path=str(p2))
    db.add(img1)
    db.add(img2)

    clip1 = Clip(id="clip-1", job_id=job_id, image_id="img-1", status=ClipStatus.QUEUED.value)
    clip2 = Clip(id="clip-2", job_id=job_id, image_id="img-2", status=ClipStatus.QUEUED.value)
    db.add(clip1)
    db.add(clip2)
    db.commit()
    db.close()

    provider = FlakyFakeProvider()
    await run_pipeline_for_job(job_id=job_id, custom_provider=provider)

    db = SessionLocal()
    completed_job = db.query(Job).filter(Job.id == job_id).first()
    assert completed_job.status == JobStatus.COMPLETED.value
    assert completed_job.output_path is not None
    assert Path(completed_job.output_path).exists()

    clips = sorted(completed_job.clips, key=lambda c: c.id)
    c1 = next(c for c in clips if c.id == "clip-1")
    c2 = next(c for c in clips if c.id == "clip-2")

    assert c1.status == ClipStatus.COMPLETED.value
    assert c1.provider_used == "flaky_ai"
    assert c1.fallback_used is None

    assert c2.status == ClipStatus.COMPLETED.value
    assert c2.provider_used == "ffmpeg"
    assert "fallback_from_flaky_ai" in (c2.fallback_used or "")
    assert "fell back to Ken Burns" in (c2.error or "")
    db.close()


@pytest.mark.asyncio
async def test_daily_spend_guard_routes_to_kenburns(tmp_path, monkeypatch):
    """Verify that exceeding MAX_PROVIDER_CLIPS_PER_DAY automatically routes to Ken Burns."""
    from app.config import get_settings
    monkeypatch.setenv("MAX_PROVIDER_CLIPS_PER_DAY", "0")
    get_settings.cache_clear()

    db = SessionLocal()
    job_id = "test-daily-guard-job"
    job = Job(id=job_id, status=JobStatus.QUEUED.value, provider="flaky_ai")
    db.add(job)

    p1 = make_test_photo(tmp_path, "guard_room.jpg")
    img1 = ImageModel(id="guard-img-1", job_id=job_id, order_index=0, path=str(p1))
    clip1 = Clip(id="guard-clip-1", job_id=job_id, image_id="guard-img-1", status=ClipStatus.QUEUED.value)
    db.add(img1)
    db.add(clip1)
    db.commit()
    db.close()

    provider = FlakyFakeProvider()
    await run_pipeline_for_job(job_id=job_id, custom_provider=provider)

    db = SessionLocal()
    refreshed_clip = db.query(Clip).filter(Clip.id == "guard-clip-1").first()
    assert refreshed_clip.status == ClipStatus.COMPLETED.value
    assert refreshed_clip.provider_used == "ffmpeg"
    assert "daily_spend_limit_exceeded" in (refreshed_clip.fallback_used or "")
    db.close()


class AuthFailureProvider(VideoProvider):
    name: str = "deapi"

    async def generate_clip(self, image_path, prompt, duration_s, out_path, index=0, **kwargs) -> Path:
        raise ProviderError("Authentication failed with DeAPI", provider=self.name, status_code=401)


@pytest.mark.asyncio
async def test_auth_error_fails_without_silent_fallback(tmp_path):
    """Verify 401 auth failures fail the job cleanly instead of masking with Ken Burns fallback."""
    db = SessionLocal()
    job_id = "test-auth-fail-job"
    db.add(Job(id=job_id, status=JobStatus.QUEUED.value, provider="deapi"))
    p1 = make_test_photo(tmp_path, "auth_room.jpg")
    db.add(ImageModel(id="auth-img-1", job_id=job_id, order_index=0, path=str(p1)))
    db.add(Clip(id="auth-clip-1", job_id=job_id, image_id="auth-img-1", status=ClipStatus.QUEUED.value))
    db.commit()
    db.close()

    await run_pipeline_for_job(job_id=job_id, custom_provider=AuthFailureProvider())

    db = SessionLocal()
    job = db.query(Job).filter(Job.id == job_id).first()
    clip = db.query(Clip).filter(Clip.id == "auth-clip-1").first()
    assert job.status == JobStatus.FAILED.value
    assert "Authentication failed" in (job.error or "")
    assert clip.status == ClipStatus.FAILED.value
    assert clip.fallback_used is None
    db.close()


@pytest.mark.asyncio
@respx.mock
async def test_deapi_end_to_end_pipeline_with_stitching(tmp_path, monkeypatch):
    """
    Full mocked DeAPI pipeline test:
    2 uploaded rooms -> enhanced real estate prompts -> DeAPI animations -> polling ->
    persisted remote_request_id & remote_progress -> FFmpeg crossfade stitch -> final MP4.
    """
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-e2e-mock-key")
    monkeypatch.setenv("DEAPI_POLL_INTERVAL_S", "0.01")
    from app.config import get_settings
    get_settings.cache_clear()

    # Create a real minimal valid MP4 clip using ffmpeg to feed mocked DeAPI download
    sample_clip_path = tmp_path / "sample_deapi.mp4"
    await run_ffmpeg_command(
        [
            "-f", "lavfi", "-i", "color=c=slategray:s=768x448:d=1.5:r=24",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(sample_clip_path),
        ],
        timeout_s=30.0,
    )
    sample_mp4_bytes = sample_clip_path.read_bytes()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    {
                        "name": "LTX-2.5",
                        "slug": "Ltx2_5_22B_Dist_INT8",
                        "inference_types": ["img2video"],
                        "info": {
                            "limits": {
                                "min_width": 256,
                                "max_width": 1280,
                                "min_height": 256,
                                "max_height": 1280,
                                "dimension_multiple": 32,
                                "min_frames": 25,
                                "max_frames": 241,
                                "min_fps": 24,
                                "max_fps": 24,
                            },
                            "features": {"supports_steps": True, "supports_negative_prompt": True},
                            "defaults": {"width": 768, "height": 448, "frames": 48, "fps": 24, "steps": 6},
                        },
                    }
                ],
                "meta": {"last_page": 1},
            },
        )
    )

    respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        side_effect=[
            httpx.Response(200, json={"data": {"request_id": "req-scene-1"}}),
            httpx.Response(200, json={"data": {"request_id": "req-scene-2"}}),
        ]
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-scene-1").mock(
        return_value=httpx.Response(
            200,
            json={"data": {"status": "done", "progress": 100.0, "result_url": "https://cdn.deapi.ai/s1.mp4"}},
        )
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-scene-2").mock(
        return_value=httpx.Response(
            200,
            json={"data": {"status": "done", "progress": 100.0, "result_url": "https://cdn.deapi.ai/s2.mp4"}},
        )
    )
    respx.get("https://cdn.deapi.ai/s1.mp4").mock(return_value=httpx.Response(200, content=sample_mp4_bytes))
    respx.get("https://cdn.deapi.ai/s2.mp4").mock(return_value=httpx.Response(200, content=sample_mp4_bytes))

    db = SessionLocal()
    job_id = "test-deapi-e2e-job"
    db.add(
        Job(
            id=job_id,
            status=JobStatus.QUEUED.value,
            provider="deapi",
            model="Ltx2_5_22B_Dist_INT8",
            settings_json=json.dumps({"preset": "cinematic_room_reveal", "frames": 48, "fps": 24}),
        )
    )
    p1 = make_test_photo(tmp_path, "exterior.jpg")
    p2 = make_test_photo(tmp_path, "living_room.jpg")
    db.add(ImageModel(id="e2e-img-1", job_id=job_id, order_index=0, path=str(p1), preset="exterior_reveal"))
    db.add(ImageModel(id="e2e-img-2", job_id=job_id, order_index=1, path=str(p2), preset="slow_dolly_in"))
    db.add(Clip(id="e2e-clip-1", job_id=job_id, image_id="e2e-img-1", status=ClipStatus.QUEUED.value))
    db.add(Clip(id="e2e-clip-2", job_id=job_id, image_id="e2e-img-2", status=ClipStatus.QUEUED.value))
    db.commit()
    db.close()

    await run_pipeline_for_job(job_id=job_id, custom_provider=DeapiVideoProvider())

    db = SessionLocal()
    completed = db.query(Job).filter(Job.id == job_id).first()
    assert completed.status == JobStatus.COMPLETED.value
    assert completed.output_path is not None
    assert Path(completed.output_path).exists()

    clips = sorted(completed.clips, key=lambda c: c.id)
    assert clips[0].provider_used == "deapi"
    assert clips[1].provider_used == "deapi"
    assert {c.remote_request_id for c in clips} == {"req-scene-1", "req-scene-2"}
    assert all(c.remote_progress == 100.0 for c in clips)
    db.close()
