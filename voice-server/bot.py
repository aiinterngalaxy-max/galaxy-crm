"""The conversation pipeline for one answered call.

    phone audio (8 kHz) → Silero VAD → Groq Whisper (STT, Hindi/English)
      → Groq LLM (Karishma) → Edge TTS (hi-IN Swara) → phone audio

Everything except Silero VAD (which runs locally on CPU) is a hosted API
call, so the container stays small (~400 MB RAM during a call).
"""

from __future__ import annotations

import asyncio
import contextvars
import os
import re
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from loguru import logger
from openai import AsyncOpenAI
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    EndTaskFrame,
    Frame,
    FunctionCallResultProperties,
    InputAudioRawFrame,
    LLMContextFrame,
    LLMMessagesAppendFrame,
    STTUpdateSettingsFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
)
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
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.turns.user_mute import MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.workers.runner import WorkerRunner

from edge_tts_service import EdgeTTSService
from groq_keys import groq_http_client, load_keys
from report import audit_report
from prompts import karishma_system_prompt, opening_line, reception_opening_line, reception_system_prompt
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport

MAX_CALL_SECONDS = int(os.getenv("MAX_CALL_SECONDS", "360"))

# Whisper prompt: biases recognition toward the vocabulary and the
# Devanagari-plus-English-words style of a site report.
STT_PROMPT = (
    # Counting words first: without them, "दो" came back as "Do"/"दू" (tested
    # on 8 kHz phone audio; with them, "दो" and "दो sites" come through right).
    "एक, दो, तीन, चार sites. हिंदी या English. "
    "Galaxy Home Automation site report. आज site पर wiring, switch, panel, sensor, "
    "curtain motor का काम हुआ। Material, client, payment, installation, tomorrow."
)


def _norm(text: str) -> str:
    return " ".join("".join(ch for ch in text.lower() if ch.isalnum() or ch.isspace() or "ऀ" <= ch <= "ॿ").split())


_PROMPT_SENTENCES = [_norm(s) for s in STT_PROMPT.replace("।", ".").split(".") if len(_norm(s)) >= 20]


def _echoes_stt_prompt(text: str) -> bool:
    """True if a transcript is (almost) a sentence of STT_PROMPT — a Whisper
    hallucination, not something the employee said."""
    from difflib import SequenceMatcher

    t = _norm(text)
    return len(t) >= 20 and any(SequenceMatcher(None, t, s).ratio() >= 0.85 for s in _PROMPT_SENTENCES)


# Set by main.py for every employee call: {"enqueue": async (datetime utc) -> id, "depth": int, "scheduled": bool}.
# The schedule_callback tool uses it to queue "call me back in 30 minutes" as a new queued call.
CALLBACK_CTX: contextvars.ContextVar = contextvars.ContextVar("callback_ctx", default=None)
IST = ZoneInfo("Asia/Kolkata")
MAX_CALLBACK_DEPTH = 3  # a call that keeps being postponed is not offered another postponement


class LevelMeter(FrameProcessor):
    """Measures how loud the line is, frame by frame, so a transcript can be judged against how loud the EMPLOYEE
    normally is. The employee holds the phone to their mouth, so their voice is loud and steady; a far-off voice,
    a passing bike or a TV is much quieter at the microphone. Keeps the last 8 s of frame levels."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.frames: deque = deque()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and frame.audio:
            import audioop

            now = time.monotonic()
            self.frames.append((now, audioop.rms(frame.audio, 2)))
            while self.frames and now - self.frames[0][0] > 8.0:
                self.frames.popleft()
        await self.push_frame(frame, direction)

    def speech_level(self, window_s: float = 5.0) -> float:
        """Loudness of the loudest 15% of the last few seconds (speech, not the silence around it)."""
        now = time.monotonic()
        vals = sorted(r for t, r in self.frames if now - t <= window_s)
        if len(vals) < 5:
            return 0.0
        return float(vals[int(len(vals) * 0.85)])


def _stt_confidence(result) -> tuple[float | None, float | None]:
    """(mean avg_logprob, max no_speech_prob) from a Whisper verbose_json result, or (None, None) if absent."""
    segs = getattr(result, "segments", None)
    if segs is None:
        segs = (getattr(result, "model_extra", None) or {}).get("segments")
    if not segs:
        return None, None
    lp, ns = [], []
    for sg in segs:
        get = (lambda k: sg.get(k)) if isinstance(sg, dict) else (lambda k: getattr(sg, k, None))
        if get("avg_logprob") is not None:
            lp.append(float(get("avg_logprob")))
        if get("no_speech_prob") is not None:
            ns.append(float(get("no_speech_prob")))
    return (sum(lp) / len(lp) if lp else None, max(ns) if ns else None)


class DropNoiseTranscripts(FrameProcessor):
    """Whisper invents text for line noise and breaths ("ି་ོ।", "।" on a real
    call). Drop transcripts with fewer than 2 real letters so noise never
    becomes a turn."""

    # Pure acknowledgements. Said while Karishma is talking or about to reply,
    # they are backchannel, not a turn — as a turn they cancelled her reply
    # mid-sentence. "हाँ"/"नहीं" are deliberately absent: those are answers.
    BACKCHANNEL = {
        "okay", "ok", "okey", "noted", "understood", "got it", "alright", "right", "hmm", "hm", "mm",
        "हम्म", "जी", "अच्छा", "ठीक है", "ठीक", "theek hai", "achha", "ji", "सही", "बढ़िया",
    }

    def __init__(self, meter: "LevelMeter | None" = None, **kwargs):
        super().__init__(**kwargs)
        self._meter = meter
        self._baseline = 0.0  # employee's usual speech level (running average of accepted turns)
        self._accepted = 0
        self._language_set = False
        self.language = "hindi"
        self.bot_speaking = False
        self.reply_pending_until = 0.0  # set by InstantAck
        self.last_employee_speech = 0.0  # monotonic time of the last real transcript

    def _is_backchannel(self, text: str) -> bool:
        t = "".join(ch for ch in text.lower() if ch.isalnum() or ch.isspace() or "ऀ" <= ch <= "ॿ").strip()
        if not t:
            return False
        if t in self.BACKCHANNEL:
            return True
        words = t.split()
        # "okay okay", "जी जी", "ok noted" — every word an acknowledgement, and short.
        return len(words) <= 3 and all(w in self.BACKCHANNEL or w in ("है",) for w in words)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, BotStartedSpeakingFrame):
            self.bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.bot_speaking = False
        if isinstance(frame, TranscriptionFrame):
            letters = sum(1 for ch in frame.text if (ch.isascii() and ch.isalpha()) or "ऀ" <= ch <= "ॿ")
            if letters < 2:
                logger.info(f"Dropped noise transcript: {frame.text!r}")
                return
            if _echoes_stt_prompt(frame.text):
                # On silence / a dying line Whisper "transcribes" its own prompt
                # (seen on a real call: "आज site पर wiring, switch, panel, sensor,
                # curtain motor का काम हुआ।" twice while the audio was dropping).
                logger.info(f"Dropped STT-prompt echo: {frame.text!r}")
                return
            # Background-noise gates. 1) Whisper's own confidence: a transcript it is unsure of or thinks is not speech
            # is horn / traffic / crowd, not the employee. 2) Loudness: after the employee's usual level is learned,
            # a much quieter "voice" is someone else in the background. Both log their numbers for tuning.
            lp, ns = _stt_confidence(getattr(frame, "result", None))
            level = self._meter.speech_level() if self._meter else 0.0
            if self._accepted >= 1 and ((ns is not None and ns > 0.6) or (lp is not None and lp < -1.1)):
                logger.info(f"Dropped low-confidence transcript (logprob={lp}, no_speech={ns}, level={level:.0f}): {frame.text!r}")
                return
            if self._accepted >= 2 and self._baseline > 0 and level > 0 and level < 0.35 * self._baseline:
                logger.info(f"Dropped background voice (level {level:.0f} vs employee {self._baseline:.0f}): {frame.text!r}")
                return
            if level > 0:
                self._baseline = level if self._baseline == 0 else 0.7 * self._baseline + 0.3 * level
            self._accepted += 1
            logger.info(f"Accepted turn (logprob={lp}, no_speech={ns}, level={level:.0f}, employee level {self._baseline:.0f})")
            busy = self.bot_speaking or time.monotonic() < self.reply_pending_until
            if self._language_set and busy and self._is_backchannel(frame.text):
                logger.info(f"Ignored backchannel while Karishma is talking: {frame.text!r}")
                return
            logger.info(f"Employee said: {frame.text!r}")
            self.last_employee_speech = time.monotonic()
            # The first real answer is the reply to "Hindi या English?"; after
            # that, a short "English में बात करो" / "Hindi please" switches too
            # (on a real call the caller asked for English later, Karishma
            # switched, but Whisper stayed on Hindi and turned their English
            # into Devanagari gibberish). Decided here, not by an LLM tool
            # call — that cost a whole extra LLM round-trip (~1 s).
            first = not self._language_set
            self._language_set = True
            t = frame.text.lower()
            short = len(t.split()) <= 6
            wants_en = any(w in t for w in ("english", "इंग्लिश", "इंग्लीश", "अंग्रेज"))
            wants_hi = any(w in t for w in ("hindi", "हिंदी", "हिन्दी"))
            if (first or short) and wants_en and not wants_hi and self.language != "english":
                self.language = "english"
                logger.info("Caller wants English — speech recognition now en-IN")
                await self.push_frame(
                    STTUpdateSettingsFrame(delta=GroqSTTService.Settings(language=Language.EN_IN)),
                    FrameDirection.UPSTREAM,
                )
            elif not first and short and wants_hi and not wants_en and self.language != "hindi":
                self.language = "hindi"
                logger.info("Caller wants Hindi — speech recognition now hi")
                await self.push_frame(
                    STTUpdateSettingsFrame(delta=GroqSTTService.Settings(language=Language.HI)),
                    FrameDirection.UPSTREAM,
                )
        await self.push_frame(frame, direction)


class InstantAck(FrameProcessor):
    """Sits between the user aggregator and the LLM. The moment a user turn is
    handed to the LLM, speak a short pre-rendered acknowledgement ("जी।",
    "Okay.") so the employee hears Karishma ~0.8 s after they stop talking;
    the real reply (~1-2 s: Whisper + LLM + TTS) follows behind it. Done here
    rather than by asking the LLM to start with an ack — it merged the ack
    into its sentence ("Two sites, got it.") and lost the head start."""

    HINDI = ["जी।", "ठीक है।", "अच्छा।", "जी, समझ गई।"]
    ENGLISH = ["Okay.", "Got it.", "Alright.", "Noted."]

    def __init__(self, turn_state: "DropNoiseTranscripts", **kwargs):
        super().__init__(**kwargs)
        self._state = turn_state
        self._n = 0
        self.enabled = True

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if self.enabled and direction == FrameDirection.DOWNSTREAM and isinstance(frame, LLMContextFrame):
            last = (frame.context.get_messages() or [{}])[-1]
            if isinstance(last, dict) and last.get("role") == "user":
                # Until her real reply starts (~1-2 s), a lone "okay" is backchannel.
                self._state.reply_pending_until = time.monotonic() + 2.5
                pool = self.ENGLISH if self._state.language == "english" else self.HINDI
                self._n += 1
                # append_to_context=False: when the acks were saved into the
                # history, the LLM started imitating them and replied with just
                # "जी" and no question — the call then sat in silence.
                await self.push_frame(TTSSpeakFrame(pool[self._n % len(pool)], append_to_context=False))
        await self.push_frame(frame, direction)


class RotatingGroqLLMService(GroqLLMService):
    """GroqLLMService whose requests go through the key-rotating transport."""

    def create_client(self, api_key=None, base_url=None, **kwargs):
        return AsyncOpenAI(api_key=api_key, base_url=base_url, http_client=groq_http_client())


def _build_tts():
    provider = os.getenv("TTS_PROVIDER", "edge").lower()
    if provider == "sarvam":
        from pipecat.services.sarvam.tts import SarvamTTSService

        return SarvamTTSService(api_key=os.environ["SARVAM_API_KEY"], sample_rate=SAMPLE_RATE)
    return EdgeTTSService(voice=os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural"), sample_rate=SAMPLE_RATE)


async def run_conversation(audio: CallAudio, employee_name: str, hangup_requested: asyncio.Event, remote_ended: asyncio.Event, answered: asyncio.Event, greeting_pcm_task: "asyncio.Task[bytes] | None" = None, known_sites: list[str] | None = None, reception: bool = False, caller_number: str = "", greeting_text: str = "") -> list[dict]:
    """Run Karishma until she ends the call, the employee hangs up, or time runs out.

    reception=True: an incoming call from someone who isn't an employee —
    Karishma takes a message for the team instead of the daily site report.

    Returns the transcript as [{"role": "assistant"|"user", "text": str}].
    """
    today = datetime.now(ZoneInfo("Asia/Kolkata")).strftime("%A, %d %B %Y")
    sites_text = ", ".join(known_sites or [])
    # Whisper's prompt is capped (~224 tokens): site names first, they matter most.
    stt_prompt = (f"Sites: {sites_text[:500]}. " if sites_text else "") + STT_PROMPT

    params = TransportParams(
        audio_in_enabled=True,
        audio_out_enabled=True,
        audio_in_sample_rate=SAMPLE_RATE,
        audio_out_sample_rate=SAMPLE_RATE,
    )
    transport = SipTransport(audio, params)

    vad = VADProcessor(
        # End-of-turn is decided by Pipecat's turn analyzer on top of VAD, so
        # keep VAD's own stop_secs at the recommended 0.2s.
        # Tuned on 8 kHz phone audio: the defaults (start 0.2 s, confidence
        # 0.7, min_volume 0.6) never detected one-word answers — "Two.",
        # "दो", "हाँ", "एक" — so they were silently lost and the employee had
        # to repeat. These catch all of them (see a2a/VAD probe in N11).
        vad_analyzer=SileroVADAnalyzer(
            sample_rate=SAMPLE_RATE,
            params=VADParams(confidence=0.6, start_secs=0.1, stop_secs=0.2, min_volume=0.4),
        )
    )
    stt = GroqSTTService(
        api_key=load_keys()[0],  # replaced per request by the rotating transport
        http_client=groq_http_client(),
        include_prob_metrics=True,  # verbose_json: lets the noise filter see Whisper's confidence
        # Start in Hindi: on auto-detect, Whisper turned "Hindi" into "Indeed."
        # and "दो" into "no" on a real call. The first answer (the language choice) switches it — see
        # DropNoiseTranscripts.
        settings=GroqSTTService.Settings(
            model=os.getenv("GROQ_STT_MODEL", "whisper-large-v3"), prompt=stt_prompt, language=Language.HI
        ),
    )
    llm = RotatingGroqLLMService(
        api_key=load_keys()[0],
        settings=GroqLLMService.Settings(
            model=os.getenv("GROQ_MODEL", "qwen/qwen3.8-27b"),
            system_instruction=(
                reception_system_prompt(caller_number, today)
                if reception
                else karishma_system_prompt(employee_name, today, sites_text[:1500])
            ),
            temperature=0.4,
            max_completion_tokens=200,
        ),
    )
    tts = _build_tts()

    end_call_fn = FunctionSchema(
        name="end_call",
        description=(
            "Say a short goodbye and hang up. Only once you have the caller's purpose, name and details "
            "(reason message_taken), when they are done, or nobody responds."
            if reception
            else "Say a short goodbye and hang up. Only once every report question is answered (reason report_complete), or when the employee is busy, or nobody responds."
        ),
        properties={
            "goodbye": {
                "type": "string",
                "description": "One short goodbye sentence in the employee's language (Devanagari for Hindi).",
            },
            "reason": {
                "type": "string",
                "enum": ["message_taken", "caller_done", "no_response"] if reception
                else ["report_complete", "employee_busy", "no_response"],
            },
        },
        required=["goodbye", "reason"],
    )
    cb = None if reception else CALLBACK_CTX.get()
    callback_fn = FunctionSchema(
        name="schedule_callback",
        description=(
            "The employee is not free right now. Call them back later: pass minutes_from_now (30, 60, 120 or any other number of "
            "minutes they ask for) OR at_time (a clock time they gave, 24-hour HH:MM, Indian time). This says your goodbye and "
            "hangs up, so do not call end_call afterwards."
        ),
        properties={
            "minutes_from_now": {"type": "integer", "description": "Call back after this many minutes (5 to 360)."},
            "at_time": {"type": "string", "description": "Call back at this clock time, 24-hour HH:MM, Indian time, later today."},
            "goodbye": {"type": "string", "description": "One short sentence that repeats the call-back time, in the employee's language (Devanagari for Hindi)."},
        },
        required=["goodbye"],
    )
    greeting = greeting_text or (reception_opening_line() if reception else opening_line(employee_name))
    # The greeting enters the context by itself once spoken (TTSSpeakFrame).
    context = LLMContext(tools=ToolsSchema(standard_tools=[end_call_fn] + ([callback_fn] if cb else [])))
    user_agg, assistant_agg = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            # End of turn = 0.55 s of silence. The default (Smart Turn, a local
            # ML model run at every pause) was slow on the loaded server PC
            # and can hold a turn open for up to 5 s when unsure.
            # Default start strategies (barge-in on). Tried and rejected, both
            # stalled the call in agent-to-agent tests: a min-words start rule
            # (ignored one-word answers like "दो") and enable_interruptions=False
            # (Karishma stopped processing caller audio after her question).
            # Short "हाँ/okay" cut-offs are handled by VAD start_secs below and
            # the backchannel filter in DropNoiseTranscripts.
            user_turn_strategies=UserTurnStrategies(
                stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=float(os.getenv("TURN_SILENCE_SECONDS", "0.55")))],
            ),
            # People answer with "Hello?" — don't let that cut off the greeting;
            # the language question needs to be heard in full. (No mute during
            # tool calls: the hang-up audit is one, and muting there threw
            # away whatever the employee said meanwhile.)
            user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()],
            # If both sides go quiet (she only acknowledged, or the employee
            # missed the question), don't sit in silence: re-ask after 7 s.
            user_idle_timeout=7.0,
        ),
    )

    meter = LevelMeter()
    noise_filter = DropNoiseTranscripts(meter=meter)
    pipeline = Pipeline(
        [transport.input(), meter, vad, stt, noise_filter, user_agg, InstantAck(noise_filter), llm, tts,
         transport.output(), assistant_agg]
    )
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    gate = {"refusals": 0}
    idle = {"n": 0}

    @user_agg.event_handler("on_user_turn_idle")
    async def _on_idle(_agg):
        idle["n"] += 1
        if idle["n"] > 4:
            # ~35 s of silence after four nudges: the employee has put the
            # phone down or lost signal. End it ourselves — don't rely on the LLM.
            logger.warning("No response after 4 nudges — ending the call")
            hangup_requested.set()
            await worker.queue_frames([TTSSpeakFrame("लगता है आवाज़ नहीं आ रही, मैं बाद में call करती हूँ।"), EndTaskFrame()])
            return
        note = (
            f"(The {'caller' if reception else 'employee'} has been silent for 7 seconds. Ask your next "
            "question now in one short sentence — or if you just asked it, repeat it simply.)"
            if idle["n"] <= 3
            else "(The employee has not responded for a long time. Call end_call with reason no_response.)"
        )
        logger.info(f"Line silent — nudging Karishma ({idle['n']})")
        await worker.queue_frames([LLMMessagesAppendFrame([{"role": "system", "content": note}], run_llm=True)])

    @user_agg.event_handler("on_user_turn_started")
    async def _on_user_spoke(_agg, *args):
        idle["n"] = 0


    async def end_call(params: FunctionCallParams):
        args = params.arguments or {}
        goodbye = args.get("goodbye") or "धन्यवाद, आपका दिन शुभ हो।"
        reason = args.get("reason") or "report_complete"
        # Hang-up gate. The model wraps up early — after the first site, or by
        # calling a talkative employee "busy" — so every hang-up except a truly
        # silent line is checked against the transcript. Three refusals max, so
        # a confused call can still end.
        transcript = _transcript(context)
        # "no_response" is a fact check, not the model's opinion: if the
        # employee spoke in the last 20 s they ARE responding. (Seen in tests:
        # the model picked no_response mid-conversation to escape the gate.)
        # Doesn't use up the refusal budget.
        if reason == "no_response" and time.monotonic() - noise_filter.last_employee_speech < 20:
            logger.info("Hang-up refused: employee is responding (spoke < 20 s ago)")
            await params.result_callback(
                {
                    "ok": False,
                    "error": "Do NOT hang up — the employee IS responding. Continue the report: "
                    "ask the next missing question in one short sentence.",
                }
            )
            return
        employee_spoke = sum(1 for t in transcript if t["role"] == "user") >= 2
        # The completeness audit is for the site report; a caller leaving a
        # message may end whenever they like.
        if not reception and gate["refusals"] < 2 and (reason != "no_response" or employee_spoke):
            audit = await audit_report(transcript, employee_name)
            logger.info(f"end_call reason={reason} audit={audit}")
            problem = None
            if audit is None:
                pass  # audit unavailable twice — never trap the employee on the line
            elif reason == "employee_busy" and not audit["employee_asked_to_stop"]:
                problem = "The employee did NOT say they are busy or want to talk later."
            elif reason != "employee_busy" and audit["missing"]:
                problem = "The report is incomplete."
            if problem:
                gate["refusals"] += 1
                missing = "; ".join(audit["missing"]) or "nothing"
                logger.info(f"Hang-up refused ({gate["refusals"]}/2): {problem} Missing: {missing}")
                await params.result_callback(
                    {
                        "ok": False,
                        "error": f"Do NOT hang up. {problem} Still missing: {missing}. "
                        "Do not say goodbye. Ask about the first missing item now, one short question.",
                    }
                )
                return
        logger.info(f"Karishma ending call: {goodbye}")
        await params.result_callback({"ok": True}, properties=FunctionCallResultProperties(run_llm=False))
        await params.llm.push_frame(TTSSpeakFrame(goodbye))
        # EndTaskFrame travels upstream to the worker, which then sends an
        # EndFrame down the pipeline behind the goodbye audio — so the
        # goodbye finishes playing before the pipeline stops.
        await params.llm.push_frame(EndTaskFrame(), FrameDirection.UPSTREAM)
        hangup_requested.set()

    llm.register_function("end_call", end_call)

    async def schedule_callback(params: FunctionCallParams):
        args = params.arguments or {}
        goodbye = args.get("goodbye") or "ठीक है, मैं बाद में call करती हूँ।"
        now = datetime.now(IST)

        async def refuse(msg: str):
            logger.info(f"schedule_callback refused: {msg}")
            await params.result_callback({"ok": False, "error": msg})

        if cb is None:
            return await refuse("Call-back is not available on this call. Continue the report if they are free.")
        if cb["depth"] >= MAX_CALLBACK_DEPTH:
            return await refuse("This call was already postponed several times. Do not postpone again: ask if they can give "
                                "five minutes now and take the report.")
        when = None
        try:
            if args.get("minutes_from_now") not in (None, "", 0):
                mins = max(5, min(360, int(float(args["minutes_from_now"]))))
                when = now + timedelta(minutes=mins)
            elif args.get("at_time"):
                m = re.search(r"(\d{1,2})\s*[:.]\s*(\d{2})", str(args["at_time"])) or re.search(r"(\d{1,2})()", str(args["at_time"]))
                hh, mm = int(m.group(1)), int(m.group(2) or 0)
                when = now.replace(hour=hh % 24, minute=mm, second=0, microsecond=0)
        except Exception:
            when = None
        if when is None:
            return await refuse("I could not understand that time. Ask them again: 30 minutes, 1 hour, 2 hours or a clock time?")
        if when < now + timedelta(minutes=4):
            return await refuse("That time has already passed or is too close. Ask for a later time.")
        if when.date() != now.date() or when.hour * 60 + when.minute > 23 * 60 + 30:
            return await refuse("Calls are only placed until 11:30 PM today. Ask for an earlier time.")
        try:
            call_id = await cb["enqueue"](when.astimezone(timezone.utc))
        except Exception as exc:
            logger.warning(f"schedule_callback: could not queue the call: {exc!r}")
            return await refuse("I could not save the call-back. Apologise briefly and ask if they can talk now.")
        cb["scheduled"] = True
        logger.info(f"Call-back queued {call_id} for {when:%H:%M} IST (depth {cb['depth'] + 1}); ending this call")
        await params.result_callback({"ok": True}, properties=FunctionCallResultProperties(run_llm=False))
        await params.llm.push_frame(TTSSpeakFrame(goodbye))
        await params.llm.push_frame(EndTaskFrame(), FrameDirection.UPSTREAM)
        hangup_requested.set()

    if cb:
        llm.register_function("schedule_callback", schedule_callback)

    # The pipeline is built and started while the phone is still ringing (the
    # VAD model load and service setup took ~5 s when done after pickup);
    # the greeting goes out the moment they answer.
    async def _greet_on_answer():
        await answered.wait()
        if greeting_pcm_task and isinstance(tts, EdgeTTSService):
            try:
                tts.preload(greeting, await asyncio.wait_for(greeting_pcm_task, 3))
            except Exception as exc:
                logger.warning(f"greeting pre-render unavailable, synthesizing live: {exc}")
        await worker.queue_frames([TTSSpeakFrame(greeting)])

    @worker.event_handler("on_pipeline_started")
    async def _greet(_worker, _frame):
        asyncio.create_task(_greet_on_answer())

    async def _watchdog():
        done = asyncio.create_task(remote_ended.wait())
        try:
            await asyncio.wait_for(asyncio.shield(done), timeout=MAX_CALL_SECONDS)
            logger.info("Employee hung up — stopping pipeline")
        except asyncio.TimeoutError:
            logger.warning(f"Call hit the {MAX_CALL_SECONDS}s limit — ending")
            hangup_requested.set()
        finally:
            done.cancel()
        await worker.cancel()

    watchdog = asyncio.create_task(_watchdog())
    try:
        await runner.run()
    finally:
        watchdog.cancel()

    return _transcript(context)


def _transcript(context: LLMContext) -> list[dict]:
    transcript: list[dict] = []
    for m in context.get_messages():
        role = m.get("role") if isinstance(m, dict) else None
        content = m.get("content") if isinstance(m, dict) else None
        if role in ("user", "assistant") and content:
            if isinstance(content, list):
                content = " ".join(p.get("text", "") for p in content if isinstance(p, dict))
            text = str(content).strip()
            if text:
                transcript.append({"role": role, "text": text})
    return transcript
