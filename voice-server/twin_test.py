"""Offline test of Krish's voice twin: a scripted 'Krish' speaks into the real twin pipeline over an in-memory 8 kHz line
(VAD -> Whisper -> LLM -> tools -> Edge TTS), no SIP. Measures from the audio itself:
  - latency: Krish stops talking -> twin's first audio
  - a long monologue with pauses must produce ONE answer, not interruptions
  - a background result (board_ask through HQ) must be announced without Krish asking
  - 40 s of silence must make the twin carry on by itself
Usage (inside the image):  python twin_test.py        (needs HQ reachable and a warm context cache)
"""

from __future__ import annotations

import asyncio
import audioop
import json
import os
import time
import urllib.request

from loguru import logger

import twin_call
from edge_tts_service import synthesize_pcm
from sip_phone import FRAME_BYTES, SAMPLE_RATE, SILENCE, CallAudio

KRISH_VOICE = "en-IN-PrabhatNeural"
T0 = time.monotonic()
events: list[tuple[float, str]] = []


def mark(what: str) -> None:
    events.append((time.monotonic() - T0, what))
    print(f"[{time.monotonic() - T0:6.1f}s] {what}", flush=True)


class Line:
    def __init__(self, audio: CallAudio):
        self.audio = audio
        self.q: asyncio.Queue[bytes] = asyncio.Queue()
        self.bot_talking = False
        self.bot_start_t = None
        self.last_krish_end = None

    async def run(self, stop: asyncio.Event):
        quiet_frames = 0
        while not stop.is_set():
            t = time.monotonic()
            try:
                self.audio.receive_frame(self.q.get_nowait())
            except asyncio.QueueEmpty:
                self.audio.receive_frame(SILENCE)
            tx = self.audio.next_tx_frame()
            if audioop.rms(tx, 2) > 250:
                quiet_frames = 0
                if not self.bot_talking:
                    self.bot_talking = True
                    lat = f" (+{time.monotonic() - self.last_krish_end:.1f}s after Krish stopped)" if self.last_krish_end else ""
                    mark("TWIN starts speaking" + lat)
            else:
                quiet_frames += 1
                if self.bot_talking and quiet_frames > 40:     # 0.8 s of silence = the twin finished
                    self.bot_talking = False
                    mark("TWIN stops speaking")
            await asyncio.sleep(max(0, 0.02 - (time.monotonic() - t)))

    cache: dict = {}

    async def prep(self, *texts):
        for t in texts:
            self.cache[t] = await synthesize_pcm(t, KRISH_VOICE, sample_rate=SAMPLE_RATE)

    async def say(self, text: str):
        pcm = self.cache.get(text) or await synthesize_pcm(text, KRISH_VOICE, sample_rate=SAMPLE_RATE)
        mark(f"KRISH says: {text}")
        for i in range(0, len(pcm), FRAME_BYTES):
            self.q.put_nowait(pcm[i:i + FRAME_BYTES])
        await asyncio.sleep(len(pcm) / (SAMPLE_RATE * 2))
        self.last_krish_end = time.monotonic()

    async def wait_bot_done(self, max_s=40, settle=2.0):
        """Wait for the twin to START answering (up to 30 s), then for it to finish. Without the first wait, the next scripted line was
        said while the twin was still working and two requests merged into one turn."""
        t0 = time.monotonic()
        started = self.bot_talking
        while not started and time.monotonic() - t0 < min(30, max_s):
            await asyncio.sleep(0.2)
            started = self.bot_talking
        while time.monotonic() - t0 < max_s:
            if not self.bot_talking:
                await asyncio.sleep(settle)
                if not self.bot_talking:
                    return
            await asyncio.sleep(0.2)


def hq(method, path, body=None):
    req = urllib.request.Request(twin_call.HQ_URL + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"Content-Type": "application/json", "X-HQ": "1", "X-HQ-Service": twin_call.HQ_KEY})
    return json.loads(urllib.request.urlopen(req, timeout=30).read() or b"{}")


async def main():
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue(), live=True)
    line = Line(audio)
    answered, ended, hangup = asyncio.Event(), asyncio.Event(), asyncio.Event()
    stop = asyncio.Event()
    twin_call._refresh_context()
    await line.prep("Galaxy blue.", "Open Galaxy.", "So I have been thinking about the next quarter for Galaxy.",
                    "We have a lot of leads coming from the ads, but the installers are the bottleneck.",
                    "And I am wondering whether we should hire two more crews or train the existing ones. What do you think?")
    convo = asyncio.create_task(twin_call.run_twin_conversation(audio, hangup, ended, answered))
    ln = asyncio.create_task(line.run(stop))
    answered.set()
    await asyncio.sleep(2)
    await line.wait_bot_done()                       # greeting
    await line.say("Galaxy blue.")
    await line.wait_bot_done()
    await line.say("Open Galaxy.")                   # the chiefs' briefs
    await line.wait_bot_done(max_s=60)
    mark("--- long monologue with pauses (must be answered once, never interrupted)")
    await line.say("So I have been thinking about the next quarter for Galaxy.")
    await asyncio.sleep(1.3)
    await line.say("We have a lot of leads coming from the ads, but the installers are the bottleneck.")
    await asyncio.sleep(1.3)
    await line.say("And I am wondering whether we should hire two more crews or train the existing ones. What do you think?")
    await line.wait_bot_done(max_s=60)
    mark("--- background answer: ask the Galaxy CMO through HQ, keep quiet, expect an announcement")
    hq("POST", "/api/voice/phone-tool", {"name": "board_ask", "args": {"business": "galaxy", "role": "cmo",
                                                                          "question": "In two sentences, what is the single best content topic this week?"}})
    await asyncio.sleep(25)
    await line.wait_bot_done(max_s=60)
    mark("--- silence: the twin should carry on by itself")
    await asyncio.sleep(60)
    ended.set()
    hangup.set()
    stop.set()
    for t in (convo,):
        try:
            await asyncio.wait_for(t, 30)
        except Exception as exc:
            print("convo end:", exc)
    print("\n=== timeline ===")
    for t, w in events:
        print(f"{t:6.1f}s  {w}")


if __name__ == "__main__":
    asyncio.run(main())
