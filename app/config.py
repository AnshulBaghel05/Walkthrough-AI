from functools import lru_cache
from typing import Optional
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    VIDEO_PROVIDER: str = "ffmpeg"
    DEAPI_API_KEY: Optional[str] = None
    DEAPI_BASE_URL: str = "https://api.deapi.ai"
    DEAPI_DEFAULT_MODEL: str = "Ltx2_5_22B_Dist_INT8"
    DEAPI_POLL_INTERVAL_S: float = 3.0
    DEAPI_MAX_WAIT_S: float = 360.0
    DEAPI_RATE_LIMIT_MAX_REQS: int = 10
    DEAPI_RATE_LIMIT_WINDOW_S: float = 60.0
    KIE_API_KEY: Optional[str] = None
    KIE_BASE_URL: str = "https://api.kie.ai"
    KIE_UPLOAD_URL: str = "https://kieai.redpandaai.co"
    KIE_RATE_LIMIT_MAX_REQS: int = 20
    KIE_RATE_LIMIT_WINDOW_S: float = 10.0
    MAX_UPLOAD_MB: int = 25
    MAX_IMAGES: int = 50
    STORAGE_DIR: str = "storage"
    DATABASE_URL: str = "sqlite:///./walkthrough.db"
    MAX_PROVIDER_CLIPS_PER_DAY: int = 1000

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()
