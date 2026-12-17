from datetime import datetime
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, ConfigDict, Field


class JobCreateResponse(BaseModel):
    job_id: str


class ImageResponse(BaseModel):
    id: str
    job_id: str
    order_index: int
    path: str
    motion_hint: Optional[str] = None
    preset: Optional[str] = None
    custom_prompt: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class ClipResponse(BaseModel):
    id: str
    job_id: str
    image_id: Optional[str] = None
    status: str
    path: Optional[str] = None
    error: Optional[str] = None
    provider_used: Optional[str] = None
    fallback_used: Optional[str] = None
    remote_request_id: Optional[str] = None
    remote_progress: Optional[float] = None
    remote_result_url: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class JobDetailResponse(BaseModel):
    id: str
    jobId: Optional[str] = None
    status: str
    provider: str
    model: Optional[str] = None
    settings: Optional[Dict[str, Any]] = None
    error: Optional[str] = None
    output_url: Optional[str] = None
    videoUrl: Optional[str] = None
    thumbnailUrl: Optional[str] = None
    clip_urls: List[str] = Field(default_factory=list)
    result_urls: List[str] = Field(default_factory=list)
    created_at: datetime
    images: List[ImageResponse] = Field(default_factory=list)
    per_clip_progress: List[ClipResponse] = Field(default_factory=list)

    model_config = ConfigDict(from_attributes=True)


class ReorderImagesRequest(BaseModel):
    image_ids: List[str] = Field(
        ...,
        description="Complete list of image IDs belonging to this job in the new desired order.",
    )


class ReorderResponse(BaseModel):
    status: str = "reordered"
    images: List[ImageResponse]
