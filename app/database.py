from typing import Generator
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import declarative_base, sessionmaker, Session

from app.config import get_settings

settings = get_settings()

# Connect args specific to SQLite for multithreading in FastAPI
connect_args = {"check_same_thread": False} if settings.DATABASE_URL.startswith("sqlite") else {}

engine = create_engine(
    settings.DATABASE_URL,
    connect_args=connect_args,
)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def _ensure_additive_columns() -> None:
    """Safely adds new columns to existing SQLite tables without destroying existing records."""
    inspector = inspect(engine)
    existing_tables = set(inspector.get_table_names())
    migrations = {
        "jobs": [
            ("model", "VARCHAR(128)"),
            ("settings_json", "TEXT"),
        ],
        "images": [
            ("preset", "VARCHAR(64)"),
            ("custom_prompt", "TEXT"),
        ],
        "clips": [
            ("remote_request_id", "VARCHAR(64)"),
            ("remote_progress", "FLOAT"),
            ("remote_result_url", "TEXT"),
        ],
    }

    with engine.begin() as conn:
        for table_name, cols in migrations.items():
            if table_name not in existing_tables:
                continue
            current_cols = {c["name"] for c in inspector.get_columns(table_name)}
            for col_name, col_type in cols:
                if col_name not in current_cols:
                    conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_type}"))


def init_db() -> None:
    """Create all database tables automatically and apply safe additive column migrations."""
    Base.metadata.create_all(bind=engine)
    _ensure_additive_columns()


def get_db() -> Generator[Session, None, None]:
    """FastAPI dependency that yields a database session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
