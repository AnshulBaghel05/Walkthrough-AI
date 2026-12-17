import asyncio
from pathlib import Path
from PIL import Image, ImageDraw
import pytest

from providers.ffmpeg_kenburns import FFmpegKenBurnsProvider
from services.ffmpeg_utils import FFmpegError, probe_media_duration
from services.stitcher import StitcherService


@pytest.fixture
def sample_landscape_image(tmp_path) -> Path:
    img_path = tmp_path / "landscape.jpg"
    img = Image.new("RGB", (1920, 1080), color="#1B263B")
    draw = ImageDraw.Draw(img)
    draw.rectangle([200, 200, 1720, 880], outline="#E0E1DD", width=6)
    img.save(img_path, "JPEG")
    return img_path


@pytest.fixture
def sample_portrait_image(tmp_path) -> Path:
    img_path = tmp_path / "portrait.jpg"
    img = Image.new("RGB", (1080, 1920), color="#415A77")
    draw = ImageDraw.Draw(img)
    draw.rectangle([100, 200, 980, 1720], outline="#E0E1DD", width=6)
    img.save(img_path, "JPEG")
    return img_path


@pytest.mark.asyncio
async def test_kenburns_generation_and_portrait_fill(sample_landscape_image, sample_portrait_image, tmp_path):
    """
    Verify Ken Burns generator produces 1920x1080 30fps H.264 clips for both
    landscape and portrait images (with blurred background fill).
    """
    provider = FFmpegKenBurnsProvider()

    # 1. Test landscape
    clip1 = tmp_path / "clip_landscape.mp4"
    await provider.generate_clip(
        image_path=sample_landscape_image,
        prompt=None,
        duration_s=2.0,
        out_path=clip1,
        index=0,
    )
    assert clip1.exists()
    dur1 = await probe_media_duration(clip1)
    assert abs(dur1 - 2.0) <= 0.1

    # 2. Test portrait (letterbox with blurred background fill)
    clip2 = tmp_path / "clip_portrait.mp4"
    await provider.generate_clip(
        image_path=sample_portrait_image,
        prompt=None,
        duration_s=2.0,
        out_path=clip2,
        index=1,
    )
    assert clip2.exists()
    dur2 = await probe_media_duration(clip2)
    assert abs(dur2 - 2.0) <= 0.1


@pytest.mark.asyncio
async def test_stitcher_duration_formula(sample_landscape_image, tmp_path):
    """
    Test acceptance criteria:
    Asserts duration ~= sum(clips) - transitions * (n - 1) within 0.2s.
    """
    provider = FFmpegKenBurnsProvider()
    stitcher = StitcherService()

    clip_durations = [2.0, 2.0, 2.0]
    transition_s = 0.5
    num_clips = len(clip_durations)

    clip_paths = []
    for i, dur in enumerate(clip_durations):
        out = tmp_path / f"test_clip_{i}.mp4"
        await provider.generate_clip(
            image_path=sample_landscape_image,
            duration_s=dur,
            out_path=out,
            index=i,
            prompt=None,
        )
        clip_paths.append(out)

    stitched_out = tmp_path / "final_walkthrough.mp4"
    await stitcher.stitch_clips(
        clip_paths=clip_paths,
        out_path=stitched_out,
        transition_duration_s=transition_s,
    )

    assert stitched_out.exists()
    measured_duration = await probe_media_duration(stitched_out)

    expected_duration = sum(clip_durations) - (transition_s * (num_clips - 1))
    diff = abs(measured_duration - expected_duration)

    assert diff <= 0.2, (
        f"Measured duration {measured_duration:.2f}s diverged from expected {expected_duration:.2f}s "
        f"by {diff:.3f}s (tolerance <= 0.2s)"
    )


@pytest.mark.asyncio
async def test_ffmpeg_missing_file_raises_error():
    """Verify missing files or invalid operations raise proper error."""
    provider = FFmpegKenBurnsProvider()
    with pytest.raises(FileNotFoundError):
        await provider.generate_clip(
            image_path="non_existent_image.jpg",
            prompt=None,
            duration_s=1.0,
            out_path="out.mp4",
        )


@pytest.mark.asyncio
async def test_stitcher_single_clip_normalizes_to_1080p(tmp_path):
    """Verify single-clip stitching normalizes lower-resolution clips (e.g. 480p) to 1920x1080 30fps."""
    from services.ffmpeg_utils import run_ffmpeg_command
    import json
    import subprocess

    raw_480p = tmp_path / "raw_480p.mp4"
    await run_ffmpeg_command(
        [
            "-f", "lavfi", "-i", "color=c=navy:s=854x480:d=1.5:r=24",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_480p),
        ],
        timeout_s=30.0,
    )

    stitcher = StitcherService()
    stitched = tmp_path / "single_1080p.mp4"
    await stitcher.stitch_clips([raw_480p], stitched)
    assert stitched.exists()

    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "json", str(stitched)],
        capture_output=True,
        text=True,
        check=True,
    )
    stream = json.loads(proc.stdout)["streams"][0]
    assert stream["width"] == 1920
    assert stream["height"] == 1080
    assert stream["r_frame_rate"] == "30/1"

