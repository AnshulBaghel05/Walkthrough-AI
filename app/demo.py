import argparse
import asyncio
import glob
from pathlib import Path
import sys
from typing import List
from PIL import Image, ImageDraw

from providers.ffmpeg_kenburns import default_kenburns_provider
from services.ffmpeg_utils import probe_media_duration
from services.stitcher import default_stitcher
from services.validation import validate_and_process_single_image


def create_sample_images_if_needed(target_dir: Path) -> List[Path]:
    """Generates synthetic real estate test images if none exist."""
    target_dir.mkdir(parents=True, exist_ok=True)
    samples = [
        ("living_room.jpg", (1920, 1080), "#2B4162", "Living Room - Panoramic"),
        ("kitchen_portrait.jpg", (1080, 1920), "#385F71", "Kitchen - Vertical"),
        ("bedroom.jpg", (1920, 1080), "#22577A", "Master Suite - Window View"),
    ]

    created: List[Path] = []
    for filename, size, color, label in samples:
        file_path = target_dir / filename
        if not file_path.exists():
            img = Image.new("RGB", size, color=color)
            draw = ImageDraw.Draw(img)
            # Add visual interest / patterns so zoompan motion is clearly observable
            w, h = size
            draw.rectangle([w * 0.1, h * 0.1, w * 0.9, h * 0.9], outline="#E0A96D", width=8)
            draw.text((w * 0.2, h * 0.5), label, fill="#FFFFFF")
            img.save(file_path, "JPEG", quality=95)
        created.append(file_path)
    return created


async def run_demo(
    input_patterns: List[str],
    output_path: Path = Path("storage/demo_walkthrough.mp4"),
    clip_duration: float = 3.0,
    transition_duration: float = 0.5,
) -> Path:
    print("=== Walkthrough AI Offline Demo ===")

    # Expand any glob patterns or file paths
    resolved_paths: List[Path] = []
    for pattern in input_patterns:
        matches = glob.glob(pattern)
        if matches:
            resolved_paths.extend([Path(m) for m in matches])
        elif Path(pattern).exists():
            resolved_paths.append(Path(pattern))

    if not resolved_paths:
        sample_dir = Path("storage/sample")
        print(f"No matching files found. Generating sample photos in {sample_dir}...")
        resolved_paths = create_sample_images_if_needed(sample_dir)

    print(f"Found {len(resolved_paths)} input photo(s) to process:")
    for idx, p in enumerate(resolved_paths):
        print(f"  [{idx + 1}] {p}")

    work_dir = Path("storage/demo_tmp")
    work_dir.mkdir(parents=True, exist_ok=True)

    # 1. Validate, normalize, and render Ken Burns clips
    clip_paths: List[Path] = []
    for idx, photo_path in enumerate(resolved_paths):
        print(f"\n[1/3] Validating & preparing image {idx + 1}/{len(resolved_paths)}: {photo_path.name}")
        with open(photo_path, "rb") as f:
            raw_bytes = f.read()

        processed_bytes, error = validate_and_process_single_image(photo_path.name, raw_bytes)
        if error:
            print(f"ERROR validating {photo_path}: {error}")
            sys.exit(1)

        norm_image_path = work_dir / f"norm_{idx:02d}.jpg"
        norm_image_path.write_bytes(processed_bytes)

        clip_dest = work_dir / f"clip_{idx:02d}.mp4"
        print(f"[2/3] Generating Ken Burns motion clip (index={idx}, duration={clip_duration}s)...")
        await default_kenburns_provider.generate_clip(
            image_path=norm_image_path,
            prompt=None,
            duration_s=clip_duration,
            out_path=clip_dest,
            index=idx,
        )
        clip_paths.append(clip_dest)

    # 2. Stitch clips with crossfades
    print(f"\n[3/3] Stitching {len(clip_paths)} clips with {transition_duration}s xfade transitions...")
    final_output = await default_stitcher.stitch_clips(
        clip_paths=clip_paths,
        out_path=output_path,
        transition_duration_s=transition_duration,
    )

    final_duration = await probe_media_duration(final_output)
    print("\n=== Walkthrough AI Demo Completed Successfully! ===")
    print(f"Output MP4: {final_output}")
    print(f"Resolution: 1920x1080 @ 30fps")
    print(f"Video Duration: {final_duration:.2f} seconds")
    return final_output


def main():
    parser = argparse.ArgumentParser(description="Walkthrough AI Offline Rendering Demo")
    parser.add_argument("files", nargs="*", help="Image file paths or glob pattern (e.g. storage/sample/*.jpg)")
    parser.add_argument("--output", "-o", default="storage/demo_walkthrough.mp4", help="Output MP4 file path")
    parser.add_argument("--clip-duration", "-d", type=float, default=3.0, help="Duration per clip in seconds")
    args = parser.parse_args()

    input_patterns = args.files if args.files else ["storage/sample/*.jpg"]
    asyncio.run(run_demo(input_patterns, Path(args.output), clip_duration=args.clip_duration))


if __name__ == "__main__":
    main()
