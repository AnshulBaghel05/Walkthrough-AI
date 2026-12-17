import asyncio
import io
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from PIL import Image, ImageDraw
import httpx

from services.ffmpeg_utils import probe_media_duration


def make_room_image(title: str, color: str, size=(1920, 1080)) -> bytes:
    w, h = size
    img = Image.new("RGB", (w, h), color=color)
    draw = ImageDraw.Draw(img)
    # Add architectural framing
    draw.rectangle([50, 50, w - 50, h - 50], outline="#F1FAEE", width=8)
    draw.text((w * 0.15, h * 0.45), f"ROOM: {title.upper()}", fill="#FFFFFF")
    draw.text((w * 0.15, h * 0.55), "WALKTHROUGH AI 1080p TEST", fill="#A8DADC")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


async def run_e2e_test():
    print("==================================================")
    print("STARTING E2E 8-ROOM WALKTHROUGH PIPELINE TEST")
    print("==================================================")

    # 8 distinct real estate rooms (mix of landscape and portrait)
    rooms = [
        ("01_foyer.jpg", "Grand Foyer Entrance", "#1D3557", (1920, 1080)),
        ("02_living_room.jpg", "Spacious Living Room", "#457B9D", (1920, 1080)),
        ("03_dining_room.jpg", "Formal Dining Area", "#2A9D8F", (1920, 1080)),
        ("04_kitchen_portrait.jpg", "Gourmet Kitchen (Portrait)", "#E76F51", (1080, 1920)),
        ("05_master_bedroom.jpg", "Master Suite", "#264653", (1920, 1080)),
        ("06_ensuite_bath.jpg", "Spa En-Suite Bath", "#3D5A80", (1920, 1080)),
        ("07_covered_patio.jpg", "Outdoor Covered Patio", "#293241", (1920, 1080)),
        ("08_private_garden.jpg", "Private Landscaped Garden", "#143642", (1920, 1080)),
    ]

    print(f"Generated {len(rooms)} room images in memory (including portrait tests)...")

    # In-memory test using FastAPI ASGI app directly with AsyncClient
    from app.main import app
    from app.database import Base, engine, SessionLocal
    from app.models import Job, JobStatus

    Base.metadata.create_all(bind=engine)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Health check
        health_res = await client.get("/health")
        assert health_res.status_code == 200
        print("✓ Health check verified: OK")

        # 2. Upload 8 room images
        files = []
        for filename, title, color, size in rooms:
            raw_data = make_room_image(title, color, size)
            files.append(("files", (filename, raw_data, "image/jpeg")))

        print("Uploading 8 room images via POST /jobs (provider=ffmpeg)...")
        post_res = await client.post("/jobs", files=files, data={"provider": "ffmpeg"})
        assert post_res.status_code == 201, f"POST /jobs failed: {post_res.text}"
        job_id = post_res.json()["job_id"]
        print(f"✓ Job created successfully! ID: {job_id}")

        # 3. In ASGI test client, BackgroundTasks was executed; let's poll to verify status
        job_res = await client.get(f"/jobs/{job_id}")
        assert job_res.status_code == 200
        job_data = job_res.json()

        print(f"Job Status: {job_data['status']}")
        print(f"Images recorded: {len(job_data['images'])}")
        print(f"Clips recorded: {len(job_data['per_clip_progress'])}")

        assert job_data["status"] == "completed", f"Expected completed, got {job_data['status']} (error: {job_data.get('error')})"
        assert job_data["output_url"] == f"/jobs/{job_id}/video"

        # 4. Verify output file on disk and probe with ffprobe
        db = SessionLocal()
        job_row = db.query(Job).filter(Job.id == job_id).first()
        output_file_path = job_row.output_path
        db.close()

        assert output_file_path and os.path.exists(output_file_path), "Output file does not exist on disk"
        file_size_bytes = os.path.getsize(output_file_path)
        print(f"✓ Video file created on disk: {output_file_path} ({file_size_bytes / 1024:.1f} KB)")

        # 5. Measure probed duration
        duration = await probe_media_duration(output_file_path)
        print(f"✓ Measured Video Duration: {duration:.2f} seconds")

        # Expected duration: 8 clips * 3.5s - 7 transitions * 0.65s = 28.0 - 4.55 = 23.45s
        expected_duration = (len(rooms) * 3.5) - ((len(rooms) - 1) * 0.65)
        diff = abs(duration - expected_duration)
        print(f"✓ Expected Duration: {expected_duration:.2f}s | Divergence: {diff:.3f}s (tolerance <= 0.5s)")
        assert diff <= 0.5, f"Duration {duration} diverged from {expected_duration}"

        # 6. Stream video endpoint test
        video_stream_res = await client.get(f"/jobs/{job_id}/video")
        assert video_stream_res.status_code == 200
        assert video_stream_res.headers["content-type"] == "video/mp4"
        assert len(video_stream_res.content) == file_size_bytes
        print(f"✓ GET /jobs/{job_id}/video streaming verified: 200 OK with video/mp4")

    print("\n==================================================")
    print("ALL 8-ROOM E2E ACCEPTANCE TESTS PASSED!")
    print("==================================================")


if __name__ == "__main__":
    asyncio.run(run_e2e_test())
