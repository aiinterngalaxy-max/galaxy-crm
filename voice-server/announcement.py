"""A one-way call: speak a single fixed message once the employee picks up,
then let main.py's normal hangup logic take over — no STT, no LLM, no
back-and-forth. Used for the location-sharing reminder call, where nothing
needs to be understood *from* the employee, only delivered *to* them.

Kept deliberately separate from bot.py's run_conversation, which pulls in
the full Pipecat pipeline (VAD, Groq STT/LLM, function-calling) for the
daily site-report Q&A — none of that machinery is needed here, and pulling
it in just to immediately end the call would be pure overhead.
"""
from __future__ import annotations

import asyncio
import os

from loguru import logger

from edge_tts_service import synthesize_pcm
from sip_phone import CallAudio, SAMPLE_RATE


async def run_announcement(
    audio: CallAudio,
    message: str,
    hangup_requested: asyncio.Event,
    remote_ended: asyncio.Event,
    answered: asyncio.Event,
    greeting_pcm_task: "asyncio.Task[bytes] | None" = None,
) -> list[dict]:
    """Same signature shape as run_conversation (audio, name-ish first args,
    the three events, an optional pre-rendered greeting task) so main.py's
    _place_call can create either task uniformly — but this one only ever
    speaks once and returns an empty transcript.
    """
    await answered.wait()
    if remote_ended.is_set():
        return []

    try:
        pcm = await asyncio.wait_for(greeting_pcm_task, 5) if greeting_pcm_task else await synthesize_pcm(
            message, os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural"),
        )
    except Exception as exc:
        logger.warning(f"announcement TTS failed: {exc}")
        return []

    if not pcm:
        return []

    # CallAudio only hands received audio to a pipeline once `live` is set
    # (see sip_phone.py) — irrelevant here since nothing reads rx_queue, but
    # setting it keeps this call's audio path consistent with a normal one
    # for anything else inspecting the CallAudio object (e.g. recording).
    audio.live = True
    audio.push_tx(pcm)

    # 16-bit PCM: 2 bytes/sample. Wait for it to actually finish playing
    # (next_tx_frame() drains tx_buffer on its own schedule) plus a little
    # slack, rather than hanging up mid-sentence.
    playback_s = len(pcm) / (SAMPLE_RATE * 2)
    try:
        await asyncio.wait_for(remote_ended.wait(), timeout=playback_s + 1.5)
    except asyncio.TimeoutError:
        pass  # normal case: message finished playing, employee hasn't hung up — caller hangs up next

    return []
