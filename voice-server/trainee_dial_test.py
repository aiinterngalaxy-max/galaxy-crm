"""Offline test of the dial / answer / hang-up / save path and of the job-file watcher, with a FAKE phone (no SIP, no real call, no Viva line).
The 'person' on the fake line says nothing, so the customer opens, nudges twice, says the line is bad and hangs up: proves the plumbing.

  .venv-native\\Scripts\\python.exe trainee_dial_test.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).parent / ".env")
tmp = Path(tempfile.mkdtemp(prefix="trainee_dial_", dir=str(Path(__file__).parent / "data")))
os.environ["DATA_DIR"] = str(tmp)
os.environ["TRAINEE_OUT"] = str(tmp / "out")
os.environ["TRAINEE_TTS"] = "edge"
os.environ.pop("TRAINEE_REPORT_CMD", None)

sys.argv = ["main.py"]           # main.py parses args at import time in some paths; keep it quiet
import main as host              # noqa: E402  (the real module: CallResult, _after_answer, to_viva_number, RING_TIMEOUT_S)
from sip_phone import SILENCE    # noqa: E402
import trainee_call              # noqa: E402


class FakeCall:
    pass


class FakePhone:
    def __init__(self):
        self.ended = None

    async def dial(self, number, audio, on_event):
        loop = asyncio.get_running_loop()
        self.on_event = on_event
        self.audio = audio
        call = FakeCall()

        async def run():
            await asyncio.sleep(1.0)
            on_event("ringing", {})
            await asyncio.sleep(1.5)
            audio.live = True
            on_event("answered", {})
            # the "line": consume the customer's frames, send silence back, every 20 ms, until hang-up
            n, start = 0, loop.time()
            while self.ended is None:
                audio.next_tx_frame()
                audio.receive_frame(SILENCE)
                n += 1
                await asyncio.sleep(max(start + n * 0.02 - loop.time(), 0))

        asyncio.create_task(run())
        return call

    def hangup(self, call):
        self.ended = True
        self.on_event("ended", {"reason": "completed"})


async def main() -> None:
    phone = FakePhone()
    line = {"busy": False}
    line_free = asyncio.Event(); line_free.set()
    active = {"id": None}

    def take():
        line["busy"] = True; line_free.clear()

    def release():
        line["busy"] = False; line_free.set()

    jobs = tmp / "trainee_jobs"
    jobs.mkdir(parents=True, exist_ok=True)
    (jobs / "1_refused.json").write_text(json.dumps({"name": "NoStaff", "number": "9812345678"}))      # no "staff": true -> must be refused
    (jobs / "2_ok.json").write_text(json.dumps({"name": "TestVishal", "number": "9812345678", "staff": True}))
    watcher = asyncio.create_task(trainee_call.watch_jobs(sys.modules["main"], phone, line, line_free, take, release, active))
    for _ in range(120):
        await asyncio.sleep(2)
        if (jobs / "2_ok.done").exists() or (jobs / "2_ok.failed").exists():
            break
    watcher.cancel()
    print("job files:", sorted(p.name for p in jobs.iterdir()))
    outs = list((tmp / "out").glob("*/call.json"))
    print("result folders:", [p.parent.name for p in outs], "| line free again:", not line["busy"], "| active id cleared:", active["id"] is None)
    for p in outs:
        d = json.loads(p.read_text(encoding="utf-8"))
        print("answered", d.get("answered"), "| ended", d.get("ended_reason"), "| ended_by", d.get("ended_by"), "| seconds", d.get("seconds"), "| spoken lines", len(d.get("spoken", [])),
              "| recording file", (p.parent / "call.mp3").exists(), "| recording_error", d.get("recording_error"))
        for s in d.get("spoken", []):
            print("   ", s["speaker"], ":", s["text"])


asyncio.run(main())
