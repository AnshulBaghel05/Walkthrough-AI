import enum
import uuid
from datetime import datetime, timezone
from sqlalchemy import Column, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import relationship

from app.database import Base


class JobStatus(str, enum.Enum):
    QUEUED = "queued"
    PROCESSING = "processing"
    COMPLETED = "completed"
    FAILED = "failed"


class ClipStatus(str, enum.Enum):
    QUEUED = "queued"
    GENERATING = "generating"
    COMPLETED = "completed"
    FAILED = "failed"


class Job(Base):
    __tablename__ = "jobs"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    status = Column(String(32), default=JobStatus.QUEUED.value, nullable=False, index=True)
    provider = Column(String(64), nullable=False)
    model = Column(String(128), nullable=True)
    settings_json = Column(Text, nullable=True)
    error = Column(Text, nullable=True)
    output_path = Column(Text, nullable=True)
    created_at = Column(
        DateTime(timezone=True),
        default=lambda: datetime.now(timezone.utc),
        nullable=False,
    )

    images = relationship(
        "Image",
        back_populates="job",
        order_by="Image.order_index",
        cascade="all, delete-orphan",
    )
    clips = relationship(
        "Clip",
        back_populates="job",
        cascade="all, delete-orphan",
    )


class Image(Base):
    __tablename__ = "images"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    job_id = Column(String(36), ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True)
    order_index = Column(Integer, nullable=False, default=0)
    path = Column(Text, nullable=False)
    motion_hint = Column(String(64), nullable=True)
    preset = Column(String(64), nullable=True)
    custom_prompt = Column(Text, nullable=True)

    job = relationship("Job", back_populates="images")
    clips = relationship("Clip", back_populates="image", cascade="all, delete-orphan")


class Clip(Base):
    __tablename__ = "clips"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    job_id = Column(String(36), ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True)
    image_id = Column(String(36), ForeignKey("images.id", ondelete="CASCADE"), nullable=True, index=True)
    status = Column(String(32), default=ClipStatus.QUEUED.value, nullable=False)
    path = Column(Text, nullable=True)
    error = Column(Text, nullable=True)
    provider_used = Column(String(64), nullable=True)
    fallback_used = Column(String(64), nullable=True)
    remote_request_id = Column(String(64), nullable=True)
    remote_progress = Column(Float, nullable=True)
    remote_result_url = Column(Text, nullable=True)

    job = relationship("Job", back_populates="clips")
    image = relationship("Image", back_populates="clips")
