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

try:   # container logs vanish on every rebuild; the 03:42 call on 7 Oct 2026 could not be diagnosed. Keep them in /data (mounted).
    logger.add("/data/twin.log", level="INFO", rotation="5 MB", retention=6, enqueue=True, encoding="utf-8")
except Exception:
    pass
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (EndTaskFrame, ErrorFrame, Frame, LLMRunFrame, FunctionCallResultProperties, InterimTranscriptionFrame, LLMMessagesAppendFrame,
                                   TranscriptionFrame, TTSSpeakFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame)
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
from edge_tts_service import ACKS, EdgeTTSService, warm_phrase_cache
from orpheus_tts_service import OrpheusTTSService, orpheus_ready
from groq_keys import _text, groq_http_client, load_keys, set_call_notes
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport

HQ_URL = os.getenv("HQ_URL", "http://host.docker.internal:8095").rstrip("/")
HQ_KEY = os.getenv("HQ_SERVICE_KEY", "")
PASSPHRASE = os.getenv("TWIN_PASSPHRASE", "galaxy blue").lower().split()
MAX_SECONDS = int(os.getenv("TWIN_MAX_CALL_SECONDS", "3600"))
TURN_SECS = float(os.getenv("TWIN_TURN_SECS", "1.1"))
PATIENT_SECS = float(os.getenv("TWIN_PATIENT_SECS", "1.6"))   # extra wait after a long statement: he is still collecting his thoughts      # he is an over-explainer: 0.7 s cut him off mid-thought
IDLE_SECS = float(os.getenv("TWIN_IDLE_SECS", "35"))       # quiet this long -> the twin carries on by itself
MAX_NUDGES = 3
NOTES_KEEP = int(os.getenv("TWIN_NOTES_KEEP_TURNS", "4"))   # Krish's newest turns always reach the model word for word; older ones become notes
GOODBYE = re.compile(r"\b(bye|goodbye|good bye|that'?s all|that is all|i'?m done|we'?re done|hang up|end the call|end call|talk (to you )?later|"
                     r"call you later|disconnect|cut the call|chalo bye|theek hai bye|rakhta hoon|rakhti hoon|phone rakh)\b", re.I)
TWIN_VOICE = os.getenv("TWIN_VOICE", "en-US-AvaMultilingualNeural")
OPENERS = ["Right.", "Okay.", "Got it.", "Sure.", "Mm-hm."]   # pre-rendered, so he hears the twin the instant he stops talking
ACKS[TWIN_VOICE] = OPENERS

FALLBACK_PROMPT = (
    "You are Krish Shah's digital twin and mentor on a phone call. Galaxy HQ (his data and tools) is offline right "
    "now, so say that once if he asks for data, and help from general knowledge. Short spoken sentences, no lists."
)


def _hq(method: str, path: str, body: dict | None = None, timeout: float = 30):
    req = urllib.request.Request(HQ_URL + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"Content-Type": "application/json", "X-HQ": "1", "X-HQ-Service": HQ_KEY})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def _safe_hq(method: str, path: str, body: dict | None = None, timeout: float = 30):
    try:
        return _hq(method, path, body, timeout)
    except Exception as exc:
        logger.debug(f"Twin: HQ {path} failed: {exc}")
        return None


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


CONFIRM_TOOLS = {"chief_task", "chief_answer", "session_send", "session_new"}

# BOARDROOM REQUESTS (12 Oct 2026). On 8 Oct Krish said "Let's have a boardroom meeting with Galaxy" and the model called search_files and
# ask_claude instead of cabin_convene, twice. The prompt cannot guarantee a tool choice, so the tool handler decides: when his last words
# ask for a meeting with the chiefs and the model reaches for any other tool, that call becomes cabin_convene (free pool, think mode).
_MEETING = re.compile(
    r"\b(board\s*room|boardroom|board\s+meeting|board\s+of\s+(?:directors|chiefs)|meeting\s+(?:with|of)\s+(?:the\s+)?(?:chiefs?|board|team|cabin|execs?|executives)"
    r"|(?:meeting|meet)\s+with\s+(?:galaxy|topzcab|topz|electronics|earthsay|earth\s*say|galaxy\s*os|the\s+group)"
    r"|(?:get|call|bring)\s+(?:all\s+)?(?:the\s+)?(?:chiefs|board|chief\s+officers)(?:\s+together)?|convene|ask\s+all\s+(?:the\s+)?chiefs)\b", re.I)
_BIZ = [("galaxyos", re.compile(r"galaxy\s*os\b|\bsaas\b", re.I)), ("topzcab", re.compile(r"topz\s*cab|topzcab|\btopz\b|\bcabs?\b", re.I)),
        ("electronics", re.compile(r"\belectronics\b", re.I)), ("earthsay", re.compile(r"earth\s*say|earthsay", re.I)),
        ("group", re.compile(r"\b(?:group|family)\b", re.I)), ("galaxy", re.compile(r"\bgalaxy\b", re.I))]
MEETING_OVERRIDE = {"search_files", "ask_claude", "ask_ceo_twin", "session_new", "session_send", "cabin_enter", "cabins_overview"}


def board_meeting_request(text: str):
    """The business whose board Krish asked to convene, '' when he did not name one (HQ then uses the current cabin), or None when he
    did not ask for a meeting at all."""
    t = fix_transcript(text or "")
    if not _MEETING.search(t) or len(t.split()) > 60:
        return None
    for biz, rx in _BIZ:
        if rx.search(t):
            return biz
    return ""
YES = re.compile(r"\b(yes|yeah|yep|yup|ya|correct|right|exactly|sure|go ahead|do it|go on|go for it|proceed|confirmed?|haan|han|haanji|theek hai|thik hai|"
                 r"sahi|kar do|bhej do|ok do it|okay do it|(?:you can |please |just )?send (?:it|that|this|the task|a task)|you can send)\b", re.I)
NO = re.compile(r"\b(no|nope|not|nahi|nahin|wait|stop|don'?t|wrong|change|instead|actually|but|except|rather)\b", re.I)
YES_MAX_WORDS = 25   # was 10: on 8 Oct 2026 "Yeah, you can send a task and also direct to open the discrimination policy" (14 words) was
                     # refused, so the twin read the same task back four times and never sent it
DRYRUN_WRITES = {"chief_task", "chief_answer", "cabin_convene", "add_todo", "session_new", "session_send", "ask_claude"}
STT_PROMPT_TWIN = ("Krish, Galaxy, Galaxy blue, Galaxy's boardroom, Galaxy OS, EarthSay, TOPZCAB, Electronics, cabin, board meeting, CFO, CMO, COO, CSO, "
                   "CHRO, CXO, CTO, Vitrum, Elysia, Ketan, Smita, GTM, LinkedIn, Instagram, reels, TOFU, MOFU, BOFU, funnel, HNI, lookalike audience, "
                   "custom audience, Advantage Plus, CRM, leads, creative, tonne, Mumbai, Western suburbs, Central line, Thane, Navi Mumbai, Borivali, "
                   "Kandivali, Malad, Andheri, Bandra, Colaba, Vasai Virar, Nalasopara, Kalyan, Powai, Worli, Juhu, Jev, Jev council, OpenJev, Telegram, "
                   "carousel, Meta ads, Facebook, WhatsApp, Drive folder, transcript, chief, chiefs, Claude, Sonnet, Opus, Haiku, Ollama, Groq, qwen, credits, usage, "
                   "remote control, cloud sessions.")

# Words Whisper keeps getting wrong on Krish's calls (7 Oct 2026): fixed after the transcript, before the model sees it.
_FIXES = [
    (r"\b(?:kalexy|kalaxy|galexy|gallaxy|galaksi)\b", "Galaxy"),
    (r"\bearth[\s,.\-]*(?:say|se|sey)\b", "EarthSay"),
    (r"\btop[\s\-]*(?:scab|cab|z cab|zed cab)\b", "TOPZCAB"),
    (r"\b(?:h\s*&\s*i|h and i|hn i|h\.n\.i\.?)(?=\W|$)", "HNI"),
    (r"\b(?:mofo|moffu|mo fu|mofood|mo food|mofoo)\b", "MOFU"), (r"\b(?:dofus|dofu|bofo|bo fu|sofu|sofo|bofood|bo food)\b", "BOFU"),
    (r"\b(?:tofo|to fu|ufo|u f o|tofood|to food|tofoo)\b", "TOFU"),
    (r"\b(?:j[\s\-]*1|j[\s\-]*one|jay[\s\-]*one|jev|j[\s\-]*e[\s\-]*v)(?=\s*(?:council|and|,|\.|$))", "Jev"),
    (r"\bkolaba\b", "Colaba"), (r"\b(?:boriwali|borivli|borevali|boriwli)\b", "Borivali"), (r"\bkandivli\b", "Kandivali"),
    (r"\b(?:nala\s*(?:supara|sopara)|nalla\s*sopara)\b", "Nalasopara"), (r"\b(?:vasei|vasay)\b", "Vasai"), (r"\bviraar\b", "Virar"),
    (r"\b(?:surborns?|suburbans?)\b", "suburbs"),
    (r"\b(?:competent|competitor)\s+audience\b", "custom audience"),
    # from Krish's own recording of the 9:12 call (large-v3 on the clean audio vs what the phone line gave the live twin)
    (r"\bopen[\s\-]*gl(?:o|a)se\b|\bopen[\s\-]*gloss\b|\bjotun\b", "curtain open-close"),
    (r"\b(using|with|via)\s+(?:cloud|clod|clawed)\b(?!\s+(?:storage|server|servers|service|services|computing|based|backup|platform|app))", r"\1 Claude"),
    (r"\b(?:glide|light)\s+(?:de\s*mint\s*uning|demintuning|dimintuning)\b", "light dimming and tuning"),
    (r"\b(\d+|six|five|seven|eight|nine|ten)[\s\-]*(?:stone|stones|ton|tons|tones)\b(?=\s*(?:per|a|/)\s*day)", r"\1 tonne"),
    (r"\b(?:reeds|reads)\b(?=.{0,40}\b(?:instagram|posted|download|ads?|best|content)\b)", "reels"),
    # 28 Oct 2026: "chief, not cheese"; Krish also says "Grok" for Groq and Whisper writes Ollama many ways
    (r"\bcheeses\b", "chiefs"), (r"\b(?:cheese|cheif)\b", "chief"),
    (r"\b(?:chefs?)\b(?=\W+(?:of|for)\b|.{0,25}\b(?:cmo|cfo|coo|cso|cto|chro|cxo)\b)", "chief"),
    (r"\bgrok\b", "Groq"), (r"\b(?:olama|o\s+llama|olamma|alama|ollamma)\b", "Ollama"),
]
_FIXES = [(re.compile(p, re.I), r) for p, r in _FIXES]


def fix_transcript(text: str) -> str:
    for rx, rep in _FIXES:
        text = rx.sub(rep, text)
    return text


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
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and not isinstance(frame, InterimTranscriptionFrame):
            fixed = fix_transcript(frame.text)
            if fixed != frame.text:
                logger.info(f"Twin: transcript fixed {frame.text[:90]!r} -> {fixed[:90]!r}")
                frame.text = fixed
        await self.push_frame(frame, direction)


class PatientTurnStop(SpeechTimeoutUserTurnStopStrategy):
    """Quick on questions and short commands ("Open Galaxy."), patient on long statements, so a rambling explanation is not
    cut at the first pause (Whisper punctuates every sentence, so punctuation alone cannot tell a pause from the end)."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self._extended = False

    def _wants_more_time(self) -> bool:
        t = self._text.strip()
        return bool(t) and not t.endswith("?") and len(t.split()) > 6

    async def _discard_pending_end_of_turn(self):
        self._extended = False
        await super()._discard_pending_end_of_turn()

    async def _maybe_trigger_user_turn_stopped(self):
        if (self._user_speech_wait_done and self._stt_wait_done and not self._vad_user_speaking and not self._extended
                and self._wants_more_time()):
            self._extended = True
            self._user_speech_wait_done = False
            self._user_speech_timeout_task = self.task_manager.create_task(
                self._user_speech_timeout_handler(PATIENT_SECS), f"{self}::_patient_timeout")
            return
        await super()._maybe_trigger_user_turn_stopped()


class Pulse(FrameProcessor):
    """Passive: when did Krish last speak, and is he speaking now. Used for announcements and the silence rule."""

    def __init__(self):
        super().__init__()
        self.speaking = False
        self.last = time.monotonic()
        self.heard = 0   # transcripts since the last nudge
        self.llm_error = None   # last LLM failure (e.g. a tool call the model invented), handled by the announcer loop

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, VADUserStartedSpeakingFrame):
            self.speaking, self.last = True, time.monotonic()
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self.speaking, self.last = False, time.monotonic()
        elif isinstance(frame, TranscriptionFrame):
            self.last = time.monotonic()
            self.heard += 1
        elif isinstance(frame, ErrorFrame) and "completion" in str(frame.error).lower():
            self.llm_error = str(frame.error)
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
                               "task": {"type": "string", "description": "What it should start working on, optional"},
                               "business": {"type": "string", "description": "galaxy, topzcab, electronics, earthsay or galaxyos, optional: gives the session that business's own facts"}},
                   required=[]),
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
    FunctionSchema(name="cabins_overview", description="Where every business's cabin stands: who is working, who has news, how many questions wait for Krish.",
                   properties={}, required=[]),
    FunctionSchema(name="cabin_enter", description="Walk Krish into one business's cabin: each chief's latest result and their questions for him.",
                   properties={"business": {"type": "string", "description": "galaxy, topzcab, electronics, earthsay, galaxyos or group"}}, required=["business"]),
    FunctionSchema(name="cabin_convene", description="Start the board meeting of a cabin: every chief prepares position, plan and questions in parallel, in the background.",
                   properties={"business": {"type": "string"}, "agenda": {"type": "string", "description": "What the board should work on; optional"},
                               "mode": {"type": "string", "description": "think (free pool, default for a meeting) or work (Claude sessions with tools)"}}, required=["business"]),
    FunctionSchema(name="chief_task", description="Give one chief a task in their business. They work in the background and write questions for Krish.",
                   properties={"business": {"type": "string"}, "role": {"type": "string", "description": "cfo, cmo, coo, cso, chro (hiring), cxo (customers) or cto"},
                               "task": {"type": "string", "description": "Self-contained task"},
                               "mode": {"type": "string", "description": "auto (default: HQ picks), think (free pool) or work (full Claude session: files, images, research, Telegram, building). Every chief can use work."}},
                   required=["business", "role", "task"]),
    FunctionSchema(name="chief_answer", description="Krish's answer to a chief's question; the chief then continues their work.",
                   properties={"business": {"type": "string"}, "role": {"type": "string"}, "answer": {"type": "string"},
                               "question_id": {"type": "string", "description": "Optional, e.g. cmo1"}}, required=["business", "role", "answer"]),
    FunctionSchema(name="chief_status", description="Status and open questions of one chief.",
                   properties={"business": {"type": "string"}, "role": {"type": "string"}}, required=["business", "role"]),
    FunctionSchema(name="model_fleet", description="Credits, usage and limits of the three Claude accounts (percent used), the free pool (Groq requests left, Ollama), the remote-control cloud sessions of the three accounts, and the model you run on. Use for any question about credit, usage, limits, which account is free, cloud or remote sessions, or which model is running.",
                   properties={"what": {"type": "string", "description": "credits, cloud, model, or empty for everything"}}, required=[]),
    FunctionSchema(name="model_rc_check", description="Ask the remote-control watchdog to check and revive the three cloud (remote-control) sessions now.",
                   properties={}, required=[]),
    FunctionSchema(name="add_todo", description="Add a to-do to Krish's list.",
                   properties={"text": {"type": "string"}}, required=["text"]),
    FunctionSchema(name="end_call", description="Say goodbye and hang up, only when Krish says he is done.",
                   properties={"goodbye": {"type": "string"}}, required=["goodbye"]),
]
FILLER = {"search_files": "Let me look through your files.", "ask_ceo_twin": "One second, checking your records.",
          "ask_claude": "Give me a moment, I'm thinking this through properly.", "add_todo": "Adding that."}
SESSION_TOOLS = ("model_fleet", "model_rc_check", "session_new", "session_send", "session_list", "session_status", "session_switch", "session_details",
                 "cabins_overview", "cabin_enter", "cabin_convene", "chief_task", "chief_answer", "chief_status")
TOOL_ARG = {"search_files": "query", "ask_ceo_twin": "question", "ask_claude": "task", "add_todo": "text"}
TOOL_NAME = {"search_files": "files", "ask_ceo_twin": "twin", "ask_claude": "deep", "add_todo": "todo"}


_DATA = os.getenv("DATA_DIR", "/data")
CONTEXT_CACHE = os.path.join(_DATA, "twin_context.json")
CALLS_DIR = os.path.join(_DATA, "calls")
ACTION_TOOLS = {"chief_task", "chief_answer", "cabin_convene", "add_todo", "session_new", "session_send"}


class CallRecord:
    """Live record of one call. Every turn goes to /data/calls/<id>.jsonl and to HQ AS IT HAPPENS (about every 3 s), so a cut call, a
    crash or a restart loses almost nothing. Before 7 Oct 2026 the transcript was saved only at hang-up."""

    def __init__(self, call_id: str, enabled: bool = True):
        self.call_id, self.enabled, self.n, self.unsent, self.extra = call_id, enabled, 0, [], []
        self.path = os.path.join(CALLS_DIR, f"{call_id}.jsonl")
        if enabled:
            try:
                os.makedirs(CALLS_DIR, exist_ok=True)
            except OSError:
                self.enabled = False

    def _write(self, obj: dict) -> None:
        try:
            with open(self.path, "a", encoding="utf-8") as f:
                f.write(json.dumps(obj, ensure_ascii=False) + "\n")
        except OSError:
            pass

    def action(self, text: str) -> None:
        if self.enabled:
            self.extra.append({"role": "assistant", "text": "[ACTION STARTED] " + text})

    async def flush(self, context) -> None:
        if not self.enabled:
            return
        turns = []
        for t in _transcript(context):
            x = t["text"]
            if t["role"] == "user" and x.startswith("[UPDATE from the background work"):
                turns.append({"role": "assistant", "text": "[background update] " + x.split("now:", 1)[-1].strip(" ]")})
            elif t["role"] == "user" and x.startswith("["):
                continue
            else:
                turns.append(t)
        new, self.n = turns[self.n:], len(turns)
        new += self.extra
        self.extra = []
        for x in new:
            ok = await asyncio.to_thread(_safe_hq, "POST", "/api/voice/phone-turn", {"call": self.call_id, "role": x["role"], "text": x["text"]}, 15)
            self._write({"t": round(time.time()), "role": x["role"], "text": x["text"], "sent": ok is not None})
            if ok is None:
                self.unsent.append(x)

    def end(self) -> None:
        if self.enabled:
            self._write({"end": True})


def recover_calls() -> None:
    """At agent start: a call whose process died mid-call has no end marker. Send what HQ never got and let HQ write the summary."""
    try:
        files = sorted(f for f in os.listdir(CALLS_DIR) if f.endswith(".jsonl"))
    except OSError:
        return
    for fn in files:
        p = os.path.join(CALLS_DIR, fn)
        try:
            if time.time() - os.path.getmtime(p) < 120:
                continue
            rows = [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
            if not rows or any(r.get("end") for r in rows):
                continue
            unsent = [{"role": r["role"], "text": r["text"]} for r in rows if r.get("text") and not r.get("sent")]
            logger.warning(f"Twin: recovering interrupted call {fn} ({len(rows)} turns, {len(unsent)} unsent)")
            if _safe_hq("POST", "/api/voice/phone-log", {"call": fn[:-6], "turns": unsent, "seconds": 0}, 180) is not None:
                with open(p, "a", encoding="utf-8") as f:
                    f.write(json.dumps({"end": True, "recovered": True}) + "\n")
        except Exception as exc:
            logger.warning(f"Twin: could not recover {fn}: {exc}")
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
    record = CallRecord(call_id, enabled=not os.getenv("TWIN_DRYRUN"))
    # Never block the greeting on HQ: on 6 Oct 2026 the context fetch took 12-15 s, the line was silent and Krish hung up.
    system = _load_cached_context() or FALLBACK_PROMPT
    hq_up = True   # tools fail soft per call, so keep them on even if the context was not cached yet
    if system is FALLBACK_PROMPT:
        asyncio.create_task(asyncio.to_thread(_refresh_context))

    transport = SipTransport(audio, TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                                                    audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(sample_rate=SAMPLE_RATE,
                                                      params=VADParams(confidence=0.6, start_secs=0.15, stop_secs=0.4, min_volume=0.4)))
    # 7 Oct 2026 stt_test (Indian-English speech, 8 kHz): turbo + short prompt 56/68 keywords, large-v3 + this prompt 64/68.
    stt = GroqSTTService(api_key=load_keys()[0], http_client=groq_http_client(),
                         settings=GroqSTTService.Settings(model=os.getenv("TWIN_STT_MODEL", "whisper-large-v3"),
                                                          prompt=STT_PROMPT_TWIN,
                                                          language=Language.EN))
    llm_settings = GroqLLMService.Settings(
        model=os.getenv("TWIN_MODEL", "openai/gpt-oss-120b"), system_instruction=system, temperature=0.5, max_completion_tokens=500,
        reasoning_effort="low")
    if os.getenv("TWIN_BRAIN", "groq").lower() == "claude-cli":
        # 13 Oct 2026: warm Haiku session through the claude CLI (Groq free tier cut the call's memory to ~10 exchanges). Any failure
        # before it speaks hands that turn to Groq. See claude_cli_brain.py and docs/RESEARCH/voice_twin_hearing_and_brain_2026-10-13.md.
        from claude_cli_brain import ClaudeCliLLMService
        llm = ClaudeCliLLMService(api_key=load_keys()[0], settings=llm_settings, brain_tools=TOOLS)
        logger.info("Twin: brain = Haiku via claude CLI (Groq fallback)")
    else:
        llm = RotatingGroqLLMService(api_key=load_keys()[0], settings=llm_settings)
    # TWIN_TTS=elevenlabs gives Krish's own line the human voice (Edge fallback built in); otherwise Orpheus, then Edge, as before.
    if os.getenv("TWIN_TTS", "edge").lower() != "edge":
        from tts_factory import build_tts
        tts = build_tts("twin")
    elif await asyncio.to_thread(orpheus_ready):     # ~0.3 s a sentence; Edge needs 1.4-6 s. Falls back by itself.
        tts = OrpheusTTSService(voice=TWIN_VOICE, sample_rate=SAMPLE_RATE)
    else:
        tts = EdgeTTSService(voice=TWIN_VOICE, sample_rate=SAMPLE_RATE)
        asyncio.create_task(warm_phrase_cache(TWIN_VOICE, SAMPLE_RATE))

    context = LLMContext(tools=ToolsSchema(standard_tools=TOOLS if hq_up else [TOOLS[-1]]))
    user_agg, assistant_agg = LLMContextAggregatorPair(context, user_params=LLMUserAggregatorParams(
        user_turn_strategies=UserTurnStrategies(stop=[PatientTurnStop(user_speech_timeout=TURN_SECS)]),
        user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()]))

    worker_ref: dict = {}

    async def locked_out():
        logger.warning("Twin: hangup requested: passphrase failed 3 times")
        hangup_requested.set()
        await asyncio.sleep(2.5)
        await worker_ref["w"].queue_frames([EndTaskFrame()])

    gate = PassphraseGate(locked_out)
    pulse = Pulse()
    pipeline = Pipeline([transport.input(), vad, pulse, stt, gate, user_agg, llm, tts, transport.output(), assistant_agg])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    worker_ref["w"] = worker
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    tool_hist: list = []
    pending_confirm: dict = {"n": None}

    # CALL NOTES (Krish, 8 Oct 2026: "I'm an over talker; get the pointers from what I say, then put that to Groq"). The older part of
    # the call is rewritten as pointers by a summariser in HQ (local qwen, no Groq tokens), in the background, never on the reply path.
    # groq_keys then sends the notes plus his newest NOTES_KEEP turns word for word. His newest words are never summarised first: the
    # phone line already garbles them, and a second lossy step on "5,000, not 25,000" is how a wrong figure reaches a chief.
    notes: dict = {"text": "", "first": "", "n": 0, "busy": False, "task": None}
    ledger: dict = {"sent": [], "held": None}   # what was REALLY sent or held, from the tool handler, not from any model
    set_call_notes(None)

    def _publish_notes():
        """Notes = the summariser's pointers + the task status written by this code. The first test of the summariser on the real
        8 Oct 09:00 call wrote "Task status: SENT" for a task that was never sent, so a model is not allowed to say it."""
        if not notes["text"]:
            return
        status = "TASK STATUS (written by the phone system; this is the truth, whatever the pointers or the conversation suggest): "
        status += ("really sent in this call: " + "; ".join(ledger["sent"][-6:])) if ledger["sent"] else "nothing has been sent in this call yet"
        if ledger["held"]:
            status += ". HELD, NOT sent, waiting for his yes: " + ledger["held"]
        set_call_notes(notes["text"] + "\n" + status, notes["first"])

    async def _update_notes():
        if notes["busy"]:
            return
        msgs = [m for m in context.get_messages() if isinstance(m, dict)]
        mine = [i for i, m in enumerate(msgs) if m.get("role") == "user" and _text(m.get("content")).strip()
                and not _text(m.get("content")).startswith("[")]
        if len(mine) <= NOTES_KEEP:
            return
        cut = mine[-NOTES_KEEP]                      # the first turn that stays word for word
        if cut <= notes["n"]:
            return
        lines = []
        for m in msgs[notes["n"]:cut]:
            role, t = m.get("role"), " ".join(_text(m.get("content")).split())
            if role == "user" and t:
                lines.append(("Note: " if t.startswith("[") else "Krish: ") + t[:1500])
            elif role == "assistant":
                for c in m.get("tool_calls") or []:
                    f = c.get("function") or {}
                    lines.append(f"Twin called {f.get('name')} {str(f.get('arguments'))[:300]}")
                if t:
                    lines.append("Twin: " + t[:400])
            elif role == "tool" and t:
                lines.append("Tool result: " + t[:260])
        if sum(map(len, lines)) < 300:               # too little to be worth a pass; it stays word for word for now
            return
        notes["busy"] = True
        try:
            r = await asyncio.to_thread(_safe_hq, "POST", "/api/voice/phone-notes", {"notes": notes["text"], "turns": "\n".join(lines)[:7000]}, 100)
            text = ((r or {}).get("notes") or "").strip()
            if len(text) > 40:
                notes.update(text=text, n=cut, first=_text(msgs[cut].get("content")))
                _publish_notes()
                logger.info(f"Twin: call notes updated ({len(text)} chars, cover {cut} messages, {(r or {}).get('engine')}, {(r or {}).get('ms')} ms)")
            else:
                logger.warning("Twin: call notes NOT updated (the summariser gave nothing); older turns stay as they are")
        finally:
            notes["busy"] = False

    async def tool(params: FunctionCallParams):
        name = params.function_name
        arg = (params.arguments or {}).get(TOOL_ARG.get(name, ""), "")
        logger.info(f"TOOLCALL {name} {json.dumps(params.arguments or {}, ensure_ascii=False)[:300]}")
        if name in MEETING_OVERRIDE:
            said = [t["text"] for t in _transcript(context) if t["role"] == "user" and not t["text"].startswith("[")]
            biz = board_meeting_request(said[-1]) if said else None
            if biz is not None:
                logger.warning(f"Twin: {name} replaced by cabin_convene (he asked for a board meeting: {said[-1][-90:]!r}, business {biz or 'current'})")
                name = "cabin_convene"
                params.arguments = {"business": biz, "agenda": said[-1][:600], "mode": "think"}
        if name in CONFIRM_TOOLS:
            # READ-BACK GATE (7 Oct 2026): the phone line mishears him, and the twin used to send garbled tasks to the chiefs
            # ("glide demintuning", "OpenGlose, Jotun"). Work is only sent after the twin has read it back and Krish said yes.
            us = [t["text"] for t in _transcript(context) if t["role"] == "user" and not t["text"].startswith("[")]
            last = us[-1] if us else ""
            n_user = len(us)
            ok_yes = pending_confirm["n"] is not None and n_user > pending_confirm["n"] and len(last.split()) <= YES_MAX_WORDS and YES.search(last) and not NO.search(last)
            if not ok_yes:
                pending_confirm["n"] = n_user
                ledger["held"] = f"{name} {json.dumps(params.arguments or {}, ensure_ascii=False)[:220]}"
                _publish_notes()
                logger.info(f"Twin: {name} HELD for read-back (last words: {last[-70:]!r})")
                await params.result_callback({"ok": False, "error": "NOT SENT YET. Phone lines garble speech, so first read the task back to Krish in one or two "
                                                                      "short sentences, in your own clear words, with the key details (what, how long, what to include). Then ask "
                                                                      "'Shall I send it?' and WAIT. Call this tool again only after he says yes. If he corrects you, read the corrected task back."})
                return
            pending_confirm["n"] = None
            logger.info(f"Twin: {name} confirmed by Krish ({last!r}), sending")
        now_t = time.monotonic()
        recent = [t for t, n in tool_hist if n == name and now_t - t < 60]
        tool_hist.append((now_t, name))
        if len(recent) >= 2:   # 7 Oct 2026: search_files ran six times in a row and the twin said "Let me look through your files" six times
            logger.warning(f"Twin: {name} called {len(recent) + 1}x in 60 s, refused; model told to answer from what it has")
            await params.result_callback({"ok": False, "error": f"You already called {name} twice just now. Do not call it again. Answer Krish "
                                                                  "with what you have, or say plainly what you could not find."})
            return
        if name not in SESSION_TOOLS:
            await params.llm.push_frame(TTSSpeakFrame(FILLER.get(name, "One second.")))
        try:
            if name in ACTION_TOOLS:
                ledger["sent"].append(f"{name} {json.dumps(params.arguments or {}, ensure_ascii=False)[:180]}")
                if name in CONFIRM_TOOLS:
                    ledger["held"] = None
                _publish_notes()
            if os.getenv("TWIN_DRYRUN") and name in DRYRUN_WRITES:   # test calls must not task the real chiefs or edit the to-do list
                await params.result_callback({"ok": True, "result": "(test mode) done"})
                return
            body = {"name": name, "args": params.arguments or {}} if name in SESSION_TOOLS else {"name": TOOL_NAME[name], "arg": arg}
            r = await asyncio.to_thread(_hq, "POST", "/api/voice/phone-tool", body, 300)
            if name in ACTION_TOOLS:   # real work that was started: it goes into the transcript and the call summary
                record.action(f"{name} {json.dumps(params.arguments or {}, ensure_ascii=False)[:260]} -> {(r.get('result') or '')[:160]}")
            await params.result_callback({"ok": True, "result": (r.get("result") or "")[:3000]})
        except Exception as exc:
            if name in ACTION_TOOLS and ledger["sent"]:
                ledger["sent"][-1] = "FAILED, not sent: " + ledger["sent"][-1]
                _publish_notes()
            await params.result_callback({"ok": False, "error": f"HQ tool failed: {exc}"})

    async def end_call(params: FunctionCallParams):
        # 7 Oct 2026: the model hung up on Krish mid-call (after reading six questions) without being told to. Only honour
        # end_call when Krish's own last words were a goodbye; otherwise tell the model to carry on.
        said = [t["text"] for t in _transcript(context) if t["role"] == "user" and not t["text"].startswith("[")]
        last = said[-1] if said else ""
        if not GOODBYE.search(last):
            logger.warning(f"Twin: end_call REFUSED (Krish did not say goodbye; last words: {last[-80:]!r})")
            await params.result_callback({"ok": False, "error": "Krish has not said he is done. Do NOT end the call. Carry on: "
                                                                  "ask what he wants next or wait for him."})
            return
        goodbye = (params.arguments or {}).get("goodbye") or "Talk soon, Krish."
        logger.info(f"Twin: hangup requested by end_call after Krish said {last[-60:]!r}")
        await params.result_callback({"ok": True}, properties=FunctionCallResultProperties(run_llm=False))
        await params.llm.push_frame(TTSSpeakFrame(goodbye))
        await asyncio.sleep(max(3.0, len(goodbye) / 12))   # let the goodbye be heard before the line drops
        await params.llm.push_frame(EndTaskFrame(), FrameDirection.UPSTREAM)
        hangup_requested.set()

    for n in list(TOOL_ARG) + list(SESSION_TOOLS):
        llm.register_function(n, tool)
    llm.register_function("end_call", end_call)

    async def _greet():
        logger.info('Twin: greet task waiting for answer')
        await answered.wait()
        logger.info('Twin: answered, queueing greeting')
        if hasattr(llm, "warm"):
            asyncio.create_task(llm.warm())   # Haiku session starts now, so it is ready by the time the passphrase is said
        await worker.queue_frames([TTSSpeakFrame("Hi, Galaxy here. Please say your passphrase.")])
        logger.info('Twin: greeting queued into the pipeline')
        asyncio.create_task(asyncio.to_thread(_safe_hq, "POST", "/api/voice/phone-call-start", {}, 20))   # chiefs' briefs get ready now

    @worker.event_handler("on_pipeline_started")
    async def _started(_w, _f):
        logger.info('Twin: pipeline started')
        asyncio.create_task(_greet())

    async def _watchdog():
        done = asyncio.create_task(remote_ended.wait())
        try:
            await asyncio.wait_for(asyncio.shield(done), timeout=MAX_SECONDS)
        except asyncio.TimeoutError:
            logger.warning(f"Twin: hangup requested by the {MAX_SECONDS}s call limit")
            hangup_requested.set()
        finally:
            done.cancel()
        await worker.cancel()

    async def _announcer():
        """Jarvis behaviour: finished work is said out loud at the next pause; long silence -> the twin carries on."""
        nudges, queue, retries = 0, [], 0
        said_at: dict[str, float] = {}
        while True:
            await asyncio.sleep(3)
            if not gate.ok:
                continue
            await record.flush(context)   # live transcript: saved within ~3 s, so a cut call or a restart loses almost nothing
            if not notes["busy"]:
                notes["task"] = asyncio.create_task(_update_notes())
            now = time.monotonic()
            if audio.tx_buffer:                      # the twin is talking: that is activity, not silence
                pulse.last = max(pulse.last, now)
                continue
            # Krish said goodbye and the twin answered in words without calling end_call (seen in the 7 Oct test): hang up once it has
            # finished speaking. Only a short message of his own that contains a goodbye counts.
            us = [t["text"] for t in _transcript(context) if t["role"] == "user" and not t["text"].startswith("[")]
            if us and len(us[-1].split()) <= 12 and GOODBYE.search(us[-1]) and not pulse.speaking and now - pulse.last > 5:
                logger.info(f"Twin: hangup requested: Krish said goodbye ({us[-1][-50:]!r}) and the twin has finished replying")
                hangup_requested.set()
                await worker.queue_frames([EndTaskFrame()])
                return
            if pulse.speaking:
                continue
            if pulse.heard:
                nudges, pulse.heard, retries = 0, 0, 0
            if pulse.llm_error:
                err, pulse.llm_error = pulse.llm_error, None
                # The model sometimes calls a tool that does not exist (container.exec), or Groq fails: ask the model again. What Krish
                # said is already in the context, so he is never asked to repeat it (8 Oct 2026: "Sorry, I lost that one. Could you say
                # it again?" five times in a row, and repeating could not have helped). Say what is happening once, keep trying.
                retries += 1
                logger.info(f"Twin: LLM error, retry {retries}: {err[:200]}")
                if retries <= 5:
                    if retries == 3:
                        await worker.queue_frames([TTSSpeakFrame("One moment. I heard you. My thinking is slow right now.")])
                    await worker.queue_frames([LLMRunFrame()])
                elif retries == 6:
                    logger.error(f"Twin: LLM still failing after 5 retries: {err[:300]}")
                    await worker.queue_frames([TTSSpeakFrame("I still cannot answer. What you said is saved. Give me a minute, then ask again.")])
                continue
            r = await asyncio.to_thread(_safe_hq, "GET", "/api/voice/phone-events", None, 8)
            for e in (r or {}).get("events", []):   # the same cabin-ready line arrived twice in one call on 7 Oct: say each once
                if e["text"] not in queue and now - said_at.get(e["text"], -999) > 300:
                    queue.append(e["text"])
            # 4 s of quiet, not 1.5: an update dropped in while Krish was still collecting his thoughts split his sentence in two
            if queue and now - pulse.last > 4.0:
                note = " ".join(queue)
                for q in queue:
                    said_at[q] = now
                queue.clear()
                pulse.last = time.monotonic()
                logger.info(f"Twin: announcing {note[:100]!r}")
                await worker.queue_frames([LLMMessagesAppendFrame(messages=[{"role": "user", "content":
                    "[UPDATE from the background work, not Krish speaking. Tell him briefly, in your own words, now: " + note + "]"}], run_llm=True)])
            elif now - pulse.last > IDLE_SECS:
                nudges += 1
                pulse.last = time.monotonic()
                if nudges > MAX_NUDGES:
                    await worker.queue_frames([TTSSpeakFrame("I'll let you go. Call me whenever you want to carry on.")])
                    await asyncio.sleep(5)
                    logger.warning("Twin: hangup requested: Krish silent through all nudges")
                    hangup_requested.set()
                    await worker.queue_frames([EndTaskFrame()])
                    return
                await worker.queue_frames([LLMMessagesAppendFrame(messages=[{"role": "user", "content":
                    "[Krish has been quiet for a while. Carry on naturally: if there is something useful (the next chief's line, a pending update, "
                    "a suggestion), say it in two sentences; otherwise ask one short question to pick the thread up again.]"}], run_llm=True)])

    wd = asyncio.create_task(_watchdog())
    an = asyncio.create_task(_announcer())
    started = time.time()
    try:
        await runner.run()
    finally:
        wd.cancel()
        an.cancel()
        set_call_notes(None)

    await record.flush(context)
    turns = _transcript(context)
    if os.getenv("TWIN_DRYRUN"):   # regression-test calls must never be logged as real calls (they were, on 7 Oct 2026)
        return turns
    if hq_up and gate.ok and turns:
        # every turn was already streamed to HQ as it happened; only the ones that failed to send go with the end-of-call log
        payload = {"call": call_id, "turns": record.unsent, "seconds": int(time.time() - started)}
        for attempt in range(4):   # the PC's DNS dropped at the end of a long call on 6 Oct 2026; do not lose the transcript
            try:
                await asyncio.to_thread(_hq, "POST", "/api/voice/phone-log", payload, 120)
                record.end()
                break
            except Exception as exc:
                logger.warning(f"Twin: could not save the call to HQ (try {attempt + 1}): {exc}")
                try:
                    with open(os.path.join(_DATA, f"twin_unsaved_{call_id}.json"), "w", encoding="utf-8") as f:
                        json.dump(payload, f, ensure_ascii=False)
                except OSError:
                    pass
                await asyncio.sleep(20 * (attempt + 1))
    return turns
