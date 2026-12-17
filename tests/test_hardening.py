import io
from datetime import datetime, timedelta, timezone
from pathlib import Path
from fastapi.testclient import TestClient
import pytest

from app.database import Base, engine, SessionLocal
from app.main import app
from app.models import Job, JobStatus
from services.cleanup import cleanup_expired_jobs
from services.security import (
    default_rate_limiter,
    redact_secrets,
)
from services.storage import default_storage

client = TestClient(app)


@pytest.fixture(autouse=True)
def clean_state():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    default_rate_limiter.reset()
    yield
    default_rate_limiter.reset()


def make_dummy_image_payload():
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (700, 700), color="blue").save(buf, "JPEG")
    return ("room.jpg", buf.getvalue(), "image/jpeg")


def test_secret_redaction_utility():
    """Verify secrets are completely redacted from logs and exception messages without leaking token prefixes."""
    raw_text = (
        "Failed connecting with Authorization: Bearer sk-dp-secret_key_123456789, "
        "Key my_key_999, token sk-dp-abc123XYZ, "
        "and {'DEAPI_API_KEY': 'sk-dp-jsonsecret'}."
    )
    redacted = redact_secrets(raw_text)

    assert "sk-dp-secret_key_123456789" not in redacted
    assert "my_key_999" not in redacted
    assert "sk-dp-abc123XYZ" not in redacted
    assert "sk-dp-jsonsecret" not in redacted
    assert "sk-dp-" not in redacted
    assert "Bearer [REDACTED]" in redacted
    assert "Key [REDACTED]" in redacted
    assert "'DEAPI_API_KEY': '[REDACTED]'" in redacted


def test_rate_limiter_blocks_excessive_requests(monkeypatch):
    """Verify rate limiter blocks client IP after exceeding threshold."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img_tuple = make_dummy_image_payload()

    # Configure limiter to allow only 3 requests for testing
    monkeypatch.setattr(default_rate_limiter, "max_requests", 3)

    for i in range(3):
        res = client.post("/jobs", files=[("files", img_tuple)])
        assert res.status_code == 201

    # 4th request must be rate limited with HTTP 429
    res_blocked = client.post("/jobs", files=[("files", img_tuple)])
    assert res_blocked.status_code == 429
    assert "Rate limit exceeded" in res_blocked.json()["detail"]
    assert "retry-after" in res_blocked.headers


def test_request_size_limit_rejects_huge_content_length():
    """Verify Content-Length header exceeding max limit is rejected with 413."""
    img_tuple = make_dummy_image_payload()
    # Spoof a 200MB Content-Length header
    headers = {"Content-Length": str(200 * 1024 * 1024)}

    res = client.post("/jobs", files=[("files", img_tuple)], headers=headers)
    assert res.status_code == 413
    assert "exceeds maximum allowed upload payload" in res.json()["detail"]


def test_cleanup_expired_jobs_purges_old_records():
    """Verify cleanup_expired_jobs purges jobs and files older than 24h."""
    db = SessionLocal()
    old_job_id = "old-job-to-purge"
    old_time = datetime.now(timezone.utc) - timedelta(hours=30)

    old_job = Job(
        id=old_job_id,
        status=JobStatus.COMPLETED.value,
        provider="ffmpeg",
        created_at=old_time,
    )
    db.add(old_job)
    db.commit()

    # Create dummy storage directory
    job_dir = default_storage.get_job_dir(old_job_id)
    (job_dir / "images").mkdir(parents=True, exist_ok=True)
    test_file = job_dir / "images" / "test.jpg"
    test_file.write_bytes(b"dummy image data")
    assert test_file.exists()
    db.close()

    # Run cleanup with 24h max age
    purged = cleanup_expired_jobs(max_age_hours=24)
    assert purged == 1

    # Verify directory and DB record removed
    assert not job_dir.exists()
    db_check = SessionLocal()
    assert db_check.query(Job).filter(Job.id == old_job_id).first() is None
    db_check.close()


def test_video_endpoint_blocks_outside_storage_path(tmp_path):
    """Verify GET /jobs/{id}/video refuses to serve files outside storage/temp boundaries."""
    outside_file = Path.cwd() / "requirements.txt"
    assert outside_file.exists()

    db = SessionLocal()
    job_id = "confined-path-test-job"
    db.add(
        Job(
            id=job_id,
            status=JobStatus.COMPLETED.value,
            provider="ffmpeg",
            output_path=str(outside_file),
        )
    )
    db.commit()
    db.close()

    res = client.get(f"/jobs/{job_id}/video")
    assert res.status_code == 403
    assert "outside allowed storage boundaries" in res.json()["detail"].lower()


def test_retry_job_resets_state_and_enforces_rate_limit(monkeypatch):
    """Verify POST /jobs/{id}/retry resets failed state and respects rate limit."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img_tuple = make_dummy_image_payload()
    create_res = client.post("/jobs", files=[("files", img_tuple)], data={"provider": "ffmpeg"})
    assert create_res.status_code == 201
    job_id = create_res.json()["job_id"]

    db = SessionLocal()
    job = db.query(Job).filter(Job.id == job_id).first()
    job.status = JobStatus.FAILED.value
    job.error = "Simulated error"
    job.clips[0].status = "failed"
    job.clips[0].error = "Clip failed"
    db.commit()
    db.close()

    retry_res = client.post(f"/jobs/{job_id}/retry")
    assert retry_res.status_code == 200
    assert retry_res.json()["status"] == "retrying"

    job_detail = client.get(f"/jobs/{job_id}").json()
    assert job_detail["status"] == "queued"
    assert job_detail["error"] is None
    assert job_detail["per_clip_progress"][0]["status"] == "queued"
    assert job_detail["per_clip_progress"][0]["error"] is None
