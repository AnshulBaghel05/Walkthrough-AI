import os
import shutil
import uuid
from pathlib import Path
from typing import Optional

from app.config import get_settings


class StorageSecurityError(ValueError):
    """Raised when a path traversal attempt is detected."""
    pass


class StorageService:
    def __init__(self, base_dir: Optional[str] = None):
        settings = get_settings()
        self.base_dir = Path(base_dir or settings.STORAGE_DIR).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def _validate_safe_path(self, target_path: Path) -> Path:
        """Ensure the target path is strictly inside self.base_dir to prevent path traversal."""
        resolved = target_path.resolve()
        try:
            resolved.relative_to(self.base_dir)
        except ValueError:
            raise StorageSecurityError(f"Path traversal detected: {target_path} is outside {self.base_dir}")
        return resolved

    def get_job_dir(self, job_id: str) -> Path:
        """Return the root storage directory for a specific job."""
        # Sanitize job_id to prevent directory navigation
        if "/" in job_id or "\\" in job_id or ".." in job_id:
            raise StorageSecurityError(f"Invalid job_id: {job_id}")

        job_dir = (self.base_dir / job_id).resolve()
        return self._validate_safe_path(job_dir)

    def get_job_images_dir(self, job_id: str) -> Path:
        """Return and create the images subdirectory for a job."""
        images_dir = self.get_job_dir(job_id) / "images"
        self._validate_safe_path(images_dir)
        images_dir.mkdir(parents=True, exist_ok=True)
        return images_dir

    def get_job_clips_dir(self, job_id: str) -> Path:
        """Return and create the clips subdirectory for a job."""
        clips_dir = self.get_job_dir(job_id) / "clips"
        self._validate_safe_path(clips_dir)
        clips_dir.mkdir(parents=True, exist_ok=True)
        return clips_dir

    def save_image(
        self,
        job_id: str,
        image_bytes: bytes,
        image_id: Optional[str] = None,
    ) -> Path:
        """
        Save processed image bytes with a UUID filename inside the job's images directory.
        """
        images_dir = self.get_job_images_dir(job_id)
        filename = f"{image_id or uuid.uuid4()}.jpg"

        file_path = images_dir / filename
        self._validate_safe_path(file_path)

        with open(file_path, "wb") as f:
            f.write(image_bytes)

        return file_path

    def delete_job(self, job_id: str) -> None:
        """Safely remove a job directory and all its contents."""
        job_dir = self.get_job_dir(job_id)
        if job_dir.exists():
            shutil.rmtree(job_dir, ignore_errors=True)


default_storage = StorageService()
