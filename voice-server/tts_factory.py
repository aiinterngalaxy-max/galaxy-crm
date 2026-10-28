"""Pick the voice engine per agent, with Edge as the automatic fallback.

Krish's blind listening test (28 Oct 2026, phone-quality audio): ElevenLabs sounds best for the English twin,
Cartesia for Karishma's Hindi (ElevenLabs' stock voices come out UK-accented in Hindi).

Env (all optional; defaults keep today's behaviour):
  TWIN_TTS=edge|elevenlabs|cartesia        TWIN_TTS_VOICE=<voice id or Edge voice name>   TWIN_TTS_MODEL=<model>
  KARISHMA_TTS=edge|sarvam|cartesia|elevenlabs  (default: TTS_PROVIDER, then edge)   KARISHMA_TTS_VOICE   KARISHMA_TTS_MODEL
  TTS_FIRST_AUDIO_TIMEOUT_S=3.0   (no first audio in this time -> Edge for the rest of the call)
Rollback = set both to edge and restart the agent.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from collections.abc import AsyncGenerator
from dataclasses import dataclass

import httpx
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame
from pipecat.services.settings import TTSSettings
from pipecat.services.tts_service import TTSService

from edge_tts_service import EdgeTTSService, synthesize_pcm

SAMPLE_RATE = 8000
CHUNK_BYTES = 3200  # 200 ms at 8 kHz / 16-bit
TAG_RE = re.compile(r"\[[a-z ]{2,20}\]")

DEFAULTS = {
    # (engine, agent) -> (voice, model, language)
    ("elevenlabs", "twin"): ("cgSgspJ2msm6clMCkdW9", "eleven_flash_v2_5", "en"),  # Jessica
    ("cartesia", "karishma"): ("4459a9a5-69d6-4680-b970-e13dc51845b6", "sonic-3", "hi"),  # Siya
    ("cartesia", "twin"): ("62ae83ad-4f6a-430b-af41-a9bede9286ca", "sonic-3", "en"),  # Gemma
    ("elevenlabs", "karishma"): ("EXAVITQu4vr4xnSDxMaL", "eleven_flash_v2_5", "hi"),  # Sarah (UK-ish in Hindi; not chosen)
    # Sales-trainee practice calls (trainee_call.py): voices are set per speaker by TraineeTTS; this entry only satisfies _cfg.
    ("elevenlabs", "trainee"): ("cgSgspJ2msm6clMCkdW9", "eleven_flash_v2_5", "en"),
}
TAGS_OK = {"cartesia": True, "elevenlabs": False}  # tags like [laughter]: Cartesia sonic-3 yes; ElevenLabs flash no

_CACHE: dict[tuple[str, str], dict[str, bytes]] = {}  # (engine, voice) -> short phrase -> pcm
_client: httpx.AsyncClient | None = None


def _http() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=4.0))
    return _client


def engine_for(agent: str) -> str:
    if agent == "twin":
        return os.getenv("TWIN_TTS", "edge").lower()
    return os.getenv("KARISHMA_TTS", os.getenv("TTS_PROVIDER", "edge")).lower()


def _cfg(agent: str, engine: str) -> tuple[str, str, str]:
    dv, dm, dl = DEFAULTS[(engine, agent)]
    p = {"twin": "TWIN", "trainee": "TRAINEE"}.get(agent, "KARISHMA")
    return os.getenv(f"{p}_TTS_VOICE", dv), os.getenv(f"{p}_TTS_MODEL", dm), os.getenv(f"{p}_TTS_LANG", dl)


def edge_voice_for(agent: str) -> str:
    if agent == "twin":
        return os.getenv("TWIN_EDGE_VOICE", "en-US-AvaMultilingualNeural")
    return os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural")


async def _stream_vendor(engine: str, text: str, voice: str, model: str, lang: str) -> AsyncGenerator[bytes, None]:
    """Yield 8 kHz mono s16 PCM as it arrives. Raises on HTTP error; caller handles fallback."""
    if engine == "cartesia":
        req = _http().stream(
            "POST", "https://api.cartesia.ai/tts/bytes",
            headers={"X-API-Key": os.environ["CARTESIA_API_KEY"], "Cartesia-Version": "2026-03-01"},
            json={"model_id": model, "transcript": text, "language": lang, "voice": {"mode": "id", "id": voice},
                  "output_format": {"container": "raw", "encoding": "pcm_s16le", "sample_rate": SAMPLE_RATE}},
        )
    elif engine == "elevenlabs":
        req = _http().stream(
            "POST", f"https://api.elevenlabs.io/v1/text-to-speech/{voice}/stream",
            params={"output_format": "pcm_8000"}, headers={"xi-api-key": os.environ["ELEVENLABS_API_KEY"]},
            json={"text": text, "model_id": model},
        )
    else:
        raise ValueError(f"unknown engine {engine}")
    async with req as r:
        if r.status_code != 200:
            raise RuntimeError(f"{engine} HTTP {r.status_code}: {(await r.aread())[:120]!r}")
        carry = b""
        async for ch in r.aiter_bytes(4096):
            buf = carry + ch
            n = len(buf) - (len(buf) % 2)  # keep 16-bit samples whole
            carry = buf[n:]
            if n:
                yield buf[:n]


async def synth_pcm(text: str, agent: str) -> bytes:
    """One-shot 8 kHz PCM in the agent's voice (greeting pre-render, announcements). Falls back to Edge."""
    engine = engine_for(agent)
    if engine in ("cartesia", "elevenlabs"):
        voice, model, lang = _cfg(agent, engine)
        try:
            if not TAGS_OK.get(engine):
                text = TAG_RE.sub("", text).strip()
            async def _all() -> bytes:
                return b"".join([c async for c in _stream_vendor(engine, text, voice, model, lang)])
            pcm = await asyncio.wait_for(_all(), float(os.getenv("TTS_FIRST_AUDIO_TIMEOUT_S", "3.0")) + 4)
            if pcm:
                return pcm
        except Exception as exc:
            logger.warning(f"TTS fallback to edge (one-shot): {exc}")
    return await synthesize_pcm(TAG_RE.sub("", text).strip(), edge_voice_for(agent))


def needs_edge_preroll(agent: str) -> bool:
    return engine_for(agent) in ("edge", "")


async def warm_phrases(agent: str, phrases: list[str]) -> int:
    """Pre-render short acknowledgements in the vendor voice so the first audio of a turn is instant."""
    engine = engine_for(agent)
    if engine not in ("cartesia", "elevenlabs"):
        return 0
    voice = _cfg(agent, engine)[0]
    cache = _CACHE.setdefault((engine, voice), {})
    todo = [p for p in phrases if p not in cache]
    res = await asyncio.gather(*(synth_pcm(p, agent) for p in todo), return_exceptions=True)
    for p, r in zip(todo, res):
        if isinstance(r, bytes) and r:
            cache[p] = r
    return len(cache)


@dataclass
class PhoneTTSSettings(TTSSettings):
    """Settings for PhoneHttpTTSService."""


class PhoneHttpTTSService(TTSService):
    """Streams 8 kHz PCM from Cartesia or ElevenLabs. First failure -> Edge for the rest of the call."""

    Settings = PhoneTTSSettings
    _settings: Settings

    def __init__(self, *, agent: str, engine: str, **kwargs):
        voice, model, lang = _cfg(agent, engine)
        super().__init__(push_start_frame=True, push_stop_frames=True,
                         settings=self.Settings(model=model, voice=voice, language=None), sample_rate=SAMPLE_RATE, **kwargs)
        self._agent, self._engine, self._voice, self._model, self._lang = agent, engine, voice, model, lang
        self._broken = False
        self._edge_voice: str | None = None   # per-speaker Edge fallback voice (set by TraineeTTS); None = edge_voice_for(agent)
        self._cache = _CACHE.setdefault((engine, voice), {})

    def preload(self, text: str, pcm: bytes) -> None:
        self._cache[text.strip()] = pcm

    def can_generate_metrics(self) -> bool:
        return True

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        text = text.strip()
        if not TAGS_OK.get(self._engine):
            text = TAG_RE.sub("", text).strip()
        if not any(ch.isalpha() for ch in text):
            # Pipecat disables a TTS service after 3 contexts in a row with no audio; 20 ms of silence prevents that.
            yield TTSAudioRawFrame(bytes(320), SAMPLE_RATE, 1, context_id=context_id)
            return
        logger.info(f"{self._agent} says: {text!r}")
        cached = self._cache.get(text)
        if cached:
            await self.stop_ttfb_metrics()
            for i in range(0, len(cached), CHUNK_BYTES):
                yield TTSAudioRawFrame(cached[i : i + CHUNK_BYTES], SAMPLE_RATE, 1, context_id=context_id)
            return
        if not self._broken:
            t0 = time.monotonic()
            spoken, started = bytearray(), False
            gen = _stream_vendor(self._engine, text, self._voice, self._model, self._lang)
            try:
                first_timeout = float(os.getenv("TTS_FIRST_AUDIO_TIMEOUT_S", "3.0"))
                while True:
                    try:
                        pcm = await asyncio.wait_for(gen.__anext__(), first_timeout if not started else 10.0)
                    except StopAsyncIteration:
                        break
                    if not started:
                        started = True
                        await self.start_tts_usage_metrics(text)
                        await self.stop_ttfb_metrics()
                        logger.info(f"TTS first audio in {(time.monotonic() - t0) * 1000:.0f} ms ({self._engine})")
                    spoken.extend(pcm)
                    for i in range(0, len(pcm), CHUNK_BYTES):
                        yield TTSAudioRawFrame(pcm[i : i + CHUNK_BYTES], SAMPLE_RATE, 1, context_id=context_id)
                if started:
                    if len(text) <= 40 and len(self._cache) < 500:
                        self._cache[text] = bytes(spoken)
                    return
                raise RuntimeError("no audio returned")
            except Exception as exc:
                if started:
                    logger.warning(f"{self._engine} TTS broke mid-sentence: {exc}")
                    return
                self._broken = True
                logger.warning(f"TTS fallback to edge: {self._engine}: {exc}")
            finally:
                await gen.aclose()
        try:
            pcm = await synthesize_pcm(text, self._edge_voice or edge_voice_for(self._agent))
            await self.stop_ttfb_metrics()
            for i in range(0, len(pcm), CHUNK_BYTES):
                yield TTSAudioRawFrame(pcm[i : i + CHUNK_BYTES], SAMPLE_RATE, 1, context_id=context_id)
        except Exception as exc:
            yield ErrorFrame(error=f"TTS produced no audio (vendor and Edge both failed): {exc}")


def build_tts(agent: str) -> TTSService:
    """agent = 'twin' or 'karishma'."""
    engine = engine_for(agent)
    if engine in ("cartesia", "elevenlabs") and (engine, agent) in DEFAULTS and os.getenv(f"{engine.upper()}_API_KEY"):
        logger.info(f"TTS for {agent}: {engine}")
        return PhoneHttpTTSService(agent=agent, engine=engine)
    if engine == "sarvam" and agent == "karishma":
        from pipecat.services.sarvam.tts import SarvamTTSService

        return SarvamTTSService(api_key=os.environ["SARVAM_API_KEY"], sample_rate=SAMPLE_RATE)
    if engine not in ("edge", ""):
        logger.warning(f"TTS engine {engine!r} for {agent} unavailable (missing key or unknown); using Edge")
    return EdgeTTSService(voice=edge_voice_for(agent), sample_rate=SAMPLE_RATE)
