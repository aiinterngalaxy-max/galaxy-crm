"""The conversation pipeline for one answered call.

    phone audio (8 kHz) → Silero VAD → Groq Whisper (STT, Hindi/English)
      → Groq LLM (Karishma) → Edge TTS (hi-IN Swara) → phone audio

Everything except Silero VAD (which runs locally on CPU) is a hosted API
call, so the container stays small (~400 MB RAM during a call).
"""

from __future__ import annotations

import asyncio
import os
import time
from datetime import datetime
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

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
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
    greeting = greeting_text or (reception_opening_line() if reception else opening_line(employee_name))
    # The greeting enters the context by itself once spoken (TTSSpeakFrame).
    context = LLMContext(tools=ToolsSchema(standard_tools=[end_call_fn]))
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

    noise_filter = DropNoiseTranscripts()
    pipeline = Pipeline(
        [transport.input(), vad, stt, noise_filter, user_agg, InstantAck(noise_filter), llm, tts,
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
