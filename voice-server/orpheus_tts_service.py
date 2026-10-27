"""Groq Orpheus text-to-speech for Krish's voice twin: first audio in about 0.3 s where Edge takes 1.4-6 s per sentence.

Behaves exactly like EdgeTTSService (same pipecat service API), and falls back to Edge for the sentence when Orpheus is not usable:
the model needs the Groq org admin to accept its terms once (model_terms_required), Devanagari text is not English, or any request fails.
orpheus_ready() probes once and caches the answer, so a call never waits on a model that is not enabled.
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import time
import urllib.error
import urllib.request
import wave
from collections.abc import AsyncGenerator

import numpy as np
from loguru import logger

from edge_tts_service import EdgeTTSService, _Downsample3
from groq_keys import load_keys

MODEL = os.getenv("TWIN_ORPHEUS_MODEL", "canopylabs/orpheus-v1-english")
VOICE = os.getenv("TWIN_ORPHEUS_VOICE", "hannah")
MAX_CHARS = 190          # Groq limits one Orpheus request to about 200 characters
_state = {"ok": None, "at": 0.0}
_bad: dict[int, float] = {}       # key index -> time until which it is skipped (terms not accepted on that org, or rate-limited)
_next = [0]


def _request_any(text: str) -> bytes:
    """Try the Groq keys in rotation: a key whose org has not accepted the Orpheus terms (400) is skipped for 10 minutes, a rate-limited key
    (429) for 20 seconds. Raises only when no key can serve the request."""
    keys = load_keys()
    last: Exception | None = None
    for _ in range(len(keys)):
        i = _next[0] % len(keys)
        _next[0] += 1
        if _bad.get(i, 0) > time.time():
            continue
        try:
            return _request(text, keys[i])
        except urllib.error.HTTPError as exc:
            _bad[i] = time.time() + (600 if exc.code in (400, 403) else 20)
            last = exc
        except Exception as exc:       # network blip: try the next key, do not park this one
            last = exc
    raise last or RuntimeError("no Groq key is enabled for Orpheus")


def _request(text: str, key: str) -> bytes:
    body = json.dumps({"model": MODEL, "voice": VOICE, "input": text, "response_format": "wav"}).encode()
    req = urllib.request.Request("https://api.groq.com/openai/v1/audio/speech", data=body,
                                 headers={"Authorization": "Bearer " + key, "Content-Type": "application/json", "User-Agent": "galaxy-voice/1.0"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.read()


def orpheus_ready() -> bool:
    """True once a tiny request succeeds. Failures are retried after 60 s (so a terms click is picked up quickly), successes kept 10 min."""
    now = time.time()
    if _state["ok"] is not None and now - _state["at"] < (600 if _state["ok"] else 60):
        return _state["ok"]
    try:
        _request_any("Hi.")
        _state.update(ok=True, at=now)
        logger.info("Orpheus TTS is available - the twin will use it")
    except urllib.error.HTTPError as exc:
        why = exc.read()[:160].decode("utf-8", "replace") if hasattr(exc, "read") else str(exc)
        logger.info(f"Orpheus TTS not usable ({exc.code}): {why}")
        _state.update(ok=False, at=now)
    except Exception as exc:
        logger.info(f"Orpheus TTS probe failed: {exc}")
        _state.update(ok=False, at=now)
    return _state["ok"]


def _pieces(text: str) -> list[str]:
    out, cur = [], ""
    for part in re.split(r"(?<=[.!?,;:])\s+", text.strip()):
        if len(cur) + len(part) + 1 <= MAX_CHARS:
            cur = f"{cur} {part}".strip()
        else:
            if cur:
                out.append(cur)
            while len(part) > MAX_CHARS:
                out.append(part[:MAX_CHARS])
                part = part[MAX_CHARS:]
            cur = part
    if cur:
        out.append(cur)
    return out


def _wav_to_8k(wav_bytes: bytes) -> bytes:
    with wave.open(io.BytesIO(wav_bytes)) as w:
        sr, ch, raw = w.getframerate(), w.getnchannels(), w.readframes(w.getnframes())
    x = np.frombuffer(raw, dtype=np.int16)
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1).astype(np.int16)
    if sr == 24000:
        return _Downsample3().process(x, final=True)
    # generic path (other sample rates): linear resample
    n = int(len(x) * 8000 / sr)
    y = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x.astype(np.float32))
    return np.clip(np.round(y), -32768, 32767).astype(np.int16).tobytes()


class OrpheusTTSService(EdgeTTSService):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._cache = {}   # Edge's pre-rendered openers are another voice; Orpheus is fast enough without them

    async def _stream_pcm(self, text: str) -> AsyncGenerator[bytes, None]:
        if re.search(r"[ऀ-ॿ]", text) or not _state["ok"]:
            async for pcm in super()._stream_pcm(text):
                yield pcm
            return
        got = False
        try:
            for piece in _pieces(text):
                wav = await asyncio.to_thread(_request_any, piece)
                pcm = await asyncio.to_thread(_wav_to_8k, wav)
                got = True
                yield pcm
            return
        except Exception as exc:
            logger.warning(f"Orpheus failed ({exc}); using Edge for this sentence")
            _state.update(ok=False, at=time.time())
            if got:
                return
        async for pcm in super()._stream_pcm(text):
            yield pcm
