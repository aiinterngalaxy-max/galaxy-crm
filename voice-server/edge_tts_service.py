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
from collections.abc import AsyncGenerator
from dataclasses import dataclass

import edge_tts
import miniaudio
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame
from pipecat.services.settings import TTSSettings
from pipecat.services.tts_service import TTSService

CHUNK_BYTES = 3200  # 200 ms at 8 kHz / 16-bit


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
        logger.info(f"Karishma says: {text!r}")
        if not text:
            return
        mp3 = b""
        for attempt in range(3):
            try:
                mp3 = await self._synthesize_mp3(text)
                if mp3:
                    break
            except Exception as exc:
                logger.warning(f"Edge TTS attempt {attempt + 1} failed: {exc}")
                await asyncio.sleep(0.3 * (attempt + 1))
        if not mp3:
            yield ErrorFrame(error="Edge TTS produced no audio")
            return

        await self.start_tts_usage_metrics(text)
        decoded = await asyncio.to_thread(
            miniaudio.decode,
            mp3,
            output_format=miniaudio.SampleFormat.SIGNED16,
            nchannels=1,
            sample_rate=self._out_rate,
        )
        pcm = decoded.samples.tobytes()
        await self.stop_ttfb_metrics()
        for i in range(0, len(pcm), CHUNK_BYTES):
            yield TTSAudioRawFrame(pcm[i : i + CHUNK_BYTES], self._out_rate, 1, context_id=context_id)
