"""App video providers proxy."""
from providers import (
    AlibabaVideoProvider,
    FalVideoProvider,
    FFmpegKenBurnsProvider,
    MagicHourVideoProvider,
    ProviderError,
    ReplicateVideoProvider,
    VideoProvider,
    default_kenburns_provider,
    get_provider,
)

__all__ = [
    "VideoProvider",
    "ProviderError",
    "FFmpegKenBurnsProvider",
    "default_kenburns_provider",
    "MagicHourVideoProvider",
    "FalVideoProvider",
    "ReplicateVideoProvider",
    "AlibabaVideoProvider",
    "get_provider",
]
