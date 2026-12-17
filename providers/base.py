import re
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Optional, Union


class ProviderError(RuntimeError):
    """
    Raised when a video generation provider encounters an error.
    Automatically scrubs sensitive credentials to avoid leaking API tokens or keys.
    """

    def __init__(self, message: str, provider: str = "unknown", status_code: Optional[int] = None):
        sanitized = self._sanitize(message)
        super().__init__(f"[{provider}] {sanitized}")
        self.provider = provider
        self.status_code = status_code

    @staticmethod
    def _sanitize(text: str) -> str:
        scrubbed = re.sub(r"sk-dp-[A-Za-z0-9_\-]+", "[REDACTED]", text, flags=re.IGNORECASE)
        scrubbed = re.sub(r"(Bearer\s+)[A-Za-z0-9_\-\.\|]+", r"\1[REDACTED]", scrubbed, flags=re.IGNORECASE)
        scrubbed = re.sub(
            r"(Key\s+)(?!(?:is|was|for|not|or|and|to|in|on)\b)[A-Za-z0-9_\-\.]{4,}",
            r"\1[REDACTED]",
            scrubbed,
            flags=re.IGNORECASE,
        )
        scrubbed = re.sub(r"([?&](?:token|key|api_key|secret)=)[^&]+", r"\1[REDACTED]", scrubbed, flags=re.IGNORECASE)
        scrubbed = re.sub(
            r"(['\"]DEAPI_API_KEY['\"]\s*:\s*['\"])[^'\"]+(['\"])",
            r"\1[REDACTED]\2",
            scrubbed,
            flags=re.IGNORECASE,
        )
        return scrubbed


class VideoProvider(ABC):
    """Abstract base class for all Walkthrough AI video generation providers."""

    name: str

    @abstractmethod
    async def generate_clip(
        self,
        image_path: Union[str, Path],
        prompt: Optional[str],
        duration_s: float,
        out_path: Union[str, Path],
        index: int = 0,
        **kwargs: Any,
    ) -> Path:
        """
        Generates a video clip from a still image.

        :param image_path: Path to source image file on disk.
        :param prompt: Optional text or motion guidance prompt.
        :param duration_s: Desired clip duration in seconds.
        :param out_path: Destination path for the generated MP4 clip.
        :param index: Order index of this clip (used for alternating camera motions).
        :return: Path to the generated clip.
        """
        pass
