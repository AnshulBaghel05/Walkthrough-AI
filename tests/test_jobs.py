import io
import os
import tempfile
from PIL import Image as PILImage
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import inspect

from app.database import Base, engine, get_db, SessionLocal
from app.main import app
from app.models import ClipStatus, Job, JobStatus

client = TestClient(app)


def make_valid_image_bytes(width: int = 800, height: int = 650, color: str = "green") -> bytes:
    img = PILImage.new("RGB", (width, height), color=color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


@pytest.fixture(autouse=True)
def clean_db():
    """Ensure clean database tables for each test."""
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)


def test_database_tables_created_automatically():
    """Ensure database tables are created automatically."""
    inspector = inspect(engine)
    tables = inspector.get_table_names()
    assert "jobs" in tables
    assert "images" in tables
    assert "clips" in tables


def test_create_and_get_job(monkeypatch):
    """Verify job creation with multipart image uploads and retrieval."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img1_bytes = make_valid_image_bytes(800, 650, "blue")
    img2_bytes = make_valid_image_bytes(900, 700, "red")

    file1 = ("room1.jpg", io.BytesIO(img1_bytes), "image/jpeg")
    file2 = ("room2.jpg", io.BytesIO(img2_bytes), "image/jpeg")

    response = client.post(
        "/jobs",
        files=[("files", file1), ("files", file2)],
        data={"provider": "ffmpeg"},
    )
    assert response.status_code == 201
    data = response.json()
    assert "job_id" in data
    job_id = data["job_id"]

    # Verify GET /jobs/{id}
    get_res = client.get(f"/jobs/{job_id}")
    assert get_res.status_code == 200
    job_data = get_res.json()

    assert job_data["id"] == job_id
    assert job_data["status"] == "queued"
    assert job_data["provider"] == "ffmpeg"
    assert job_data["output_url"] is None
    assert len(job_data["images"]) == 2
    assert len(job_data["per_clip_progress"]) == 2
    assert job_data["images"][0]["order_index"] == 0
    assert job_data["images"][1]["order_index"] == 1
    assert job_data["per_clip_progress"][0]["status"] == "queued"


def test_create_job_validation_errors():
    """Verify rejection when limits are exceeded or provider is invalid."""
    img_bytes = make_valid_image_bytes(800, 650)

    # Exceed MAX_IMAGES -> returns 422
    from app.config import get_settings
    curr_max = get_settings().MAX_IMAGES
    files = [("files", (f"img_{i}.jpg", io.BytesIO(img_bytes), "image/jpeg")) for i in range(curr_max + 1)]
    res = client.post("/jobs", files=files)
    assert res.status_code == 422
    data = res.json()
    assert any("too many images" in str(e).lower() for e in data["detail"]["errors"])

    # Invalid provider -> returns 400
    single_file = [("files", ("test.jpg", io.BytesIO(img_bytes), "image/jpeg"))]
    res_bad_provider = client.post("/jobs", files=single_file, data={"provider": "unknown_ai"})
    assert res_bad_provider.status_code == 400
    assert "Invalid provider" in res_bad_provider.json()["detail"]


def test_job_not_found_404():
    """Verify 404 responses for non-existent job queries."""
    fake_id = "00000000-0000-0000-0000-000000000000"

    res_get = client.get(f"/jobs/{fake_id}")
    assert res_get.status_code == 404
    assert "not found" in res_get.json()["detail"].lower()

    res_video = client.get(f"/jobs/{fake_id}/video")
    assert res_video.status_code == 404

    res_order = client.put(f"/jobs/{fake_id}/order", json={"image_ids": ["abc"]})
    assert res_order.status_code == 404


def test_reorder_images_queued_job(monkeypatch):
    """Verify reordering images while job is in queued status."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img1 = make_valid_image_bytes(800, 650, "blue")
    img2 = make_valid_image_bytes(800, 650, "green")
    img3 = make_valid_image_bytes(800, 650, "yellow")

    file1 = ("imgA.jpg", io.BytesIO(img1), "image/jpeg")
    file2 = ("imgB.jpg", io.BytesIO(img2), "image/jpeg")
    file3 = ("imgC.jpg", io.BytesIO(img3), "image/jpeg")

    post_res = client.post("/jobs", files=[("files", file1), ("files", file2), ("files", file3)])
    job_id = post_res.json()["job_id"]

    # Retrieve initial order
    get_res = client.get(f"/jobs/{job_id}")
    images = get_res.json()["images"]
    id0, id1, id2 = images[0]["id"], images[1]["id"], images[2]["id"]

    # Reorder to [id2, id0, id1]
    reordered_ids = [id2, id0, id1]
    put_res = client.put(f"/jobs/{job_id}/order", json={"image_ids": reordered_ids})
    assert put_res.status_code == 200
    new_images = put_res.json()["images"]
    assert [img["id"] for img in new_images] == reordered_ids
    assert [img["order_index"] for img in new_images] == [0, 1, 2]

    # Verify persisted in subsequent GET
    get_after = client.get(f"/jobs/{job_id}").json()
    assert [img["id"] for img in get_after["images"]] == reordered_ids


def test_reorder_disallowed_when_not_queued(monkeypatch):
    """Verify reordering is rejected with 400 when job is not queued."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img = make_valid_image_bytes(800, 650)
    f = ("img1.jpg", io.BytesIO(img), "image/jpeg")
    post_res = client.post("/jobs", files=[("files", f)])
    job_id = post_res.json()["job_id"]

    # Manually transition job to processing in DB
    db = SessionLocal()
    job = db.query(Job).filter(Job.id == job_id).first()
    job.status = JobStatus.PROCESSING.value
    db.commit()
    img_id = job.images[0].id
    db.close()

    # Attempt reordering
    put_res = client.put(f"/jobs/{job_id}/order", json={"image_ids": [img_id]})
    assert put_res.status_code == 400
    assert "Cannot reorder images" in put_res.json()["detail"]


def test_video_endpoint_states(monkeypatch):
    """Verify /jobs/{id}/video states (not ready vs completed streaming)."""
    monkeypatch.setattr("app.main.enqueue_job_task", lambda bg, job_id: None)
    img = make_valid_image_bytes(800, 650)
    f = ("img1.jpg", io.BytesIO(img), "image/jpeg")
    post_res = client.post("/jobs", files=[("files", f)])
    job_id = post_res.json()["job_id"]

    # 1. While queued, video returns 400
    res_not_ready = client.get(f"/jobs/{job_id}/video")
    assert res_not_ready.status_code == 400
    assert "not ready" in res_not_ready.json()["detail"].lower()

    # 2. Mark completed with a temp MP4 file
    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tmp_mp4:
        tmp_mp4.write(b"dummy mp4 video bytes")
        tmp_path = tmp_mp4.name

    try:
        db = SessionLocal()
        job = db.query(Job).filter(Job.id == job_id).first()
        job.status = JobStatus.COMPLETED.value
        job.output_path = tmp_path
        db.commit()
        db.close()

        # Check GET /jobs/{id} includes output_url
        job_info = client.get(f"/jobs/{job_id}").json()
        assert job_info["output_url"] == f"/jobs/{job_id}/video"

        # Check GET /jobs/{id}/video streams file
        res_video = client.get(f"/jobs/{job_id}/video")
        assert res_video.status_code == 200
        assert res_video.headers["content-type"] == "video/mp4"
        assert res_video.content == b"dummy mp4 video bytes"
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def test_providers_models_and_presets_endpoints(monkeypatch):
    """Verify /providers, /models, /presets, and /api/* prefix routing behave honestly."""
    monkeypatch.delenv("DEAPI_API_KEY", raising=False)
    from app.config import get_settings
    get_settings.cache_clear()

    prov_res = client.get("/providers")
    assert prov_res.status_code == 200
    prov_data = prov_res.json()
    prov_ids = {p["id"] for p in prov_data["providers"]}
    assert prov_ids == {"deapi", "ffmpeg"}

    # Missing DEAPI_API_KEY must return honest 503 with empty models (never fake models)
    models_res = client.get("/models")
    assert models_res.status_code == 503
    models_data = models_res.json()
    assert models_data["is_live"] is False
    assert models_data["source"] == "unconfigured"
    assert models_data["deapi_configured"] is False
    assert models_data["models"] == []
    assert "DEAPI_API_KEY" in (models_data["error"] or "")

    presets_res = client.get("/presets")
    assert presets_res.status_code == 200
    presets_data = presets_res.json()
    assert len(presets_data["presets"]) == 8
    preset_ids = {p["id"] for p in presets_data["presets"]}
    assert "cinematic_room_reveal" in preset_ids
    assert "exterior_reveal" in preset_ids
    assert "garden_landscape_reveal" in preset_ids

    # Verify /api/* paths work identically
    api_health = client.get("/api/health")
    assert api_health.status_code == 200
    assert api_health.json()["runtime"] == "python-fastapi"
    assert client.get("/api/providers").status_code == 200
    assert client.get("/api/presets").status_code == 200
    assert client.get("/api/models").status_code == 503


def test_create_job_deapi_without_key_returns_400(monkeypatch):
    """Verify requesting provider='deapi' when DEAPI_API_KEY is unset returns clear HTTP 400."""
    monkeypatch.delenv("DEAPI_API_KEY", raising=False)
    from app.config import get_settings
    get_settings.cache_clear()

    img = make_valid_image_bytes(800, 650)
    res = client.post(
        "/jobs",
        files=[("files", ("room.jpg", io.BytesIO(img), "image/jpeg"))],
        data={"provider": "deapi"},
    )
    assert res.status_code == 400
    assert "DEAPI_API_KEY" in res.json()["detail"]

