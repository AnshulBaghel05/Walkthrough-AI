import contextvars
import json
import logging
import re
import time
from collections import defaultdict
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple
from fastapi import HTTPException, Request, status

# ContextVar for tracing job_id across asynchronous operations
current_job_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("current_job_id", default=None)

# Pattern/replacement pairs to redact API keys, tokens, and secrets from all logs
SECRET_PATTERNS: List[Tuple[re.Pattern[str], str]] = [
    (re.compile(r"sk-dp-[A-Za-z0-9_\-]+", re.IGNORECASE), "[REDACTED]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9_\-\.\|]+", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(Key\s+)(?!(?:is|was|for|not|or|and|to|in|on)\b)[A-Za-z0-9_\-\.]{4,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"([?&](?:token|key|api_key|secret)=)[^&\s]+", re.IGNORECASE), r"\1[REDACTED]"),
    (
        re.compile(
            r"(['\"](?:DEAPI_API_KEY|API_KEY)['\"]\s*:\s*['\"])[^'\"]+(['\"])",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]\2",
    ),
]


def redact_secrets(text: str) -> str:
    """Scrub sensitive API tokens from log messages and error strings."""
    if not text:
        return text
    result = text
    for pattern, replacement in SECRET_PATTERNS:
        result = pattern.sub(replacement, result)
    return result


class StructuredJsonFormatter(logging.Formatter):
    """
    Outputs structured JSON logs correlated with job_id and automatically scrubs secrets.
    """

    def format(self, record: logging.LogRecord) -> str:
        job_id = current_job_id.get() or getattr(record, "job_id", None)
        raw_msg = record.getMessage()
        sanitized_msg = redact_secrets(raw_msg)

        log_data = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": sanitized_msg,
            "job_id": job_id,
        }

        if record.exc_info:
            log_data["exception"] = redact_secrets(self.formatException(record.exc_info))

        return json.dumps(log_data)


def setup_structured_logging():
    """Configures root logger with structured JSON formatting and secret scrubbing."""
    handler = logging.StreamHandler()
    handler.setFormatter(StructuredJsonFormatter())

    root_logger = logging.getLogger()
    # Avoid duplicate handlers on reload
    if not any(isinstance(h, logging.StreamHandler) and isinstance(h.formatter, StructuredJsonFormatter) for h in root_logger.handlers):
        root_logger.handlers = [handler]
        root_logger.setLevel(logging.INFO)


# In-Memory Sliding Window Rate Limiter
class InMemoryRateLimiter:
    """
    Sliding window per-IP rate limiter with stale bucket pruning.
    """

    def __init__(self, max_requests: int = 15, window_seconds: float = 60.0, max_tracked_ips: int = 2000):
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.max_tracked_ips = max_tracked_ips
        self.requests: Dict[str, List[float]] = defaultdict(list)

    def _prune_stale_entries(self, cutoff: float) -> None:
        stale_ips = [ip for ip, timestamps in self.requests.items() if not any(t > cutoff for t in timestamps)]
        for ip in stale_ips:
            del self.requests[ip]

    def is_allowed(self, client_ip: str) -> Tuple[bool, int]:
        now = time.time()
        cutoff = now - self.window_seconds

        if len(self.requests) > self.max_tracked_ips:
            self._prune_stale_entries(cutoff)

        # Clean entries outside window
        valid_timestamps = [t for t in self.requests[client_ip] if t > cutoff]
        if valid_timestamps:
            self.requests[client_ip] = valid_timestamps
        elif client_ip in self.requests:
            del self.requests[client_ip]

        if len(valid_timestamps) >= self.max_requests:
            oldest = valid_timestamps[0]
            retry_after = int(max(1, (oldest + self.window_seconds) - now))
            return False, retry_after

        self.requests[client_ip].append(now)
        return True, 0

    def reset(self):
        """Clears rate limit state (useful in test suites)."""
        self.requests.clear()


default_rate_limiter = InMemoryRateLimiter(max_requests=20, window_seconds=60.0)


async def check_rate_limit(request: Request):
    """FastAPI dependency to enforce per-IP rate limiting on endpoints."""
    # Obtain real IP respecting proxies if available
    forwarded_for = request.headers.get("X-Forwarded-For")
    client_ip = forwarded_for.split(",")[0].strip() if forwarded_for else (request.client.host if request.client else "127.0.0.1")

    allowed, retry_after = default_rate_limiter.is_allowed(client_ip)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Rate limit exceeded: maximum {default_rate_limiter.max_requests} jobs per minute. Please retry after {retry_after} seconds.",
            headers={"Retry-After": str(retry_after)},
        )


async def check_request_size(request: Request, max_size_mb: int = 100):
    """
    FastAPI dependency to verify Content-Length header does not exceed the server threshold.
    """
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            length_bytes = int(content_length)
            max_bytes = max_size_mb * 1024 * 1024
            if length_bytes > max_bytes:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail=f"Payload size ({length_bytes / (1024*1024):.1f}MB) exceeds maximum allowed upload payload of {max_size_mb}MB.",
                )
        except ValueError:
            pass
