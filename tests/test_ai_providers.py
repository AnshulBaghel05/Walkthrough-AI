import os
from pathlib import Path
from PIL import Image
import pytest
import respx
import httpx

from app.config import get_settings
from providers.base import ProviderError
from providers.deapi import DeapiVideoProvider
from providers.deapi_client import (
    DeapiAsyncClient,
    DeapiError,
    DeapiModelSpec,
    prepare_image_for_deapi,
    resolve_animation_params,
)


@pytest.fixture(autouse=True)
def reset_deapi_cache():
    DeapiAsyncClient.invalidate_model_cache()
    get_settings.cache_clear()
    yield
    DeapiAsyncClient.invalidate_model_cache()
    get_settings.cache_clear()


@pytest.fixture
def dummy_image(tmp_path) -> Path:
    img_path = tmp_path / "test_room.jpg"
    img = Image.new("RGB", (800, 600), color="teal")
    img.save(img_path, "JPEG")
    return img_path


SAMPLE_MODEL_PAYLOAD = {
    "data": [
        {
            "name": "LTX-2.5 22B Distilled INT8",
            "slug": "Ltx2_5_22B_Dist_INT8",
            "status": "standard_model",
            "inference_types": ["img2video", "txt2video"],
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
                    "min_steps": 4,
                    "max_steps": 20,
                },
                "features": {
                    "supports_steps": True,
                    "supports_guidance": False,
                    "supports_negative_prompt": True,
                },
                "defaults": {
                    "width": 768,
                    "height": 448,
                    "frames": 97,
                    "fps": 24,
                    "steps": 8,
                },
            },
        }
    ],
    "meta": {"last_page": 1},
}


@pytest.mark.asyncio
@respx.mock
async def test_deapi_model_discovery_and_parameter_snapping(monkeypatch):
    """Verify GET /api/v2/models discovery and model-specific parameter snapping."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-test-models-key")
    get_settings.cache_clear()

    route = respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )

    client = DeapiAsyncClient()
    models, source = await client.list_img2video_models()
    assert source == "live"
    assert len(models) == 1
    assert models[0].slug == "Ltx2_5_22B_Dist_INT8"
    assert route.call_count == 1

    # Second call uses TTL cache
    models2, source2 = await client.list_img2video_models()
    assert source2 == "live"
    assert len(models2) == 1
    assert route.call_count == 1

    # Verify parameter snapping respects dimension_multiple=32, fixed fps=24, drops guidance
    snapped = resolve_animation_params(
        model_spec=models[0],
        model_slug="Ltx2_5_22B_Dist_INT8",
        width=810,
        height=460,
        frames=500,  # exceeds max_frames=241 -> clamped
        fps=60,      # exceeds max_fps=24 -> clamped
        steps=10,
        guidance=7.5,  # dropped because supports_guidance=False
        negative_prompt="blurry walls",
    )
    assert snapped["width"] == 800
    assert snapped["height"] == 448
    assert snapped["frames"] == 241
    assert snapped["fps"] == 24
    assert snapped["steps"] == 10
    assert "guidance" not in snapped
    assert snapped["negative_prompt"] == "blurry walls"


@pytest.mark.asyncio
async def test_deapi_models_without_key_raises_401(monkeypatch):
    """Verify list_img2video_models refuses to return fake models when DEAPI_API_KEY is unset."""
    monkeypatch.delenv("DEAPI_API_KEY", raising=False)
    get_settings.cache_clear()
    client = DeapiAsyncClient(api_key="")
    with pytest.raises(DeapiError) as exc:
        await client.list_img2video_models()
    assert exc.value.status_code == 401
    assert exc.value.error_code == "missing_key"


@pytest.mark.asyncio
@respx.mock
async def test_deapi_provider_mocked_success_with_progress(dummy_image, tmp_path, monkeypatch):
    """Verify full DeAPI image-to-video lifecycle: models -> animations -> poll -> MP4 download."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-mock-key-123")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )

    post_route = respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        return_value=httpx.Response(
            200,
            json={"data": {"request_id": "c08a339c-73e5-4d67-a4d5-231302fbff9a"}},
        )
    )

    respx.get("https://api.deapi.ai/api/v2/jobs/c08a339c-73e5-4d67-a4d5-231302fbff9a").mock(
        side_effect=[
            httpx.Response(200, json={"data": {"status": "pending", "progress": 0.0}}),
            httpx.Response(200, json={"data": {"status": "processing", "progress": 52.5}}),
            httpx.Response(
                200,
                json={
                    "data": {
                        "status": "done",
                        "progress": 100.0,
                        "result_url": "https://cdn.deapi.ai/results/walkthrough_clip.mp4",
                    }
                },
            ),
        ]
    )

    respx.get("https://cdn.deapi.ai/results/walkthrough_clip.mp4").mock(
        return_value=httpx.Response(200, content=b"mock-deapi-mp4-binary")
    )

    progress_updates = []

    def track_progress(req_id: str, pct: float):
        progress_updates.append((req_id, pct))

    provider = DeapiVideoProvider()
    out_clip = tmp_path / "deapi_clip.mp4"
    result = await provider.generate_clip(
        image_path=dummy_image,
        prompt="Smooth real estate dolly-in preserving architecture",
        duration_s=4.0,
        out_path=out_clip,
        model="Ltx2_5_22B_Dist_INT8",
        poll_interval_s=0.01,
        progress_callback=track_progress,
    )

    assert post_route.call_count == 1
    assert result.exists()
    assert result.read_bytes() == b"mock-deapi-mp4-binary"
    assert ("c08a339c-73e5-4d67-a4d5-231302fbff9a", 52.5) in progress_updates
    assert ("c08a339c-73e5-4d67-a4d5-231302fbff9a", 100.0) in progress_updates


@pytest.mark.asyncio
@respx.mock
async def test_deapi_401_fails_immediately_and_scrubs_secret(dummy_image, tmp_path, monkeypatch):
    """Verify 401 unauthorized fails immediately without retrying and never leaks API key."""
    secret_key = "sk-dp-supersecret-9999"
    monkeypatch.setenv("DEAPI_API_KEY", secret_key)
    get_settings.cache_clear()

    models_route = respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(
            401,
            json={"message": f"Unauthenticated for Bearer {secret_key}", "code": "invalid_key"},
        )
    )

    provider = DeapiVideoProvider()
    with pytest.raises(DeapiError) as exc_info:
        await provider.generate_clip(image_path=dummy_image, prompt="dolly", duration_s=3.0, out_path=tmp_path / "out.mp4")

    assert exc_info.value.status_code == 401
    assert exc_info.value.retryable is False
    assert models_route.call_count == 1
    assert secret_key not in str(exc_info.value)
    assert "[REDACTED]" in str(exc_info.value)


@pytest.mark.asyncio
@respx.mock
async def test_deapi_410_retired_model_auto_switches_to_replacement(dummy_image, tmp_path, monkeypatch):
    """Verify HTTP 410 model_retired automatically retries once with the replacement model slug."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-410")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )

    anim_route = respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        side_effect=[
            httpx.Response(
                410,
                json={
                    "message": "Model Ltxv_retired has been retired",
                    "code": "model_retired",
                    "replacement": "Ltx2_5_22B_Dist_INT8",
                },
            ),
            httpx.Response(200, json={"data": {"request_id": "req-replaced-001"}}),
        ]
    )

    respx.get("https://api.deapi.ai/api/v2/jobs/req-replaced-001").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "status": "done",
                    "progress": 100.0,
                    "result_url": "https://cdn.deapi.ai/results/replaced.mp4",
                }
            },
        )
    )
    respx.get("https://cdn.deapi.ai/results/replaced.mp4").mock(
        return_value=httpx.Response(200, content=b"replaced-mp4")
    )

    provider = DeapiVideoProvider()
    out_clip = await provider.generate_clip(
        image_path=dummy_image,
        prompt="room reveal",
        duration_s=3.0,
        out_path=tmp_path / "out.mp4",
        model="Ltxv_retired",
        poll_interval_s=0.01,
    )
    assert out_clip.read_bytes() == b"replaced-mp4"
    assert anim_route.call_count == 2


@pytest.mark.asyncio
@respx.mock
async def test_deapi_422_insufficient_balance_and_field_errors(dummy_image, tmp_path, monkeypatch):
    """Verify 422 insufficient_balance and dictionary `errors` map are parsed cleanly without retrying."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-422")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )

    # 1. insufficient_balance
    respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        return_value=httpx.Response(
            422,
            json={"message": "Insufficient account balance", "code": "insufficient_balance"},
        )
    )

    provider = DeapiVideoProvider()
    with pytest.raises(DeapiError) as bal_exc:
        await provider.generate_clip(
            image_path=dummy_image,
            prompt="room reveal",
            duration_s=3.0,
            out_path=tmp_path / "out1.mp4",
        )
    assert bal_exc.value.status_code == 422
    assert bal_exc.value.error_code == "insufficient_balance"
    assert bal_exc.value.retryable is False

    # 2. Field validation dictionary errors
    respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        return_value=httpx.Response(
            422,
            json={
                "message": "The frames field must not be greater than 241.",
                "errors": {"frames": ["The frames field must not be greater than 241."]},
            },
        )
    )
    with pytest.raises(DeapiError) as val_exc:
        await provider.generate_clip(
            image_path=dummy_image,
            prompt="room reveal",
            duration_s=3.0,
            out_path=tmp_path / "out2.mp4",
        )
    assert val_exc.value.status_code == 422
    assert "frames:" in str(val_exc.value)
    assert val_exc.value.retryable is False


@pytest.mark.asyncio
@respx.mock
async def test_deapi_429_minute_retries_and_daily_fails_fast(dummy_image, tmp_path, monkeypatch):
    """Verify 429 minute window retries with Retry-After, whereas 429 daily fails fast."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-429")
    get_settings.cache_clear()

    async def fast_sleep(_s):
        return None
    monkeypatch.setattr("providers.deapi.asyncio.sleep", fast_sleep)

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )

    anim_route = respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        side_effect=[
            httpx.Response(
                429,
                headers={"X-RateLimit-Type": "minute", "Retry-After": "1"},
                json={"message": "Too Many Attempts."},
            ),
            httpx.Response(200, json={"data": {"request_id": "req-429-ok"}}),
        ]
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-429-ok").mock(
        return_value=httpx.Response(
            200,
            json={"data": {"status": "done", "progress": 100.0, "result_url": "https://cdn.deapi.ai/ok.mp4"}},
        )
    )
    respx.get("https://cdn.deapi.ai/ok.mp4").mock(
        return_value=httpx.Response(200, content=b"ok-after-429")
    )

    provider = DeapiVideoProvider()
    res = await provider.generate_clip(
        image_path=dummy_image,
        prompt="pan",
        duration_s=3.0,
        out_path=tmp_path / "ok.mp4",
        poll_interval_s=0.01,
    )
    assert res.read_bytes() == b"ok-after-429"
    assert anim_route.call_count == 2


@pytest.mark.asyncio
@respx.mock
async def test_deapi_429_daily_fails_fast(dummy_image, tmp_path, monkeypatch):
    """Verify 429 daily rate limit exhaustion fails immediately without retrying."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-429-daily")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )
    daily_route = respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        return_value=httpx.Response(
            429,
            headers={"X-RateLimit-Type": "daily", "Retry-After": "3600"},
            json={"message": "Daily quota reached"},
        )
    )
    provider = DeapiVideoProvider()
    with pytest.raises(DeapiError) as daily_exc:
        await provider.generate_clip(
            image_path=dummy_image,
            prompt="pan",
            duration_s=3.0,
            out_path=tmp_path / "fail.mp4",
            poll_interval_s=0.01,
        )
    assert daily_exc.value.status_code == 429
    assert daily_exc.value.rate_limit_type == "daily"
    assert daily_exc.value.retryable is False
    assert daily_route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_deapi_job_error_status_respects_retryable_flag(dummy_image, tmp_path, monkeypatch):
    """Verify post-acceptance status='error' with retryable=False surfaces error_reason cleanly."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-err")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )
    respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        return_value=httpx.Response(200, json={"data": {"request_id": "req-job-err"}})
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-job-err").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "status": "error",
                    "error_code": "PROCESSING_ERROR",
                    "error_reason": "SOURCE_UNPROCESSABLE",
                    "retryable": False,
                    "refunded": True,
                }
            },
        )
    )

    provider = DeapiVideoProvider()
    with pytest.raises(DeapiError) as job_exc:
        await provider.generate_clip(
            image_path=dummy_image,
            prompt="dolly",
            duration_s=3.0,
            out_path=tmp_path / "out.mp4",
            poll_interval_s=0.01,
        )
    assert "SOURCE_UNPROCESSABLE" in str(job_exc.value)
    assert "refunded" in str(job_exc.value)
    assert job_exc.value.retryable is False


def test_prepare_image_for_deapi_enforces_dimensions(tmp_path):
    """Verify DeAPI image validator rejects sub-64px images cleanly."""
    tiny = tmp_path / "tiny.jpg"
    Image.new("RGB", (32, 32), color="red").save(tiny, "JPEG")
    with pytest.raises(DeapiError) as exc:
        prepare_image_for_deapi(tiny)
    assert exc.value.status_code == 422
    assert "below DeAPI minimum" in str(exc.value)


@pytest.mark.asyncio
@respx.mock
async def test_deapi_normalizes_completed_variants_and_cancelled_status(dummy_image, tmp_path, monkeypatch):
    """Verify completed/video_url normalization and cancelled terminal error reporting."""
    monkeypatch.setenv("DEAPI_API_KEY", "sk-dp-valid-key-variants")
    get_settings.cache_clear()

    respx.get("https://api.deapi.ai/api/v2/models").mock(
        return_value=httpx.Response(200, json=SAMPLE_MODEL_PAYLOAD)
    )
    respx.post("https://api.deapi.ai/api/v2/videos/animations").mock(
        side_effect=[
            httpx.Response(200, json={"data": {"request_id": "req-alt-done"}}),
            httpx.Response(200, json={"data": {"request_id": "req-alt-cancel"}}),
        ]
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-alt-done").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": {
                    "status": "completed",
                    "progress": "100%",
                    "video_url": "https://cdn.deapi.ai/alt_clip.mp4",
                }
            },
        )
    )
    respx.get("https://cdn.deapi.ai/alt_clip.mp4").mock(
        return_value=httpx.Response(200, content=b"alt-mp4-bytes")
    )
    respx.get("https://api.deapi.ai/api/v2/jobs/req-alt-cancel").mock(
        return_value=httpx.Response(
            200,
            json={"data": {"status": "cancelled", "progress": 0}},
        )
    )

    provider = DeapiVideoProvider()
    clip = await provider.generate_clip(
        image_path=dummy_image,
        prompt="dolly",
        duration_s=3.0,
        out_path=tmp_path / "alt.mp4",
        poll_interval_s=0.01,
    )
    assert clip.read_bytes() == b"alt-mp4-bytes"

    with pytest.raises(DeapiError) as cancel_exc:
        await provider.generate_clip(
            image_path=dummy_image,
            prompt="dolly",
            duration_s=3.0,
            out_path=tmp_path / "cancel.mp4",
            poll_interval_s=0.01,
        )
    assert "JOB_CANCELLED" in str(cancel_exc.value)


@pytest.mark.live
@pytest.mark.asyncio
async def test_live_deapi_provider(dummy_image, tmp_path):
    key = os.getenv("DEAPI_API_KEY")
    if not key:
        pytest.skip("DEAPI_API_KEY is not set in environment")
    provider = DeapiVideoProvider()
    out = tmp_path / "live_deapi.mp4"
    res = await provider.generate_clip(
        dummy_image,
        "Smooth cinematic real estate camera dolly-in preserving architecture",
        duration_s=3.0,
        out_path=out,
    )
    assert res.exists()
    assert res.stat().st_size > 0
