"""Offline end-to-end rehearsal of the practice call. The REAL customer/designer pipeline (SIP-less audio path, VAD, Whisper, director, judge, LLM, TTS)
talks to a LIGHT simulated salesperson: a text model whose replies are spoken with Edge TTS straight into the line. Light on purpose: the first version ran
a second full speech pipeline in the same process and starved this PC (1.2 GB free RAM), which stalled the audio and looked like a product bug.

No SIP, no phone minutes, cannot touch the live line. TRAINEE_TTS=edge spends no ElevenLabs credits.

  .venv-native\\Scripts\\python.exe trainee_a2a.py strong|weak|silent [out_dir]
"""

from __future__ import annotations

import array
import asyncio
import json
import math
import os
import sys
import time
from collections import deque
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).parent / ".env")
os.environ.setdefault("DATA_DIR", str(Path(__file__).parent / "data"))

from loguru import logger  # noqa: E402
from openai import AsyncOpenAI  # noqa: E402

from edge_tts_service import synthesize_pcm  # noqa: E402
from groq_keys import groq_http_client, load_keys  # noqa: E402
from sip_phone import FRAME_BYTES, SILENCE, CallAudio  # noqa: E402
from trainee_call import run_trainee_conversation  # noqa: E402
from trainee_scenario import FACTS  # noqa: E402

STYLE = ("You are Vishal, a sales executive at Galaxy Home Automation in Mumbai, on a PHONE CALL. Speak like a real Indian salesperson on the phone: natural spoken English "
         "with a little Hindi, at most two sentences and under 40 words, never lists or markdown. ")
PERSONAS = {
    "strong": STYLE + "You know the products well and use ONLY these facts, never inventing numbers or prices. If unsure you say you will confirm. You ask the customer questions "
                      "(rooms, drawings, who decides, timeline) and try to fix a site visit or drawing review for today or tomorrow. When asked for a catalogue you say you will send it but first explain.\nFACTS:" + FACTS,
    "weak": STYLE + "You are a nervous new joiner who knows very little. Give vague, short answers (one sentence), say 'sir we have many options, I will send you the catalogue on WhatsApp' whenever "
                    "asked something detailed, mix up things (claim the switches need no electrician and work forever without internet, claim one motor can do any width), never ask questions back, "
                    "and say 'umm' and 'actually' a lot.",
    "silent": STYLE + "You are distracted: answer only with 'yes' or 'okay' or 'hmm', one or two words, and never explain anything.",
}
VOICE = "en-IN-PrabhatNeural"


def rms(frame: bytes) -> float:
    a = array.array("h", frame)
    return math.sqrt(sum(x * x for x in a) / max(len(a), 1))


async def line_with_salesperson(cust: CallAudio, kind: str, rec: dict, stop: asyncio.Event) -> None:
    """20 ms pump: the customer's outgoing frames are heard by nobody (we read the text log instead); the salesperson's PCM is fed to the customer."""
    client = AsyncOpenAI(api_key=load_keys()[0], base_url="https://api.groq.com/openai/v1", http_client=groq_http_client())
    hist = [{"role": "system", "content": PERSONAS["strong" if kind == "transfer" else kind]}]
    transferred = kind != "transfer"
    feed: deque[bytes] = deque()
    loop = asyncio.get_running_loop()
    seen, last_voice, busy = 0, loop.time(), False
    started = loop.time()

    def enqueue(pcm: bytes) -> None:
        for i in range(0, len(pcm), FRAME_BYTES):
            feed.append((pcm[i:i + FRAME_BYTES] + SILENCE)[:FRAME_BYTES])

    async def speak(text: str) -> None:
        logger.info(f"SALESPERSON says: {text!r}")
        try:
            from tts_factory import _stream_vendor
            pcm = b"".join([c async for c in _stream_vendor("elevenlabs", text, "CwhRBWXzGAHq8TQ4Fs17", "eleven_flash_v2_5", "en")])   # Roger: fast, ~0.5 s
            enqueue(pcm)
        except Exception as exc:
            logger.warning(f"sim salesperson ElevenLabs failed ({exc}); Edge instead")
            try:
                enqueue(await synthesize_pcm(text, VOICE))
            except Exception as exc2:
                logger.warning(f"sim salesperson TTS failed: {exc2}")

    async def respond(new_text: str) -> None:
        nonlocal busy, transferred
        busy = True
        try:
            if not transferred:      # a colleague answers the shared line, fetches Vishal after a pause, then Vishal says hello
                transferred = True
                await asyncio.sleep(0.5)
                await speak("Sure ma'am, one moment please, let me call him.")
                await asyncio.sleep(14)
                await speak("Hello, Vishal speaking.")
                return
            hist.append({"role": "user", "content": new_text})
            r = await client.chat.completions.create(model="openai/gpt-oss-120b", messages=hist, temperature=0.6, max_tokens=500, reasoning_effort="low")
            reply = (r.choices[0].message.content or "").strip() or "Yes."
            hist.append({"role": "assistant", "content": reply})
            await asyncio.sleep(0.5)    # a person takes a breath
            await speak(reply)
        except Exception as exc:
            logger.warning(f"sim salesperson LLM failed: {exc}")
        finally:
            busy = False

    asyncio.create_task(speak("Galaxy Home Automation, good afternoon." if kind == "transfer" else "Hello, Vishal speaking."))
    n = 0
    while not stop.is_set():
        f = cust.next_tx_frame()
        now = loop.time()
        if rms(f) > 300:
            last_voice = now
        cust.receive_frame(feed.popleft() if feed else SILENCE)
        spoken = rec.get("spoken", [])
        if len(spoken) > seen and not busy and not feed and now - last_voice > 1.1 and now - started > 3:
            new = " ".join(s["text"] for s in spoken[seen:])
            seen = len(spoken)
            if kind != "silent" or True:
                asyncio.create_task(respond(new))
        n += 1
        await asyncio.sleep(max(started + n * 0.02 - loop.time(), 0))


async def lag_monitor() -> None:
    """Logs any stall of the event loop over 0.4 s: the first rehearsal had 10 s freezes and this says which code froze it."""
    import faulthandler
    loop = asyncio.get_running_loop()
    last = loop.time()
    while True:
        await asyncio.sleep(0.1)
        now = loop.time()
        if now - last > 0.5:
            logger.warning(f"EVENT LOOP STALL {now - last:.1f}s")
        last = now


async def main(kind: str, out: Path) -> None:
    loop = asyncio.get_running_loop()
    logger.remove()
    logger.add(sys.stderr, level=os.getenv("LOG_LEVEL", "INFO"))
    loop.set_debug(True)
    loop.slow_callback_duration = 0.4
    asyncio.create_task(lag_monitor())
    cust = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    stop, hang, answered = asyncio.Event(), asyncio.Event(), asyncio.Event()
    rec: dict = {}
    c_task = asyncio.create_task(run_trainee_conversation(cust, hang, stop, answered, {"name": "SimVishal", "lang": "en"}, rec))
    await asyncio.sleep(1.0)
    cust.live = True
    answered.set()
    pump = asyncio.create_task(line_with_salesperson(cust, kind, rec, stop))
    t0 = time.monotonic()
    try:
        await asyncio.wait_for(c_task, 600)
    except asyncio.TimeoutError:
        logger.error("timeout")
    stop.set()
    await asyncio.gather(pump, return_exceptions=True)
    rec = {k: v for k, v in rec.items() if k != "t0"}
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{kind}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=1), encoding="utf-8")
    d = rec.get("director", {})
    print(f"\n=== {kind}: {int(time.monotonic() - t0)} s | outcome {d.get('outcome')} | patience left {d.get('patience_left')} | passed {d.get('passed')} failed {d.get('failed')} "
          f"| first breaking point {d.get('first_breaking_point')} | ended_by {rec.get('ended_by')} | tts chars {rec.get('tts_chars')} | switches {rec.get('switches')}")
    for v in rec.get("verdicts", []):
        print(f"  {v.get('stage')}/{v.get('depth')}: {v.get('status')} missed={v.get('missed')} wrong={v.get('wrong')} judge_ms={v.get('judge_ms')}")
    print("--- spoken by the customer/designer:")
    for s in rec.get("spoken", []):
        print(f"  [{s['t']:>5}s] {s['speaker']}: {s['text']}")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "strong", Path(sys.argv[2] if len(sys.argv) > 2 else "data/trainee_sim")))
