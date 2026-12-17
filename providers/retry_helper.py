import asyncio
import base64
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Union
import httpx

from providers.base import ProviderError


def image_to_data_uri(image_path: Union[str, Path]) -> str:
    """Reads an image file and converts it into a base64 Data URI."""
    path = Path(image_path)
    with open(path, "rb") as f:
        data = f.read()
    b64 = base64.b64encode(data).decode("utf-8")
    return f"data:image/jpeg;base64,{b64}"


async def request_with_retry(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    provider_name: str,
    max_retries: int = 3,
    base_backoff_s: float = 0.5,
    **kwargs: Any,
) -> httpx.Response:
    """
    Executes an HTTP request with exponential backoff on HTTP 429 and 5xx errors.
    Safely maps failures to ProviderError without leaking secrets.
    """
    last_response: Optional[httpx.Response] = None
    last_error: Optional[Exception] = None

    for attempt in range(max_retries + 1):
        try:
            response = await client.request(method, url, **kwargs)
            if response.status_code in (429, 500, 502, 503, 504) and attempt < max_retries:
                backoff = base_backoff_s * (2 ** attempt)
                await asyncio.sleep(backoff)
                continue

            if response.is_error:
                error_body = response.text[:300]
                raise ProviderError(
                    f"HTTP {response.status_code} error from {url}: {error_body}",
                    provider=provider_name,
                    status_code=response.status_code,
                )

            return response
        except httpx.RequestError as exc:
            last_error = exc
            if attempt < max_retries:
                backoff = base_backoff_s * (2 ** attempt)
                await asyncio.sleep(backoff)
            else:
                raise ProviderError(
                    f"Network error connecting to provider: {type(exc).__name__}",
                    provider=provider_name,
                ) from exc

    if last_response is not None:
        raise ProviderError(
            f"Provider request failed after {max_retries} retries (status {last_response.status_code})",
            provider=provider_name,
            status_code=last_response.status_code,
        )
    raise ProviderError(
        f"Provider request failed: {last_error}",
        provider=provider_name,
    )


async def download_file(
    client: httpx.AsyncClient,
    url: str,
    out_path: Union[str, Path],
    provider_name: str,
) -> Path:
    """Downloads a remote media file to disk with streaming and error safety."""
    dest = Path(out_path).resolve()
    dest.parent.mkdir(parents=True, exist_ok=True)

    response = await request_with_retry(client, "GET", url, provider_name=provider_name)
    with open(dest, "wb") as f:
        f.write(response.content)

    return dest
