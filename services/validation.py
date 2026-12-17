import io
from typing import Any, Dict, List, Optional, Tuple
from PIL import Image, ImageOps, UnidentifiedImageError

from app.config import get_settings

ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}
MIN_ABSOLUTE_DIMENSION = 16
TARGET_MIN_SHORTEST_SIDE = 640
MAX_LONGEST_SIDE = 2048


class ImageValidationError(Exception):
    """Exception raised when one or more uploaded images fail validation."""

    def __init__(self, errors: List[Dict[str, str]], message: str = "Image validation failed"):
        self.errors = errors
        self.message = message
        super().__init__(message)


def validate_and_process_single_image(
    filename: str,
    raw_bytes: bytes,
    max_mb: Optional[int] = None,
) -> Tuple[Optional[bytes], Optional[str]]:
    """
    Validates a single image file and transforms it:
      - Validates maximum file size
      - Verifies magic bytes format via Pillow (JPEG, PNG, WEBP only)
      - Verifies raster integrity (rejects corrupt/truncated files)
      - Auto-orients based on EXIF
      - Checks shortest side >= 640px
      - Converts to RGB (properly blending alpha on white background if RGBA/PNG)
      - Resizes longest side to max 2048px (preserving aspect ratio)
      - Returns processed RGB JPEG bytes or an error reason string.
    """
    settings = get_settings()
    effective_max_mb = max_mb if max_mb is not None else settings.MAX_UPLOAD_MB
    max_bytes = effective_max_mb * 1024 * 1024

    # 1. Size check
    if len(raw_bytes) == 0:
        return None, "File is empty (0 bytes)."

    if len(raw_bytes) > max_bytes:
        file_mb = len(raw_bytes) / (1024 * 1024)
        return None, f"File size exceeds maximum allowed size of {effective_max_mb}MB ({file_mb:.2f}MB)."

    # 2. Magic bytes and format verification via Pillow
    try:
        image_stream = io.BytesIO(raw_bytes)
        img = Image.open(image_stream)
        detected_format = img.format
    except (UnidentifiedImageError, Exception):
        return None, "File is not a valid or recognizable image (magic bytes mismatch)."

    if not detected_format or detected_format.upper() not in ALLOWED_FORMATS:
        return (
            None,
            f"Unsupported image format '{detected_format or 'unknown'}'. Accepted formats are JPEG, PNG, and WEBP.",
        )

    # 3. Integrity check - load raster to detect corruption / truncation
    try:
        img.load()
    except Exception:
        return None, "File is corrupt or cannot be decoded as an image."

    # 4. Auto-orient from EXIF orientation tags
    try:
        img = ImageOps.exif_transpose(img)
    except Exception:
        # If EXIF reading fails, continue with original orientation
        pass

    # 5. Dimension checks (only reject degenerate/corrupted images < 16px)
    width, height = img.size
    if width < MIN_ABSOLUTE_DIMENSION or height < MIN_ABSOLUTE_DIMENSION:
        return (
            None,
            f"Image resolution too low: dimensions are {width}x{height}px (minimum required is {MIN_ABSOLUTE_DIMENSION}px).",
        )

    # 6. Convert to RGB mode
    # If image has an alpha channel, composite it over a solid white background
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba_img = img.convert("RGBA")
        background = Image.new("RGBA", rgba_img.size, (255, 255, 255, 255))
        alpha_composited = Image.alpha_composite(background, rgba_img)
        rgb_img = alpha_composited.convert("RGB")
    elif img.mode != "RGB":
        rgb_img = img.convert("RGB")
    else:
        rgb_img = img

    # 7. Normalize dimensions:
    # - If shortest side < 640px, auto-upscale with high-quality Lanczos resampling
    # - If longest side > 2048px, downscale preserving aspect ratio
    curr_shortest = min(rgb_img.width, rgb_img.height)
    if curr_shortest < TARGET_MIN_SHORTEST_SIDE:
        scale_up = TARGET_MIN_SHORTEST_SIDE / float(curr_shortest)
        new_width = max(1, int(round(rgb_img.width * scale_up)))
        new_height = max(1, int(round(rgb_img.height * scale_up)))
        rgb_img = rgb_img.resize((new_width, new_height), Image.Resampling.LANCZOS)

    longest_side = max(rgb_img.width, rgb_img.height)
    if longest_side > MAX_LONGEST_SIDE:
        scale_down = MAX_LONGEST_SIDE / float(longest_side)
        new_width = max(1, int(round(rgb_img.width * scale_down)))
        new_height = max(1, int(round(rgb_img.height * scale_down)))
        rgb_img = rgb_img.resize((new_width, new_height), Image.Resampling.LANCZOS)

    # 8. Encode to RGB JPEG
    output_buffer = io.BytesIO()
    rgb_img.save(output_buffer, format="JPEG", quality=92, optimize=True)
    return output_buffer.getvalue(), None


def validate_and_process_image_list(
    files: List[Tuple[str, bytes]],
) -> List[bytes]:
    """
    Validates a collection of uploaded files.
    If any file fails validation or if the collection violates limits (e.g. > MAX_IMAGES),
    raises ImageValidationError with a list of per-file rejection reasons.
    """
    settings = get_settings()
    errors: List[Dict[str, str]] = []

    if not files or len(files) == 0:
        raise ImageValidationError(
            errors=[{"file": "files", "reason": "No image files provided. At least 1 image is required."}],
            message="No files uploaded",
        )

    if len(files) > settings.MAX_IMAGES:
        raise ImageValidationError(
            errors=[
                {
                    "file": "files",
                    "reason": f"Too many images. Maximum allowed is {settings.MAX_IMAGES}, received {len(files)}.",
                }
            ],
            message="Image count limit exceeded",
        )

    processed_bytes_list: List[bytes] = []

    for filename, raw_bytes in files:
        processed_data, err_reason = validate_and_process_single_image(filename, raw_bytes)
        if err_reason:
            errors.append({"file": filename, "reason": err_reason})
        else:
            processed_bytes_list.append(processed_data)

    if errors:
        raise ImageValidationError(errors=errors, message="One or more image files failed validation.")

    return processed_bytes_list
