"""Krish's voice twin on the Viva line (incoming calls from TWIN_CALLER only; routed in main.py).

Separate from Karishma on purpose: different voice, different brain, no report questions. Karishma's
bot.py is not touched by this file.

  1. Greets without saying who it is, asks for the passphrase (TWIN_PASSPHRASE, default "galaxy blue").
     A deterministic gate (not the LLM) checks it: 3 misses and the call ends. Until it passes, nothing
     Krish says reaches the model.
  2. Conversation: Groq Whisper -> Groq LLM (TWIN_MODEL) -> Edge TTS (TWIN_VOICE, not Karishma's voice).
     Barge-in on, like Karishma.
  3. The brain is Galaxy HQ on the host PC (HQ_URL, HQ_SERVICE_KEY): the live context comes from
     /api/voice/phone-context, tools (file search, CEO twin, Claude, to-dos) run through
     /api/voice/phone-tool, and the transcript goes to /api/voice/phone-log at hang-up, which summarises
     it into the CEO repo (docs/VOICE_CALLS) so every later session knows what was said.
If HQ is down the call still works, with a plain prompt and no tools, and says so.
"""

from __future__ import annotations

import asyncio
import difflib
import json
import os
import re
import time
import urllib.request
import uuid

from loguru import logger
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import EndTaskFrame, Frame, FunctionCallResultProperties, InterimTranscriptionFrame, TranscriptionFrame, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.groq.llm import GroqLLMService
from pipecat.services.groq.stt import GroqSTTService
from pipecat.services.llm_service import FunctionCallParams
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.turns.user_mute import MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from bot import RotatingGroqLLMService, _transcript
from edge_tts_service import EdgeTTSService
from groq_keys import groq_http_client, load_keys
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport

HQ_URL = os.getenv("HQ_URL", "http://host.docker.internal:8095").rstrip("/")
HQ_KEY = os.getenv("HQ_SERVICE_KEY", "")
PASSPHRASE = os.getenv("TWIN_PASSPHRASE", "galaxy blue").lower().split()
MAX_SECONDS = int(os.getenv("TWIN_MAX_CALL_SECONDS", "1800"))

FALLBACK_PROMPT = (
    "You are Krish Shah's digital twin and mentor on a phone call. Galaxy HQ (his data and tools) is offline right "
    "now, so say that once if he asks for data, and help from general knowledge. Short spoken sentences, no lists."
)


def _hq(method: str, path: str, body: dict | None = None, timeout: float = 30):
    req = urllib.request.Request(HQ_URL + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"Content-Type": "application/json", "X-HQ": "1", "X-HQ-Service": HQ_KEY})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def passphrase_matches(text: str) -> bool:
    words = re.sub(r"[^a-z\s]", " ", (text or "").lower()).split()
    joined = " ".join(words)
    if " ".join(PASSPHRASE) in joined or "".join(PASSPHRASE) in joined.replace(" ", ""):
        return True
    n = len(PASSPHRASE)
    for i in range(len(words) - n + 1):
        if all(difflib.SequenceMatcher(None, words[i + k], PASSPHRASE[k]).ratio() >= 0.75 for k in range(n)):
            return True
    return False


class PassphraseGate(FrameProcessor):
    """Nothing reaches the model until the passphrase is heard. 3 misses -> goodbye and hang up."""

    def __init__(self, on_locked_out):
        super().__init__()
        self.ok = False
        self.tries = 0
        self.on_locked_out = on_locked_out

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if not self.ok and direction == FrameDirection.DOWNSTREAM and isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
            if isinstance(frame, InterimTranscriptionFrame):
                return
            if passphrase_matches(frame.text):
                self.ok = True
                logger.info("Twin: passphrase accepted")
                await self.push_frame(TTSSpeakFrame("Thanks Krish, you're in. What's on your mind?"))
            else:
                self.tries += 1
                logger.info(f"Twin: passphrase miss {self.tries}/3")
                if self.tries >= 3:
                    await self.push_frame(TTSSpeakFrame("Sorry, I can't verify you. Goodbye."))
                    await self.on_locked_out()
                else:
                    await self.push_frame(TTSSpeakFrame("Sorry, I didn't get that. Please say the passphrase again."))
            return
        await self.push_frame(frame, direction)


TOOLS = [
    FunctionSchema(name="search_files", description="Find a file, video, sheet or document on Krish's PC. Use for any 'where is' question.",
                   properties={"query": {"type": "string", "description": "What to look for, in a few words"}}, required=["query"]),
    FunctionSchema(name="ask_ceo_twin", description="Facts about Galaxy Home Automation from Krish's own files: prices, clients, warranty, policies, suppliers.",
                   properties={"question": {"type": "string"}}, required=["question"]),
    FunctionSchema(name="ask_claude", description="Hard thinking or anything needing deep analysis. Costs about 34 cents; use when it matters.",
                   properties={"task": {"type": "string"}}, required=["task"]),
    FunctionSchema(name="session_new", description="Open a new parallel Claude session (becomes the active one). Optionally start it on a task.",
                   properties={"name": {"type": "string", "description": "Short name, optional"},
                               "task": {"type": "string", "description": "What it should start working on, optional"}}, required=[]),
    FunctionSchema(name="session_send", description="Give real work to a session (build, fix, research, write, run). It runs in the background. Omit session for the active one.",
                   properties={"message": {"type": "string", "description": "The full task, self-contained"},
                               "session": {"type": "string", "description": "first, second, third, a name, or empty for active"}}, required=["message"]),
    FunctionSchema(name="session_list", description="Status of all sessions: what each is doing or has finished.", properties={}, required=[]),
    FunctionSchema(name="session_status", description="Update on one session.",
                   properties={"session": {"type": "string", "description": "first, second, third, a name, or empty for active"}}, required=[]),
    FunctionSchema(name="session_switch", description="Make a session the active one.",
                   properties={"session": {"type": "string"}}, required=["session"]),
    FunctionSchema(name="session_details", description="The longer result of a finished session.",
                   properties={"session": {"type": "string"}}, required=[]),
    FunctionSchema(name="add_todo", description="Add a to-do to Krish's list.",
                   properties={"text": {"type": "string"}}, required=["text"]),
    FunctionSchema(name="end_call", description="Say goodbye and hang up, only when Krish says he is done.",
                   properties={"goodbye": {"type": "string"}}, required=["goodbye"]),
]
FILLER = {"search_files": "Let me look through your files.", "ask_ceo_twin": "One second, checking your records.",
          "ask_claude": "Give me a moment, I'm thinking this through properly.", "add_todo": "Adding that."}
SESSION_TOOLS = ("session_new", "session_send", "session_list", "session_status", "session_switch", "session_details")
TOOL_ARG = {"search_files": "query", "ask_ceo_twin": "question", "ask_claude": "task", "add_todo": "text"}
TOOL_NAME = {"search_files": "files", "ask_ceo_twin": "twin", "ask_claude": "deep", "add_todo": "todo"}


CONTEXT_CACHE = "/data/twin_context.json"
_ctx: dict = {"system": None}


def _refresh_context() -> bool:
    """Pull the live HQ context (slow: 3-12 s) and keep it for the next call. Never called on the call path."""
    try:
        system = _hq("GET", "/api/voice/phone-context", None, 90).get("system")
        if not system:
            return False
        _ctx["system"] = system
        try:
            with open(CONTEXT_CACHE, "w", encoding="utf-8") as f:
                json.dump({"system": system, "at": time.time()}, f)
        except OSError:
            pass
        return True
    except Exception as exc:
        logger.warning(f"Twin: context refresh failed ({exc})")
        return False


def _load_cached_context() -> str | None:
    if _ctx["system"]:
        return _ctx["system"]
    try:
        with open(CONTEXT_CACHE, encoding="utf-8") as f:
            _ctx["system"] = json.load(f).get("system")
    except (OSError, ValueError):
        pass
    return _ctx["system"]


async def context_refresher() -> None:
    """Started once by main.py: keeps the twin's context warm so answering a call never waits on HQ."""
    while True:
        await asyncio.to_thread(_refresh_context)
        await asyncio.sleep(600)


async def run_twin_conversation(audio: CallAudio, hangup_requested: asyncio.Event, remote_ended: asyncio.Event,
                                answered: asyncio.Event) -> list[dict]:
    call_id = "phone" + uuid.uuid4().hex[:10]
    # Never block the greeting on HQ: on 6 Oct 2026 the context fetch took 12-15 s, the line was silent and Krish hung up.
    system = _load_cached_context() or FALLBACK_PROMPT
    hq_up = True   # tools fail soft per call, so keep them on even if the context was not cached yet
    if system is FALLBACK_PROMPT:
        asyncio.create_task(asyncio.to_thread(_refresh_context))

    transport = SipTransport(audio, TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                                                    audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(sample_rate=SAMPLE_RATE,
                                                      params=VADParams(confidence=0.6, start_secs=0.15, stop_secs=0.2, min_volume=0.4)))
    stt = GroqSTTService(api_key=load_keys()[0], http_client=groq_http_client(),
                         settings=GroqSTTService.Settings(model=os.getenv("GROQ_STT_MODEL", "whisper-large-v3"),
                                                          prompt="Krish, Galaxy, Galaxy blue, Vitrum, Elysia, Ketan, Smita, TOPZCAB, GTM, LinkedIn.",
                                                          language=Language.EN))
    llm = RotatingGroqLLMService(api_key=load_keys()[0], settings=GroqLLMService.Settings(
        model=os.getenv("TWIN_MODEL", "openai/gpt-oss-120b"), system_instruction=system, temperature=0.5, max_completion_tokens=400))
    tts = EdgeTTSService(voice=os.getenv("TWIN_VOICE", "en-US-AvaMultilingualNeural"), sample_rate=SAMPLE_RATE)

    context = LLMContext(tools=ToolsSchema(standard_tools=TOOLS if hq_up else [TOOLS[-1]]))
    user_agg, assistant_agg = LLMContextAggregatorPair(context, user_params=LLMUserAggregatorParams(
        user_turn_strategies=UserTurnStrategies(stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.7)]),
        user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()]))

    worker_ref: dict = {}

    async def locked_out():
        hangup_requested.set()
        await asyncio.sleep(2.5)
        await worker_ref["w"].queue_frames([EndTaskFrame()])

    gate = PassphraseGate(locked_out)
    pipeline = Pipeline([transport.input(), vad, stt, gate, user_agg, llm, tts, transport.output(), assistant_agg])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    worker_ref["w"] = worker
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    async def tool(params: FunctionCallParams):
        name = params.function_name
        arg = (params.arguments or {}).get(TOOL_ARG.get(name, ""), "")
        if name not in SESSION_TOOLS:
            await params.llm.push_frame(TTSSpeakFrame(FILLER.get(name, "One second.")))
        try:
            body = {"name": name, "args": params.arguments or {}} if name in SESSION_TOOLS else {"name": TOOL_NAME[name], "arg": arg}
            r = await asyncio.to_thread(_hq, "POST", "/api/voice/phone-tool", body, 300)
            await params.result_callback({"ok": True, "result": (r.get("result") or "")[:3000]})
        except Exception as exc:
            await params.result_callback({"ok": False, "error": f"HQ tool failed: {exc}"})

    async def end_call(params: FunctionCallParams):
        goodbye = (params.arguments or {}).get("goodbye") or "Talk soon, Krish."
        await params.result_callback({"ok": True}, properties=FunctionCallResultProperties(run_llm=False))
        await params.llm.push_frame(TTSSpeakFrame(goodbye))
        await params.llm.push_frame(EndTaskFrame(), FrameDirection.UPSTREAM)
        hangup_requested.set()

    for n in list(TOOL_ARG) + list(SESSION_TOOLS):
        llm.register_function(n, tool)
    llm.register_function("end_call", end_call)

    async def _greet():
        await answered.wait()
        await worker.queue_frames([TTSSpeakFrame("Hi, Galaxy here. Please say your passphrase.")])

    @worker.event_handler("on_pipeline_started")
    async def _started(_w, _f):
        asyncio.create_task(_greet())

    async def _watchdog():
        done = asyncio.create_task(remote_ended.wait())
        try:
            await asyncio.wait_for(asyncio.shield(done), timeout=MAX_SECONDS)
        except asyncio.TimeoutError:
            hangup_requested.set()
        finally:
            done.cancel()
        await worker.cancel()

    wd = asyncio.create_task(_watchdog())
    started = time.time()
    try:
        await runner.run()
    finally:
        wd.cancel()

    turns = _transcript(context)
    if hq_up and gate.ok and turns:
        try:
            await asyncio.to_thread(_hq, "POST", "/api/voice/phone-log",
                                    {"call": call_id, "turns": turns, "seconds": int(time.time() - started)}, 120)
        except Exception as exc:
            logger.warning(f"Twin: could not save the call to HQ: {exc}")
    return turns
