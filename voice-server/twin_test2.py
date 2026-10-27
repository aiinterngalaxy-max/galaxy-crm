"""Deep test of the cabins by voice: a scripted Krish runs the whole flow through the real twin pipeline and the real HQ.
Checks which tools the twin chose (from the pipecat log) and what state HQ ended up in. Usage (inside the image): python twin_test2.py"""
import asyncio
import json
import re
import sys

import twin_call
import twin_test as T
from sip_phone import CallAudio

LINES = [
    ("Galaxy blue.", 8),
    ("Where do things stand across all my companies?", 25),
    ("Start the board meeting for EarthSay. Ask each chief for their status and their one question for me.", 25),
    ("Start the board meeting for Galaxy OS as well.", 25),
    ("__wait__", 70),
    ("Take me to the EarthSay cabin.", 90),
    ("Tell the EarthSay CFO that yes, a six ton per day contract is signed for November.", 30),
    ("Ask the Galaxy OS CTO to list what must be built next. Use the free mode.", 25),
    ("Where do things stand now?", 30),
]


async def main():
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue(), live=True)
    line = T.Line(audio)
    answered, ended, hangup, stop = asyncio.Event(), asyncio.Event(), asyncio.Event(), asyncio.Event()
    twin_call._refresh_context()
    await line.prep(*[l for l, _ in LINES if l != "__wait__"])
    convo = asyncio.create_task(twin_call.run_twin_conversation(audio, hangup, ended, answered))
    ln = asyncio.create_task(line.run(stop))
    answered.set()
    await asyncio.sleep(2)
    await line.wait_bot_done()
    for text, wait in LINES:
        if text == "__wait__":
            T.mark(f"--- chiefs work in the background ({wait}s); the twin may announce cabins ready")
            await asyncio.sleep(wait)
            await line.wait_bot_done(max_s=60)
            continue
        await line.say(text)
        await line.wait_bot_done(max_s=wait + 40)
    ended.set(); hangup.set(); stop.set()
    try:
        await asyncio.wait_for(convo, 30)
    except Exception as exc:
        print("convo end:", exc)
    print("\n=== timeline ===")
    for t, w in T.events:
        print(f"{t:6.1f}s  {w}")


asyncio.run(main())
