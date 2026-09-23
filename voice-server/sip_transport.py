"""Pipecat transport over one SipCall's audio (see sip_phone.py).

Input: 20 ms PCM frames from the phone line → InputAudioRawFrame.
Output: bot audio → the call's tx buffer, paced so no more than ~80 ms is
queued ahead of the line. That keeps barge-in snappy: when the employee
interrupts, Pipecat stops sending and at most 80 ms of stale audio plays out.
"""

from __future__ import annotations

import asyncio
import os

from loguru import logger

from pipecat.frames.frames import (
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    OutputAudioRawFrame,
    StartFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.transports.base_input import BaseInputTransport
from pipecat.transports.base_output import BaseOutputTransport
from pipecat.transports.base_transport import BaseTransport, TransportParams

from sip_phone import SAMPLE_RATE, CallAudio

MAX_TX_AHEAD_MS = 80


class SipInputTransport(BaseInputTransport):
    def __init__(self, audio: CallAudio, params: TransportParams):
        super().__init__(params)
        self._audio = audio
        self._reader: asyncio.Task | None = None

    async def start(self, frame: StartFrame):
        await super().start(frame)
        if not self._reader:
            self._reader = self.create_task(self._read_loop())
        await self.set_transport_ready(frame)

    async def _read_loop(self):
        import audioop, time as _t
        n, peak, t0 = 0, 0, _t.monotonic()
        while True:
            data = await self._audio.rx_queue.get()
            n += 1
            peak = max(peak, audioop.rms(data, 2))
            if n % 250 == 0 and os.getenv("AUDIO_DEBUG"):
                logger.info(f"{self}: {n} frames in, peak rms {peak}, {_t.monotonic() - t0:.1f}s")
                peak = 0
            await self.push_audio_frame(
                InputAudioRawFrame(audio=data, sample_rate=SAMPLE_RATE, num_channels=1)
            )

    async def _stop_reader(self):
        if self._reader:
            await self.cancel_task(self._reader)
            self._reader = None

    async def stop(self, frame):
        await super().stop(frame)
        await self._stop_reader()

    async def cancel(self, frame):
        await super().cancel(frame)
        await self._stop_reader()


class SipOutputTransport(BaseOutputTransport):
    def __init__(self, audio: CallAudio, params: TransportParams):
        super().__init__(params)
        self._audio = audio

    async def start(self, frame: StartFrame):
        await super().start(frame)
        await self.set_transport_ready(frame)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        if isinstance(frame, InterruptionFrame):
            self._audio.clear_tx()
        await super().process_frame(frame, direction)

    async def write_audio_frame(self, frame: OutputAudioRawFrame) -> bool:
        self._audio.push_tx(frame.audio)
        while self._audio.tx_buffered_ms() > MAX_TX_AHEAD_MS:
            await asyncio.sleep(0.01)
        return True


class SipTransport(BaseTransport):
    def __init__(self, audio: CallAudio, params: TransportParams):
        super().__init__()
        self._audio = audio
        self._params = params
        self._input: SipInputTransport | None = None
        self._output: SipOutputTransport | None = None

    def input(self) -> FrameProcessor:
        if not self._input:
            self._input = SipInputTransport(self._audio, self._params)
        return self._input

    def output(self) -> FrameProcessor:
        if not self._output:
            self._output = SipOutputTransport(self._audio, self._params)
        return self._output
