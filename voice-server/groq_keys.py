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
import json
import os
import time

import httpx
from loguru import logger

# Tried in order when every key is rate-limited on the requested model (chat completions only).
FALLBACK_MODELS = [m.strip() for m in os.getenv("GROQ_FALLBACK_MODELS", "openai/gpt-oss-20b,qwen/qwen3.8-27b").split(",") if m.strip()]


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
        self._model_parked: dict[str, list[float]] = {}

    def _pick(self) -> int:
        now = time.monotonic()
        for _ in range(len(self._keys)):
            i = next(self._next)
            if self._parked_until[i] <= now:
                return i
        # Everything parked: use whichever frees up first.
        return min(range(len(self._keys)), key=lambda i: self._parked_until[i])

    async def _try_keys(self, request: httpx.Request, parked: list[float], label: str) -> httpx.Response:
        response = None
        for _ in range(len(self._keys)):
            now = time.monotonic()
            order = [i for i in range(len(self._keys)) if parked[i] <= now]
            if not order:
                break
            i = order[next(self._next) % len(order)]
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
            if response.status_code != 429:
                return response
            try:
                wait = float(response.headers.get("retry-after", "20"))
            except ValueError:
                wait = 20.0
            parked[i] = time.monotonic() + min(max(wait, 1.0), 120.0)
            await response.aclose()
            logger.warning(f"Groq key #{i + 1} rate-limited on {label}, parked {wait:.0f}s — retrying on the next key")
        return response

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()  # buffer the body (multipart audio too) so it can be replayed
        response = None
        is_chat = str(request.url.path).endswith("/chat/completions")
        # all keys already parked for this model: do not burn seconds on ten more 429s, go straight to the fallback model
        skip_primary = bool(FALLBACK_MODELS) and is_chat and min(self._parked_until) > time.monotonic()
        for _ in range(0 if skip_primary else len(self._keys)):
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
        # Every key is rate-limited for this model. Groq meters per MODEL, so the same keys still have quota on other models:
        # on 7 Oct 2026 the twin said "Sorry, I lost that one" twice and Krish hung up while gpt-oss-120b was drained on all 10 keys.
        if (response is not None or skip_primary) and is_chat and FALLBACK_MODELS:
            try:
                body = json.loads(request.content)
            except Exception:
                body = None
            if body is None:
                if response is None:
                    i = self._pick()
                    request.headers["Authorization"] = f"Bearer {self._keys[i]}"
                    return await self._inner.handle_async_request(request)
                return response
            for model in FALLBACK_MODELS:
                if model == body.get("model"):
                    continue
                b2 = {k: v for k, v in body.items() if k not in ("reasoning_effort", "reasoning_format", "include_reasoning")}
                b2["model"] = model
                raw = json.dumps(b2).encode()
                headers = {k: v for k, v in request.headers.items() if k.lower() not in ("content-length", "authorization")}
                headers["content-length"] = str(len(raw))
                req2 = httpx.Request(request.method, request.url, headers=headers, content=raw)
                parked = self._model_parked.setdefault(model, [0.0] * len(self._keys))
                r2 = await self._try_keys(req2, parked, model)
                if r2 is not None and r2.status_code < 400:
                    logger.warning(f"Groq: primary model rate-limited on all keys; answered with fallback model {model} (status {r2.status_code})")
                    return r2
                if r2 is not None:
                    await r2.aclose()
        if response is None:   # skipped the primary and every fallback was limited too: one last try on the primary
            i = self._pick()
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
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
