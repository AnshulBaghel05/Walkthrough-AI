import asyncio
import json
import mimetypes
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Deque, Dict, Optional, Union

import httpx

from app.config import get_settings
from providers.base import ProviderError, VideoProvider

KIE_VIDEO_MODEL = "wan/2-7-image-to-video"


class _SlidingRateLimiter:
    def __init__(self, max_reqs: int, window_s: float) -> None:
        self.max_reqs = max(1, int(max_reqs))
        self.window_s = max(1.0, float(window_s))
        self._timestamps: Deque[float] = deque()
        self._lock = asyncio.Lock()

    async def acquire(self) -> None:
        while True:
            wait_s = 0.0
            async with self._lock:
                now = time.monotonic()
                cutoff = now - self.window_s
                while self._timestamps and self._timestamps[0] <= cutoff:
                    self._timestamps.popleft()
                if len(self._timestamps) < self.max_reqs:
                    self._timestamps.append(now)
                    return
                oldest = self._timestamps[0]
                wait_s = max(0.05, (oldest + self.window_s) - now + 0.05)
            await asyncio.sleep(wait_s)


_kie_rate_limiter = _SlidingRateLimiter(max_reqs=20, window_s=10.0)


def _is_credit_error(code: int, message: str) -> bool:
    lower = message.lower()
    return (
        code == 402
        or "insufficient" in lower
        or "credit" in lower
        or "balance" in lower
        or "quota" in lower
    )


class KieVideoProvider(VideoProvider):
    """
    Kie.ai provider supporting:
    - File upload: POST https://kieai.redpandaai.co/api/file-stream-upload
    - Video (wan/2-7-image-to-video): POST /api/v1/jobs/createTask
    - Polling: GET /api/v1/jobs/recordInfo?taskId=...
    Always validates body.code === 200 even on HTTP 200 responses.
    """

    name = "kie"

    def __init__(self) -> None:
        settings = get_settings()
        self.api_key = settings.KIE_API_KEY
        self.base_url = settings.KIE_BASE_URL.rstrip("/")
        self.upload_url = settings.KIE_UPLOAD_URL.rstrip("/")

    def _headers(self) -> Dict[str, str]:
        if not self.api_key:
            raise ProviderError("KIE_API_KEY is not configured.", provider=self.name, status_code=503)
        return {"Authorization": f"Bearer {self.api_key}"}

    async def upload_file(self, image_path: Union[str, Path]) -> str:
        path = Path(image_path)
        if not path.exists():
            raise FileNotFoundError(f"Source image not found: {path}")
        mime, _ = mimetypes.guess_type(path.name)
        mime = mime or "image/jpeg"

        await _kie_rate_limiter.acquire()
        async with httpx.AsyncClient(timeout=60.0) as client:
            with path.open("rb") as fh:
                resp = await client.post(
                    f"{self.upload_url}/api/file-stream-upload",
                    headers=self._headers(),
                    files={"file": (path.name, fh, mime)},
                    data={"uploadPath": "walkthrough-ai/uploads", "fileName": path.name},
                )
        payload = resp.json() if resp.content else {}
        body_code = int(payload.get("code", resp.status_code)) if isinstance(payload, dict) else resp.status_code
        if resp.status_code >= 400 or body_code != 200:
            msg = str(payload.get("msg") or f"Kie file upload failed (HTTP {resp.status_code}, code {body_code}).")
            status = 402 if _is_credit_error(body_code, msg) else (resp.status_code if resp.status_code >= 400 else 502)
            raise ProviderError(msg, provider=self.name, status_code=status)

        data = payload.get("data") or {}
        url = data.get("downloadUrl") or data.get("fileUrl") or data.get("url")
        if not url:
            raise ProviderError("Kie file upload succeeded without returning downloadUrl.", provider=self.name, status_code=502)
        return str(url)

    async def get_status(self, task_id: str) -> Dict[str, Any]:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.get(
                f"{self.base_url}/api/v1/jobs/recordInfo",
                params={"taskId": task_id},
                headers=self._headers(),
            )
        payload = resp.json() if resp.content else {}
        body_code = int(payload.get("code", resp.status_code)) if isinstance(payload, dict) else resp.status_code
        if resp.status_code >= 400 or body_code != 200:
            msg = str(payload.get("msg") or f"Kie status check failed (HTTP {resp.status_code}, code {body_code}).")
            status = 402 if _is_credit_error(body_code, msg) else (resp.status_code if resp.status_code >= 400 else 502)
            raise ProviderError(msg, provider=self.name, status_code=status)

        data = payload.get("data") or {}
        state = str(data.get("state") or "waiting").lower()
        result_url: Optional[str] = None
        raw_result = data.get("resultJson")
        if isinstance(raw_result, str) and raw_result.strip():
            try:
                parsed = json.loads(raw_result)
                urls = parsed.get("resultUrls") or []
                if isinstance(urls, list) and urls:
                    result_url = str(urls[0])
            except Exception:
                pass

        return {
            "task_id": str(data.get("taskId") or task_id),
            "state": state,
            "result_url": result_url,
            "fail_code": data.get("failCode"),
            "fail_msg": data.get("failMsg"),
        }

    async def generate_clip(
        self,
        image_path: Union[str, Path],
        prompt: Optional[str],
        duration_s: float,
        out_path: Union[str, Path],
        index: int = 0,
        **kwargs: Any,
    ) -> Path:
        first_frame_url = await self.upload_file(image_path)
        clamped_duration = max(5, min(15, int(round(duration_s))))
        aspect_ratio = str(kwargs.get("aspect_ratio") or "16:9")
        if aspect_ratio not in {"16:9", "9:16", "1:1", "4:3", "3:4"}:
            aspect_ratio = "16:9"

        progress_cb: Optional[Callable[[str, float], None]] = kwargs.get("progress_callback")
        result_cb: Optional[Callable[[str, str], None]] = kwargs.get("result_callback")

        body: Dict[str, Any] = {
            "model": KIE_VIDEO_MODEL,
            "input": {
                "prompt": (prompt or "Smooth real estate camera push-in; keep the room exactly as photographed.").strip(),
                "negative_prompt": str(kwargs.get("negative_prompt") or "blurry, distorted architecture, added objects"),
                "first_frame_url": first_frame_url,
                "resolution": "720p",
                "duration": clamped_duration,
                "aspect_ratio": aspect_ratio,
                "prompt_extend": False,
                "seed": 42 + index,
            },
        }

        await _kie_rate_limiter.acquire()
        async with httpx.AsyncClient(timeout=45.0) as client:
            create_resp = await client.post(
                f"{self.base_url}/api/v1/jobs/createTask",
                headers={**self._headers(), "Content-Type": "application/json"},
                json=body,
            )
        create_payload = create_resp.json() if create_resp.content else {}
        body_code = int(create_payload.get("code", create_resp.status_code)) if isinstance(create_payload, dict) else create_resp.status_code
        if create_resp.status_code >= 400 or body_code != 200:
            msg = str(create_payload.get("msg") or f"Kie task creation failed (code {body_code}).")
            status = 402 if _is_credit_error(body_code, msg) else (create_resp.status_code if create_resp.status_code >= 400 else 502)
            raise ProviderError(msg, provider=self.name, status_code=status)

        task_id = str((create_payload.get("data") or {}).get("taskId") or "")
        if not task_id:
            raise ProviderError("Kie createTask returned no taskId.", provider=self.name, status_code=502)

        if progress_cb:
            progress_cb(task_id, 5.0)

        deadline = time.monotonic() + float(get_settings().DEAPI_MAX_WAIT_S)
        result_url: Optional[str] = None
        while time.monotonic() < deadline:
            st = await self.get_status(task_id)
            state = st["state"]
            if state == "success":
                result_url = st.get("result_url")
                if progress_cb:
                    progress_cb(task_id, 100.0)
                break
            if state == "fail":
                fail_msg = str(st.get("fail_msg") or "Kie task failed.")
                status = 402 if _is_credit_error(0, fail_msg) else 422
                raise ProviderError(fail_msg, provider=self.name, status_code=status)
            if progress_cb:
                progress_cb(task_id, 50.0 if state == "generating" else 15.0)
            await asyncio.sleep(3.0)

        if not result_url:
            raise ProviderError(f"Kie task {task_id} timed out or returned no video URL.", provider=self.name, status_code=504)

        if result_cb:
            result_cb(task_id, result_url)

        dest = Path(out_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        async with httpx.AsyncClient(timeout=120.0) as client:
            dl = await client.get(result_url)
            dl.raise_for_status()
            dest.write_bytes(dl.content)
        return dest
