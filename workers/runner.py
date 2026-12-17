import asyncio
from typing import Optional
from fastapi import BackgroundTasks
from sqlalchemy.orm import Session

from app.database import SessionLocal
from app.models import Job, JobStatus
from services.pipeline import run_pipeline_for_job


def recover_stuck_jobs(db: Optional[Session] = None) -> int:
    """
    On app startup, identifies any jobs left in 'processing' status from a prior
    server crash or restart, and marks them as 'failed' with a descriptive explanation.
    """
    own_session = False
    if db is None:
        db = SessionLocal()
        own_session = True

    try:
        stuck_jobs = db.query(Job).filter(Job.status == JobStatus.PROCESSING.value).all()
        for job in stuck_jobs:
            job.status = JobStatus.FAILED.value
            job.error = "Job aborted: Server was restarted while processing was underway (crash recovery)."
        db.commit()
        return len(stuck_jobs)
    finally:
        if own_session:
            db.close()


def enqueue_job_task(background_tasks: BackgroundTasks, job_id: str) -> None:
    """
    Enqueues a job for background execution using FastAPI's BackgroundTasks.
    """
    background_tasks.add_task(run_pipeline_for_job, job_id)
