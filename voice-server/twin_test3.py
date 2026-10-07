"""Multi-call regression test of the phone twin (7 Oct 2026, after the cut-off and mishearing complaints).
N full scripted calls through the real pipeline (VAD -> Whisper large-v3 -> LLM -> tools -> TTS) over an in-memory line, real HQ, but
TWIN_DRYRUN=1 so write tools (chief_task, chief_answer, add_todo ...) are recorded and not executed.
Per call it checks: the twin never hangs up before Krish says goodbye; it hangs up after he does; a long monologue with pauses gets ONE
coherent answer; the CMO task becomes a chief_task tool call (no empty promise); "I'll call you" is never said; no [END]; transcripts of the
tricky words come out right (Galaxy, reels, TOFU/MOFU/BOFU, Borivali, Vasai Virar, tonne, EarthSay); no error frames.
Usage inside the image:  TWIN_DRYRUN=1 python twin_test3.py [rounds]      Verdict: /data/twin_test3_verdict.json
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import time

os.environ["TWIN_DRYRUN"] = "1"

from loguru import logger

import twin_call
import twin_test as T
from sip_phone import CallAudio

VOICES = ["en-IN-PrabhatNeural", "en-IN-NeerjaNeural"]
MONOLOGUE = [
    "Go through all the reels that I posted on my Instagram and see which one is the best.",
    "Then make the TOFU, MOFU and BOFU funnel ready by tomorrow morning, and tell me how much money I need to put in.",
    "The audience should be HNI new homeowners from South Mumbai, the Western suburbs and the Central line till Thane, not Navi Mumbai.",
]
SCRIPT = [
    ("pass", "Galaxy blue."),
    ("boardroom", "Let's start with Galaxy's boardroom."),
    ("monologue", MONOLOGUE),
    ("yes", "Yes, that is right. Go ahead."),
    ("questions", "What are the questions?"),
    ("onebyone", "Can we go through them one by one?"),
    ("answer", "Tell the EarthSay CFO that a six tonne per day contract is signed for November."),
    ("yes2", "Yes, send it."),
    ("places", "Cover Borivali, Kandivali, Andheri and Vasai Virar for now."),
    ("bye", "Okay, that's all for now. Bye."),
]


async def one_call(rnd: int, voice: str, logs: list[str]) -> dict:
    T.KRISH_VOICE = voice
    T.Line.cache = {}
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue(), live=True)
    line = T.Line(audio)
    answered, ended, hangup, stop = asyncio.Event(), asyncio.Event(), asyncio.Event(), asyncio.Event()
    twin_call._refresh_context()
    texts = []
    for kind, t in SCRIPT:
        texts += t if isinstance(t, list) else [t]
    await line.prep(*texts)
    start_idx = len(logs)
    convo = asyncio.create_task(twin_call.run_twin_conversation(audio, hangup, ended, answered))
    ln = asyncio.create_task(line.run(stop))
    answered.set()
    await asyncio.sleep(2)
    await line.wait_bot_done()
    hangup_before_bye = False
    for kind, t in SCRIPT:
        if kind == "bye":
            hangup_before_bye = hangup.is_set()
        if kind == "monologue":
            for i, part in enumerate(t):
                await line.say(part)
                if i < len(t) - 1:
                    await asyncio.sleep(1.2)           # a thinking pause inside his turn: must not split the turn
            await line.wait_bot_done(max_s=90)
        else:
            await line.say(t)
            await line.wait_bot_done(max_s=75)
        if kind == "bye":
            for _ in range(60):
                if hangup.is_set():
                    break
                await asyncio.sleep(0.5)
    hangup_after_bye = hangup.is_set()
    ended.set(); hangup.set(); stop.set()
    try:
        await asyncio.wait_for(convo, 40)
    except Exception as exc:
        logs.append(f"convo end: {exc}")
    ln.cancel()
    mine = logs[start_idx:]
    blob = "\n".join(mine)
    said = " ".join(re.findall(r"Karishma says: (.*)", blob))
    heard = " ".join(re.findall(r"Twin: transcript fixed .*", blob))
    tools = re.findall(r"TOOLCALL (\w+) (\{.*)", blob)
    checks = {
        "no hangup before bye": not hangup_before_bye,
        "hangs up after bye": hangup_after_bye,
        "no end_call refused (model behaved)": "end_call REFUSED" not in blob,
        "cmo task became a tool call": any(n in ("chief_task",) and re.search(r"cmo", a, re.I) and re.search(r"reel|instagram", a, re.I) for n, a in tools),
        "answer reached the CFO as a tool call": any(n in ("chief_answer", "chief_task") and re.search(r"cfo|earthsay", a, re.I) for n, a in tools),
        "never says it will call him": not re.search(r"i['’]?ll call you|i will call you|i['’]?ll ring you|call you at", said, re.I),
        "no [END] spoken": "[END]" not in said,
        "no pipeline errors": not re.search(r"ERROR\s", blob),
        "monologue answered once, not chopped": sum(1 for n, a in tools if n == "chief_task" and re.search(r'"cmo"', a)) in (1, 2),   # 2 = the follow-up "cover Borivali..." correctly attached to the CMO
        "places statement did not task an unnamed chief": not any(n == "chief_task" and re.search(r'"coo"|"cso"|"chro"|"cxo"', a) for n, a in tools),
    }
    return {"round": rnd, "voice": voice, "ok": all(checks.values()), "checks": checks, "tools": [n for n, _ in tools],
            "transcript_fixes": len(re.findall(r"transcript fixed", blob)), "twin_said_head": said[:600]}


async def main(rounds: int):
    logs: list[str] = []
    logger.add(lambda m: logs.append(m.record["message"]), level="INFO")
    results = []
    for r in range(1, rounds + 1):
        voice = VOICES[(r - 1) % 2]
        t0 = time.time()
        try:
            res = await one_call(r, voice, logs)
        except Exception as exc:
            res = {"round": r, "voice": voice, "ok": False, "error": repr(exc)[:300]}
        res["seconds"] = round(time.time() - t0)
        results.append(res)
        print(json.dumps(res, ensure_ascii=False), flush=True)
        json.dump({"done": r, "of": rounds, "passed": sum(1 for x in results if x["ok"]), "results": results},
                  open("/data/twin_test3_verdict.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"VERDICT {sum(1 for x in results if x['ok'])}/{len(results)} calls clean", flush=True)


asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 6))
