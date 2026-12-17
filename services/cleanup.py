import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from sqlalchemy.orm import Session

from app.database import SessionLocal
from app.models import Job
from services.storage import default_storage

logger = logging.getLogger(__name__)


def cleanup_expired_jobs(max_age_hours: int = 24, db: Optional[Session] = None) -> int:
    """
    Deletes jobs and their on-disk storage directories that are older than max_age_hours (default 24h).
    Returns the count of purged jobs.
    """
    own_session = False
    if db is None:
        db = SessionLocal()
        own_session = True

    try:
        cutoff = datetime.now(timezone.utc) - timedelta(hours=max_age_hours)
        expired_jobs = db.query(Job).filter(Job.created_at < cutoff).all()

        count = len(expired_jobs)
        for job in expired_jobs:
            logger.info("Purging expired job storage: %s (created %s)", job.id, job.created_at)
            # Remove files on disk
            default_storage.delete_job(job.id)
            # Remove database record (cascades to images and clips)
            db.delete(job)

        db.commit()
        if count > 0:
            logger.info("Cleanup completed: successfully purged %d expired job(s) older than %d hours.", count, max_age_hours)
        return count
    except Exception as exc:
        db.rollback()
        logger.error("Error during expired jobs cleanup: %s", exc)
        return 0
    finally:
        if own_session:
            db.close()
