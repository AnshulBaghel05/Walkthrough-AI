import io
from pathlib import Path
from PIL import Image
from fastapi.testclient import TestClient
import pytest

from app.config import get_settings
from app.main import app
from services.storage import StorageSecurityError, StorageService
from services.validation import (
    validate_and_process_single_image,
)

client = TestClient(app)


def make_test_image_bytes(
    width: int = 800,
    height: int = 600,
    fmt: str = "JPEG",
    mode: str = "RGB",
    color: str = "blue",
) -> bytes:
    """Helper to generate in-memory valid images for testing."""
    img = Image.new(mode, (width, height), color=color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def test_valid_image_formats():
    """Verify JPEG, PNG, and WEBP >= 640px are accepted and converted to RGB JPEG."""
    jpeg_bytes = make_test_image_bytes(800, 640, "JPEG")
    png_bytes = make_test_image_bytes(700, 700, "PNG", mode="RGBA")
    webp_bytes = make_test_image_bytes(900, 650, "WEBP")

    for name, raw in [("img.jpg", jpeg_bytes), ("img.png", png_bytes), ("img.webp", webp_bytes)]:
        processed, err = validate_and_process_single_image(name, raw)
        assert err is None
        assert processed is not None

        # Verify decoded result is RGB JPEG and dimensions preserved
        result_img = Image.open(io.BytesIO(processed))
        assert result_img.format == "JPEG"
        assert result_img.mode == "RGB"
        assert min(result_img.size) >= 640


def test_resize_longest_side_exceeding_2048():
    """Verify images with longest side > 2048px are resized to max 2048px."""
    large_bytes = make_test_image_bytes(width=3000, height=1500, fmt="JPEG")
    processed, err = validate_and_process_single_image("large.jpg", large_bytes)
    assert err is None
    assert processed is not None

    result_img = Image.open(io.BytesIO(processed))
    assert max(result_img.size) == 2048
    # Aspect ratio check: 3000/1500 = 2.0 -> 2048/1024 = 2.0
    assert result_img.size == (2048, 1024)


def test_auto_upscale_low_resolution_images():
    """Verify images with shortest side < 640px (e.g. 160px, 400px) are auto-upscaled to >= 640px."""
    small_bytes = make_test_image_bytes(width=240, height=160, fmt="JPEG")
    processed, err = validate_and_process_single_image("small.jpg", small_bytes)
    assert err is None
    assert processed is not None

    result_img = Image.open(io.BytesIO(processed))
    assert min(result_img.size) >= 640
    # Aspect ratio 240/160 = 1.5 -> 960/640 = 1.5
    assert result_img.size == (960, 640)


def test_reject_degenerate_files_below_16px():
    """Verify images with dimensions < 16px are rejected with clear reason."""
    tiny_bytes = make_test_image_bytes(width=10, height=10, fmt="JPEG")
    processed, err = validate_and_process_single_image("degenerate.jpg", tiny_bytes)
    assert processed is None
    assert "dimensions are 10x10px" in err
    assert "minimum required is 16px" in err

    # Test via POST /jobs API
    response = client.post(
        "/jobs",
        files=[("files", ("degenerate.jpg", tiny_bytes, "image/jpeg"))],
    )
    assert response.status_code == 422
    data = response.json()
    assert "errors" in data["detail"]
    assert any("dimensions are 10x10px" in e["reason"] for e in data["detail"]["errors"])


def test_reject_corrupt_files():
    """Verify corrupt files that fail raster decoding are rejected with 422."""
    # File starts with JPEG header then gets corrupted/truncated
    corrupt_bytes = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + b"\x00" * 30

    response = client.post(
        "/jobs",
        files=[("files", ("corrupt.jpg", corrupt_bytes, "image/jpeg"))],
    )
    assert response.status_code == 422
    data = response.json()
    assert any("corrupt" in e["reason"].lower() or "magic bytes" in e["reason"].lower() for e in data["detail"]["errors"])


def test_reject_wrong_type_files():
    """Verify non-image or unsupported formats (e.g. text/exe/pdf/gif) are rejected."""
    # Text file disguised as jpg
    fake_jpg = b"This is a plain text file, not a real JPEG image."
    response = client.post(
        "/jobs",
        files=[("files", ("photo.jpg", fake_jpg, "image/jpeg"))],
    )
    assert response.status_code == 422
    data = response.json()
    assert any("magic bytes" in e["reason"] or "not a valid" in e["reason"] for e in data["detail"]["errors"])

    # Valid GIF (which is not in JPEG/PNG/WEBP allowed set)
    gif_bytes = make_test_image_bytes(800, 800, "GIF")
    response_gif = client.post(
        "/jobs",
        files=[("files", ("photo.gif", gif_bytes, "image/gif"))],
    )
    assert response_gif.status_code == 422
    data_gif = response_gif.json()
    assert any("unsupported image format" in e["reason"].lower() for e in data_gif["detail"]["errors"])


def test_reject_oversized_files():
    """Verify files exceeding MAX_UPLOAD_MB are rejected."""
    settings = get_settings()
    # Test with custom max_mb=1 for test efficiency
    test_bytes = make_test_image_bytes(800, 800, "JPEG")
    # Simulate oversized by passing max_mb=0
    processed, err = validate_and_process_single_image("huge.jpg", test_bytes, max_mb=0)
    assert processed is None
    assert "exceeds maximum allowed size" in err


def test_batch_validation_lists_multiple_rejected_files():
    """Verify 422 response enumerates all failing files with their specific causes."""
    tiny_bytes = make_test_image_bytes(8, 8, "JPEG")
    corrupt_bytes = b"garbage data"

    response = client.post(
        "/jobs",
        files=[
            ("files", ("bad1_tiny.jpg", tiny_bytes, "image/jpeg")),
            ("files", ("bad2_garbage.png", corrupt_bytes, "image/png")),
        ],
    )
    assert response.status_code == 422
    data = response.json()
    errors = data["detail"]["errors"]
    assert len(errors) == 2
    filenames = {e["file"] for e in errors}
    assert "bad1_tiny.jpg" in filenames
    assert "bad2_garbage.png" in filenames


def test_storage_service_uuid_filenames_and_security(tmp_path):
    """Verify storage service enforces UUID filenames, per-job isolation, and prevents path traversal."""
    storage = StorageService(base_dir=str(tmp_path))

    job_id = "test-job-123"
    saved = storage.save_image(job_id=job_id, image_bytes=b"dummy-image")

    assert saved.exists()
    assert saved.suffix == ".jpg"
    assert saved.parent == tmp_path / job_id / "images"

    # Path traversal attempts
    with pytest.raises(StorageSecurityError):
        storage.get_job_dir("../outside")

    with pytest.raises(StorageSecurityError):
        storage.get_job_dir("sub/dir/../../etc")

    with pytest.raises(StorageSecurityError):
        storage.get_job_dir("/absolute/path")
