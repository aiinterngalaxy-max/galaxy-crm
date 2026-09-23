"""Spread Groq requests across several API keys.

Groq's free tier allows 8,000 tokens/minute per key per model. One Karishma
turn sends ~2-3k tokens (script + conversation so far), so a single key runs
dry after about three turns of a live call and she'd go silent on a 429.
This transport rotates keys per request and, on a 429, parks that key for the
Retry-After period and replays the request on the next one.

Keys come from GROQ_API_KEYS (comma-separated) or fall back to GROQ_API_KEY.
"""

from __future__ import annotations

import itertools
import os
import time

import httpx
from loguru import logger


def load_keys() -> list[str]:
    keys = [k.strip() for k in os.getenv("GROQ_API_KEYS", "").split(",") if k.strip()]
    if not keys and os.getenv("GROQ_API_KEY"):
        keys = [os.environ["GROQ_API_KEY"]]
    if not keys:
        raise RuntimeError("Set GROQ_API_KEYS (comma-separated) or GROQ_API_KEY")
    return keys


class RotatingKeyTransport(httpx.AsyncBaseTransport):
    def __init__(self, keys: list[str]):
        self._keys = keys
        self._next = itertools.cycle(range(len(keys)))
        self._parked_until = [0.0] * len(keys)
        self._inner = httpx.AsyncHTTPTransport(retries=1)

    def _pick(self) -> int:
        now = time.monotonic()
        for _ in range(len(self._keys)):
            i = next(self._next)
            if self._parked_until[i] <= now:
                return i
        # Everything parked: use whichever frees up first.
        return min(range(len(self._keys)), key=lambda i: self._parked_until[i])

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()  # buffer the body (multipart audio too) so it can be replayed
        for _ in range(len(self._keys)):
            i = self._pick()
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
            if response.status_code != 429:
                return response
            try:
                wait = float(response.headers.get("retry-after", "20"))
            except ValueError:
                wait = 20.0
            self._parked_until[i] = time.monotonic() + min(max(wait, 1.0), 120.0)
            await response.aclose()
            logger.warning(f"Groq key #{i + 1} rate-limited, parked {wait:.0f}s — retrying on the next key")
        return response

    async def aclose(self) -> None:
        await self._inner.aclose()


_client: httpx.AsyncClient | None = None


def groq_http_client() -> httpx.AsyncClient:
    """One shared client for all Groq traffic (LLM, STT, report, coverage check)."""
    global _client
    if _client is None:
        _client = httpx.AsyncClient(
            transport=RotatingKeyTransport(load_keys()),
            timeout=httpx.Timeout(30.0, connect=5.0),
        )
    return _client
