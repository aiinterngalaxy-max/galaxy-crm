"""Smoke test: Krish's real 8 Oct 2026 boardroom sentence (plus a scenario question) through the real phone-twin pipeline, dry-run.
Run: TWIN_DRYRUN=1 DATA_DIR=<tmp> .venv-native/Scripts/python.exe smoke_board.py"""
import asyncio, json, os, re, sys, time
os.environ["TWIN_DRYRUN"] = "1"
from loguru import logger
import twin_call, twin_test as T
from sip_phone import CallAudio

SCRIPT = [
    "Galaxy blue.",
    "I want to know is the funnel ready for Galaxy? Let's have a boardroom meeting with Galaxy.",
    "Okay, that's all for now. Bye.",
]

async def main():
    logs = []
    logger.add(lambda m: logs.append(m.record["message"]), level="INFO")
    T.KRISH_VOICE = "en-IN-PrabhatNeural"; T.Line.cache = {}
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue(), live=True)
    line = T.Line(audio)
    answered, ended, hangup, stop = (asyncio.Event() for _ in range(4))
    twin_call._refresh_context()
    await line.prep(*SCRIPT)
    convo = asyncio.create_task(twin_call.run_twin_conversation(audio, hangup, ended, answered))
    ln = asyncio.create_task(line.run(stop))
    answered.set(); await asyncio.sleep(2); await line.wait_bot_done()
    for t in SCRIPT:
        await line.say(t); await line.wait_bot_done(max_s=90)
    for _ in range(40):
        if hangup.is_set(): break
        await asyncio.sleep(0.5)
    ended.set(); hangup.set(); stop.set()
    try: await asyncio.wait_for(convo, 40)
    except Exception as e: logs.append(f"convo end: {e}")
    ln.cancel()
    blob = "\n".join(logs)
    tools = re.findall(r"TOOLCALL (\w+) (\{.*)", blob)
    res = {"heard": re.findall(r"transcript fixed.*", blob)[:3],
           "tools": tools, "override_fired": "replaced by cabin_convene" in blob,
           "convened": any(n == "cabin_convene" for n, _ in tools) or "replaced by cabin_convene" in blob,
           "bad_tools_used": [n for n, _ in tools if n in ("search_files", "ask_claude")],
           "twin_said": " ".join(re.findall(r"Karishma says: (.*)", blob))[:700]}
    print("VERDICT " + json.dumps(res, ensure_ascii=False))
    json.dump(res, open(os.path.join(os.environ.get("DATA_DIR", "."), "smoke_board.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

asyncio.run(main())
