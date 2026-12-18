from typing import Dict, Optional, Type

from app.config import get_settings
from providers.base import VideoProvider
from providers.deapi import DeapiVideoProvider
from providers.ffmpeg_kenburns import FFmpegKenBurnsProvider, default_kenburns_provider
from providers.kie import KieVideoProvider

_PROVIDER_MAP: Dict[str, Type[VideoProvider]] = {
    "deapi": DeapiVideoProvider,
    "kie": KieVideoProvider,
    "ffmpeg": FFmpegKenBurnsProvider,
}


def get_provider(provider_name: Optional[str] = None) -> VideoProvider:
    """
    Returns an instantiated VideoProvider based on provider_name or VIDEO_PROVIDER in settings.
    """
    settings = get_settings()
    name = (provider_name or settings.VIDEO_PROVIDER).strip().lower()

    if name == "ffmpeg":
        return default_kenburns_provider

    provider_cls = _PROVIDER_MAP.get(name)
    if not provider_cls:
        raise ValueError(
            f"Unknown video provider '{name}'. Allowed providers: {sorted(list(_PROVIDER_MAP.keys()))}"
        )

    return provider_cls()
