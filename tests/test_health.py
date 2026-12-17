from fastapi.testclient import TestClient
import pytest
from app.config import get_settings
from app.main import app, verify_ffmpeg_installed

client = TestClient(app)


def test_health_endpoint():
    """Verify GET /health returns 200 with status, ffmpeg_available, and provider."""
    response = client.get("/health")
    assert response.status_code == 200

    payload = response.json()
    assert payload["status"] in ("healthy", "degraded")
    assert "ffmpeg_available" in payload
    assert isinstance(payload["ffmpeg_available"], bool)
    assert payload["ffmpeg_available"] is True
    assert "provider" in payload
    assert payload["provider"] == get_settings().VIDEO_PROVIDER


def test_startup_ffmpeg_check_failure(monkeypatch):
    """Verify that when ffmpeg binary is absent, detection reflects missing state."""
    monkeypatch.setattr("shutil.which", lambda cmd: None)
    assert verify_ffmpeg_installed() is False
