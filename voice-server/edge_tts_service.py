"""Free Hindi + English text-to-speech via Microsoft Edge's neural voices.

hi-IN-SwaraNeural (female) reads Devanagari Hindi and Latin-script English
words in the same sentence naturally, which is exactly how the team talks
("आज site पर wiring का काम हुआ"). No API key, no account.

Caveat worth knowing: this is the endpoint the Edge browser's Read Aloud uses
(via the `edge-tts` library), not a contracted API — it's free and has been
stable for years, but Microsoft could change it. If that ever happens, set
TTS_PROVIDER=sarvam (paid, Indian voices) in .env; bot.py switches over.
"""

from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path
from collections.abc import AsyncGenerator
from dataclasses import dataclass

import edge_tts
import miniaudio
import numpy as np
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame
from pipecat.services.settings import TTSSettings
from pipecat.services.tts_service import TTSService

CHUNK_BYTES = 3200  # 200 ms at 8 kHz / 16-bit

# Line played when every TTS engine fails (network blip), so the caller hears
# something and the call survives. Rendered once while the network is up and
# kept on disk, because it must work exactly when the network does not.
OFFLINE_TEXT = {"hi": "नेटवर्क थोड़ा धीमा है, एक पल रुकिए।", "en": "The network is a bit shaky, one moment please."}
_OFFLINE_DIR = Path(os.getenv("DATA_DIR", "/data"))
_OFFLINE: dict[str, bytes] = {}


def _offline_path(kind: str, sample_rate: int) -> Path:
    return _OFFLINE_DIR / f"offline_line_{kind}_{sample_rate}.pcm"


async def ensure_offline_lines(voice: str = "hi-IN-SwaraNeural", sample_rate: int = 8000) -> None:
    """Load the offline lines from disk; render and save any that are missing."""
    for kind, text in OFFLINE_TEXT.items():
        path = _offline_path(kind, sample_rate)
        key = f"{kind}{sample_rate}"
        if key in _OFFLINE:
            continue
        try:
            if path.exists() and path.stat().st_size > 1000:
                _OFFLINE[key] = path.read_bytes()
                continue
            pcm = await synthesize_pcm(text, voice if kind == "hi" else "en-IN-NeerjaNeural", sample_rate=sample_rate)
            if pcm:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(pcm)
                _OFFLINE[key] = pcm
        except Exception as exc:
            logger.warning(f"Offline line ({kind}) not prepared: {exc}")


def offline_line(text: str, sample_rate: int) -> bytes | None:
    kind = "hi" if any("ऀ" <= ch <= "ॿ" for ch in text) else "en"
    return _OFFLINE.get(f"{kind}{sample_rate}") or _OFFLINE.get(f"hi{sample_rate}") or _OFFLINE.get(f"en{sample_rate}")


@dataclass
class EdgeTTSSettings(TTSSettings):
    """Settings for EdgeTTSService."""


async def synthesize_pcm(text: str, voice: str = "hi-IN-SwaraNeural", rate: str = "+0%", sample_rate: int = 8000) -> bytes:
    """One-shot synthesis to raw PCM — used to pre-render the greeting while the phone rings."""
    mp3 = bytearray()
    async for chunk in edge_tts.Communicate(text, voice, rate=rate).stream():
        if chunk["type"] == "audio":
            mp3.extend(chunk["data"])
    if not mp3:
        return b""
    decoded = await asyncio.to_thread(
        miniaudio.decode, bytes(mp3), output_format=miniaudio.SampleFormat.SIGNED16, nchannels=1, sample_rate=sample_rate
    )
    return decoded.samples.tobytes()


# voice → {text: pcm}. Shared across calls for the life of the process.
_PHRASE_CACHE: dict[str, dict[str, bytes]] = {}

# Karishma opens every reply with one of these (see prompts.py) so the first
# audio of each turn is already rendered — the ~1 s Edge synthesis delay then
# only applies to the rest of the sentence, which is generated while the
# acknowledgement plays.
ACKS = {
    "hi-IN-SwaraNeural": ["जी।", "ठीक है।", "अच्छा।", "समझ गई।", "नोट कर लिया।", "बहुत बढ़िया।", "जी, बताइए।", "जी, समझ गई।",
                          "Okay.", "Got it.", "Noted.", "Great.", "Alright."],
}


async def warm_phrase_cache(voice: str = "hi-IN-SwaraNeural", sample_rate: int = 8000) -> int:
    cache = _PHRASE_CACHE.setdefault(voice, {})
    todo = [p for p in ACKS.get(voice, []) if p not in cache]
    results = await asyncio.gather(*(synthesize_pcm(p, voice, sample_rate=sample_rate) for p in todo), return_exceptions=True)
    for p, r in zip(todo, results):
        if isinstance(r, bytes) and r:
            cache[p] = r
    await ensure_offline_lines(voice, sample_rate)
    return len(cache)


class EdgeTTSService(TTSService):
    Settings = EdgeTTSSettings
    _settings: Settings

    def __init__(self, *, voice: str = "hi-IN-SwaraNeural", rate: str = "+0%", sample_rate: int = 8000, **kwargs):
        settings = self.Settings(model=None, voice=voice, language=None)
        super().__init__(
            push_start_frame=True,
            push_stop_frames=True,
            settings=settings,
            sample_rate=sample_rate,
            **kwargs,
        )
        self._rate = rate
        self._out_rate = sample_rate
        self._cache = _PHRASE_CACHE.setdefault(voice, {})

    def preload(self, text: str, pcm: bytes) -> None:
        """Serve `text` from already-synthesized audio (the greeting, rendered while ringing)."""
        self._cache[text.strip()] = pcm

    def can_generate_metrics(self) -> bool:
        return True

    async def _synthesize_mp3(self, text: str) -> bytes:
        comm = edge_tts.Communicate(text, self._settings.voice, rate=self._rate)
        mp3 = bytearray()
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                mp3.extend(chunk["data"])
        return bytes(mp3)

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        text = text.strip()
        if not any(ch.isalpha() for ch in text):
            # "...", "।" — nothing to say, but emit 20 ms of silence: Pipecat
            # permanently disables a TTS service after 3 contexts in a row with
            # no audio, which would leave Karishma mute for the rest of the call.
            yield TTSAudioRawFrame(bytes(320), self._out_rate, 1, context_id=context_id)
            return
        logger.info(f"Karishma says: {text!r}")
        cached = self._cache.get(text)
        if cached:
            await self.stop_ttfb_metrics()
            for i in range(0, len(cached), CHUNK_BYTES):
                yield TTSAudioRawFrame(cached[i : i + CHUNK_BYTES], self._out_rate, 1, context_id=context_id)
            return
        t0 = time.monotonic()
        spoken = bytearray()
        # Stream: Edge sends MP3 in chunks (first after ~0.6 s, whole sentence
        # after ~1-1.7 s). Decode what has arrived so far and play it, instead
        # of waiting for the complete sentence.
        for attempt in range(3):
            emitted_any = False
            try:
                async for pcm in self._stream_pcm(text):
                    if not emitted_any:
                        emitted_any = True
                        await self.start_tts_usage_metrics(text)
                        await self.stop_ttfb_metrics()
                        logger.info(f"TTS first audio in {(time.monotonic() - t0) * 1000:.0f} ms")
                    spoken.extend(pcm)
                    for i in range(0, len(pcm), CHUNK_BYTES):
                        yield TTSAudioRawFrame(pcm[i : i + CHUNK_BYTES], self._out_rate, 1, context_id=context_id)
                if emitted_any:
                    # Short phrases recur constantly ("ठीक है।", "नोट कर लिया।") —
                    # keep them so the next time they play instantly.
                    if len(text) <= 40 and len(self._cache) < 500:
                        self._cache[text] = bytes(spoken)
                    return
            except Exception as exc:
                if emitted_any:
                    logger.warning(f"Edge TTS stream broke mid-sentence: {exc}")
                    return
                logger.warning(f"Edge TTS attempt {attempt + 1} failed: {exc}")
            await asyncio.sleep(0.3 * (attempt + 1))
        fallback = offline_line(text, self._out_rate)
        if fallback:
            logger.warning("TTS failed on every try; playing the offline fallback line")
            for i in range(0, len(fallback), CHUNK_BYTES):
                yield TTSAudioRawFrame(fallback[i : i + CHUNK_BYTES], self._out_rate, 1, context_id=context_id)
            return
        yield ErrorFrame(error="Edge TTS produced no audio")

    async def _stream_pcm(self, text: str) -> AsyncGenerator[bytes, None]:
        """Yield 8 kHz PCM as the MP3 arrives.

        Each time a few KB more MP3 has arrived, the whole prefix is decoded at
        its native 24 kHz (cheap: a sentence is ~50 KB) and only the new samples
        are passed on. The last MP3 frame of a prefix is held back, since
        a frame cut off mid-download decodes differently once it's complete.
        """
        mp3 = bytearray()
        sent = 0  # 24 kHz samples already passed on
        hold = 1152
        down = _Downsample3()
        last_decode_len = 0
        comm = edge_tts.Communicate(text, self._settings.voice, rate=self._rate)
        async for chunk in comm.stream():
            if chunk["type"] != "audio":
                continue
            mp3.extend(chunk["data"])
            if len(mp3) - last_decode_len < 1200:
                continue
            last_decode_len = len(mp3)
            samples = await asyncio.to_thread(_decode24k, bytes(mp3))
            ready = len(samples) - hold
            if ready > sent:
                yield down.process(samples[sent:ready])
                sent = ready
        if mp3:
            samples = await asyncio.to_thread(_decode24k, bytes(mp3))
            if len(samples) > sent:
                yield down.process(samples[sent:], final=True)


def _decode24k(mp3: bytes) -> np.ndarray:
    try:
        d = miniaudio.decode(mp3, output_format=miniaudio.SampleFormat.SIGNED16, nchannels=1, sample_rate=24000)
    except miniaudio.DecodeError:
        return np.zeros(0, dtype=np.int16)
    return np.frombuffer(d.samples.tobytes(), dtype=np.int16)


class _Downsample3:
    """24 kHz → 8 kHz, streaming: low-pass FIR (cutoff 3.4 kHz, the phone
    band) then keep every 3rd sample. Carries filter history between chunks so
    chunk boundaries don't click."""

    TAPS = 63

    def __init__(self):
        n = np.arange(self.TAPS) - (self.TAPS - 1) / 2
        h = np.sinc(2 * 3400 / 24000 * n) * np.hamming(self.TAPS)
        self.h = (h / h.sum()).astype(np.float32)
        self.hist = np.zeros(self.TAPS - 1, dtype=np.float32)
        self.phase = 0

    def process(self, x: np.ndarray, final: bool = False) -> bytes:
        buf = np.concatenate([self.hist, x.astype(np.float32)])
        y = np.convolve(buf, self.h, mode="valid")  # one output per input sample
        self.hist = buf[-(self.TAPS - 1):]
        out = y[self.phase :: 3]
        self.phase = (self.phase - len(y)) % 3
        return np.clip(np.round(out), -32768, 32767).astype(np.int16).tobytes()
