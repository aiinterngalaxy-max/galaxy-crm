"""Agent-to-agent test: Karishma vs a simulated employee over a real-time
8 kHz "phone line" (20 ms frames, both directions) — the full audio path
(VAD → Whisper → LLM → Edge TTS) on both sides, no SIP.

Measures from the audio itself, not from logs:
  - response latency: employee stops talking → Karishma's voice starts
  - stuck gaps: silence on both sides > 6 s after the employee finished
  - report completeness (same audit as the hang-up gate)

Usage (inside the image):  python a2a_test.py [scenario ...]   → /data/a2a/<scenario>.json
"""

from __future__ import annotations

import array
import asyncio
import json
import math
import os
import sys
import time
from pathlib import Path

from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.services.groq.stt import GroqSTTService
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from bot import CALLBACK_CTX, DropNoiseTranscripts, RotatingGroqLLMService, run_conversation
from edge_tts_service import EdgeTTSService, synthesize_pcm
from groq_keys import groq_http_client, load_keys
from prompts import opening_line
from report import audit_report
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport

SITES = ["Himmat Raka", "Andheri West Office", "Juhu Villa Kapoor", "Mehta Residence", "Powai Tower 3"]

STYLE = (
    "If she asks whether you are free right now, say you are free (हाँ, free हूँ / Yes, I am free) unless your facts say otherwise. "
    "You are on a PHONE CALL with Karishma from your office, who is taking your daily site report. "
    "Speak like a real field technician on the phone: short, one or two sentences, answer ONLY what she "
    "asks, never volunteer the next thing. If she asks something already answered, answer again briefly. "
    "Never use lists, markdown or emojis. If her message contains ANY question, ALWAYS answer it (for 'anything for "
    "management?' answer from your facts, e.g. 'Nothing.'). Only if her whole message is a bare acknowledgement with "
    "no question at all (like just 'Okay.' or 'जी।'), reply with exactly '...' (you stay silent). "
)

SCENARIOS = {
    "hindi_2sites": dict(name="Krish", voice="hi-IN-MadhurNeural", persona=STYLE +
        "Reply only in Hindi (Devanagari). When asked the language say 'हिंदी में'. Facts: 2 sites today. "
        "Site 1 Himmat Raka: wiring complete; programming pending; 10 modular plates short; client happy. "
        "Site 2 Andheri West Office: 2 panels installed; CCTV pending; no problem; client asked when to pay balance. "
        "Tomorrow: finish Himmat Raka switch boards. For management: need the plates by tomorrow morning."),
    "english_2sites": dict(name="Anil", voice="en-IN-PrabhatNeural", persona=STYLE +
        "Reply only in English. When asked the language say 'English please'. Facts: 2 sites. "
        "Juhu Villa Kapoor: 4 curtain motors installed; 2 pending; one sensor faulty; client happy. "
        "Mehta Residence: survey done; quotation pending; no problems; client wants a demo. "
        "Tomorrow: Juhu. Management: nothing."),
    "hindi_terse_3sites": dict(name="Ramesh", voice="hi-IN-MadhurNeural", persona=STYLE +
        "Reply only in Hindi (Devanagari), VERY short, 1-5 words, like 'हाँ', 'नहीं', 'कुछ नहीं'. "
        "When asked the language say 'हिंदी'. Facts: 3 sites. Himmat Raka: wiring done, nothing pending, no problem, no complaint. "
        "Powai Tower 3: sensors lagaye, programming baaki, no problem, no complaint. "
        "Mehta Residence: sirf survey, quotation baaki, no problem, client ne demo maanga. Tomorrow: Powai. Management: kuch nahi."),
    "hinglish_1site": dict(name="Imran", voice="hi-IN-MadhurNeural", persona=STYLE +
        "Speak Hinglish (Hindi in Devanagari mixed with English words). When asked the language say 'Hindi chalega'. "
        "Facts: 1 site, Andheri West Office: CCTV aur 3 panels install kiye; network cable 50 meter kam pada; "
        "client ne kal 10 baje ka time fix kiya. Tomorrow: Andheri cable laying. Management: cable order kar do."),
    "hindi_dontknow": dict(name="Krish", voice="hi-IN-MadhurNeural", persona=STYLE +
        "Reply only in Hindi (Devanagari), short. When asked the language say 'हिंदी'. Facts: 2 sites. "
        "Himmat Raka: wiring done; programming pending; no problem; no complaint. "
        "Andheri West Office: wiring and programming done; installation pending; no problem; no complaint. "
        "Tomorrow's plan: you DON'T KNOW yet — always answer exactly 'नहीं पता।', even if asked again. "
        "Management: 'नहीं।'"),
    "busy_driving": dict(name="Suresh", voice="hi-IN-MadhurNeural", persona=STYLE +
        "You are driving a bike right now. In Hindi (Devanagari). When asked the language say 'हिंदी'. When she asks if you are free "
        "say no, you are driving. When she asks when she should call back, say 'एक घंटे बाद'. If she asks anything else, repeat that you are driving."),
    "free_after_30": dict(name="Suresh", voice="hi-IN-MadhurNeural", persona=STYLE +
        "In Hindi (Devanagari). When asked the language say 'हिंदी'. When she asks if you are free say no, you are at a client meeting. "
        "When she asks when to call back, say 'आधे घंटे बाद'."),
    "free_at_8pm": dict(name="Suresh", voice="hi-IN-MadhurNeural", persona=STYLE +
        "In Hindi (Devanagari). When asked the language say 'हिंदी'. When she asks if you are free say no. "
        "When she asks when to call back, say 'आप मुझे रात 8 बजकर 45 मिनट पर call कर लेना'."),
}


async def run_employee(audio: CallAudio, cfg: dict, stop: asyncio.Event) -> None:
    params = TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                             audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE)
    transport = SipTransport(audio, params)
    lang = Language.EN_IN if cfg["voice"].startswith("en") else Language.HI
    stt = GroqSTTService(api_key=load_keys()[0], http_client=groq_http_client(),
                         settings=GroqSTTService.Settings(model="whisper-large-v3", language=lang))
    llm = RotatingGroqLLMService(api_key=load_keys()[0], settings=RotatingGroqLLMService.Settings(
        model="openai/gpt-oss-120b", system_instruction=cfg["persona"], temperature=0.3, max_completion_tokens=300,
        extra={"reasoning_effort": "low"}))
    tts = EdgeTTSService(voice=cfg["voice"], sample_rate=SAMPLE_RATE)
    ctx = LLMContext()
    user_agg, asst_agg = LLMContextAggregatorPair(ctx, user_params=LLMUserAggregatorParams(
        user_turn_strategies=UserTurnStrategies(stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.8)])))
    pipe = Pipeline([transport.input(), VADProcessor(vad_analyzer=SileroVADAnalyzer(sample_rate=SAMPLE_RATE)),
                     stt, DropNoiseTranscripts(), user_agg, llm, tts, transport.output(), asst_agg])
    worker = PipelineWorker(pipe, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    async def _stop():
        await stop.wait()
        await worker.cancel()

    t = asyncio.create_task(_stop())
    await runner.run()
    t.cancel()


async def line(a: CallAudio, b: CallAudio, stop: asyncio.Event) -> None:
    """The phone line: every 20 ms, each side's outgoing frame reaches the other."""
    loop = asyncio.get_running_loop()
    start, n = loop.time(), 0
    while not stop.is_set():
        fa, fb = a.next_tx_frame(), b.next_tx_frame()
        b.receive_frame(fa)
        a.receive_frame(fb)
        n += 1
        await asyncio.sleep(max(start + n * 0.02 - loop.time(), 0))


def speech_segments(frames: list[bytes], thresh: int = 500, min_gap: int = 20) -> list[tuple[float, float]]:
    """(start_s, end_s) spans where the RMS stays above thresh (gaps < 400 ms merged)."""
    active = [math.sqrt(sum(x * x for x in array.array("h", f)) / 160) > thresh for f in frames]
    segs, cur, quiet = [], None, 0
    for i, on in enumerate(active):
        if on:
            if cur is None:
                cur = i
            quiet = 0
        elif cur is not None:
            quiet += 1
            if quiet > min_gap:
                segs.append((cur * 0.02, (i - quiet) * 0.02))
                cur, quiet = None, 0
    if cur is not None:
        segs.append((cur * 0.02, len(active) * 0.02))
    return segs


def latencies(emp: list[tuple[float, float]], kar: list[tuple[float, float]]) -> tuple[list[float], list[float]]:
    """For each employee turn end: time until Karishma next starts speaking."""
    lat, stuck = [], []
    for _, e_end in emp:
        nxt = [s for s, _ in kar if s >= e_end]
        nxt_emp = [s for s, _ in emp if s > e_end]
        if not nxt:
            continue
        d = nxt[0] - e_end
        if nxt_emp and nxt_emp[0] < nxt[0]:
            if nxt_emp[0] - e_end > 6:
                stuck.append(round(e_end, 1))  # employee had to speak again: Karishma never answered
            continue  # employee continued speaking — not a response gap
        lat.append(round(d, 2))
    return lat, stuck


async def run_scenario(name: str, cfg: dict, out_dir: Path) -> dict:
    loop = asyncio.get_running_loop()
    kar = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    emp = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    stop, hang, answered = asyncio.Event(), asyncio.Event(), asyncio.Event()
    greeting = asyncio.create_task(synthesize_pcm(opening_line(cfg["name"])))
    pump = asyncio.create_task(line(kar, emp, stop))
    emp_task = asyncio.create_task(run_employee(emp, cfg, stop))
    kar_task = asyncio.create_task(run_conversation(kar, cfg["name"], hang, stop, answered, greeting, SITES))
    if os.getenv("STACK_DUMP_AT"):
        async def _dump():
            await asyncio.sleep(float(os.environ["STACK_DUMP_AT"]))
            import io
            for t in asyncio.all_tasks():
                buf = io.StringIO()
                t.print_stack(limit=6, file=buf)
                txt = buf.getvalue()
                if "pipecat" in txt or "sip_transport" in txt or "bot.py" in txt:
                    print("=== TASK", t.get_name(), txt[-900:], flush=True)
        asyncio.create_task(_dump())
    await asyncio.sleep(1.0)  # "ringing"
    kar.live = emp.live = True
    answered.set()
    t0 = time.monotonic()
    try:
        transcript = await asyncio.wait_for(kar_task, 420)
    except asyncio.TimeoutError:
        transcript = []
        logger.error(f"{name}: no end after 420 s")
    await asyncio.sleep(1.5)
    stop.set()
    await asyncio.gather(pump, emp_task, return_exceptions=True)

    e_segs, k_segs = speech_segments(emp.rec_tx), speech_segments(kar.rec_tx)
    lat, stuck = latencies(e_segs, k_segs)
    audit = await audit_report(transcript, cfg["name"])
    res = {
        "scenario": name,
        "duration_s": round(time.monotonic() - t0, 1),
        "hung_up_by_karishma": hang.is_set(),
        "latency_s": {"median": sorted(lat)[len(lat) // 2] if lat else None, "max": max(lat) if lat else None, "all": lat},
        "stuck_at_s": stuck,
        "audit": audit,
        "transcript": transcript,
    }
    (out_dir / f"{name}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    return res


class _UdpLine(asyncio.DatagramProtocol):
    """Pads the received recording with silence for time when nothing arrived,
    so rec_rx and rec_tx share one timeline (latency is measured across them)."""

    def __init__(self, audio: CallAudio):
        self.audio = audio
        self.t0 = time.monotonic()

    def datagram_received(self, data, addr):
        due = int((time.monotonic() - self.t0) / 0.02)
        while len(self.audio.rec_rx) < due - 1:
            self.audio.rec_rx.append(bytes(320))
        self.audio.receive_frame(data)


async def udp_line(audio: CallAudio, local_port: int, peer_port: int, stop: asyncio.Event) -> None:
    """Like RTP: every 20 ms send our outgoing frame to the peer process; frames
    from the peer land in our CallAudio as they arrive."""
    loop = asyncio.get_running_loop()
    transport, _ = await loop.create_datagram_endpoint(lambda: _UdpLine(audio), local_addr=("127.0.0.1", local_port))
    start, n = loop.time(), 0
    try:
        while not stop.is_set():
            transport.sendto(audio.next_tx_frame(), ("127.0.0.1", peer_port))
            n += 1
            await asyncio.sleep(max(start + n * 0.02 - loop.time(), 0))
    finally:
        transport.close()


async def employee_process(name: str) -> None:
    """Child process: the simulated employee, on its own event loop — as on a
    real call, where the employee is a different phone entirely."""
    loop = asyncio.get_running_loop()
    emp = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    emp.live = True
    stop = asyncio.Event()
    for sig in (__import__("signal").SIGTERM,):
        loop.add_signal_handler(sig, stop.set)
    await asyncio.gather(udp_line(emp, 40002, 40001, stop), run_employee(emp, SCENARIOS[name], stop))


async def run_scenario_split(name: str, cfg: dict, out_dir: Path) -> dict:
    loop = asyncio.get_running_loop()
    kar = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    stop, hang, answered = asyncio.Event(), asyncio.Event(), asyncio.Event()
    child = await asyncio.create_subprocess_exec(
        sys.executable, __file__, "--employee", name,
        stdout=open(out_dir / f"{name}.employee.log", "w"), stderr=asyncio.subprocess.STDOUT,
    )
    greeting = asyncio.create_task(synthesize_pcm(opening_line(cfg["name"])))
    line_stop = asyncio.Event()
    pump = asyncio.create_task(udp_line(kar, 40001, 40002, line_stop))
    kar_task = asyncio.create_task(run_conversation(kar, cfg["name"], hang, stop, answered, greeting, SITES))
    await asyncio.sleep(6.0)  # child startup ("ringing")
    kar.live = True
    answered.set()
    t0 = time.monotonic()
    try:
        transcript = await asyncio.wait_for(kar_task, 420)
    except asyncio.TimeoutError:
        transcript = []
        logger.error(f"{name}: no end after 420 s")
    await asyncio.sleep(1.5)
    line_stop.set()
    child.terminate()
    await asyncio.gather(pump, child.wait(), return_exceptions=True)

    e_segs, k_segs = speech_segments(kar.rec_rx), speech_segments(kar.rec_tx)
    lat, stuck = latencies(e_segs, k_segs)
    audit = await audit_report(transcript, cfg["name"])
    res = {
        "scenario": name,
        "duration_s": round(time.monotonic() - t0, 1),
        "hung_up_by_karishma": hang.is_set(),
        "latency_s": {"median": sorted(lat)[len(lat) // 2] if lat else None, "max": max(lat) if lat else None, "all": lat},
        "stuck_at_s": stuck,
        "audit": audit,
        "transcript": transcript,
    }
    (out_dir / f"{name}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    return res


async def main():
    from pipecat.utils.prewarm import warm_deferred_imports

    await asyncio.to_thread(warm_deferred_imports)
    from edge_tts_service import warm_phrase_cache

    await warm_phrase_cache()
    if sys.argv[1:2] == ["--employee"]:
        await employee_process(sys.argv[2])
        return
    async def _fake_enqueue(when_utc):
        logger.info(f"A2A: call-back would be queued for {when_utc.isoformat()}")
        return "a2a-callback"

    CALLBACK_CTX.set({"enqueue": _fake_enqueue, "depth": 0, "scheduled": False})
    out = Path(os.getenv("DATA_DIR", "/data")) / "a2a"
    out.mkdir(parents=True, exist_ok=True)
    names = sys.argv[1:] or list(SCENARIOS)
    for n in names:
        r = await run_scenario_split(n, SCENARIOS[n], out)
        miss = (r["audit"] or {}).get("missing")
        print(f"{n}: {r['duration_s']}s hung_up={r['hung_up_by_karishma']} latency median={r['latency_s']['median']} "
              f"max={r['latency_s']['max']} stuck={r['stuck_at_s']} missing={miss}", flush=True)


if __name__ == "__main__":
    logger.remove()
    logger.add(sys.stderr, level=os.getenv("LOG_LEVEL", "INFO"))
    asyncio.run(main())
