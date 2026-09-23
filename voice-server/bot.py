"""The conversation pipeline for one answered call.

    phone audio (8 kHz) → Silero VAD → Groq Whisper (STT, Hindi/English)
      → Groq LLM (Karishma) → Edge TTS (hi-IN Swara) → phone audio

Everything except Silero VAD (which runs locally on CPU) is a hosted API
call, so the container stays small (~400 MB RAM during a call).
"""

from __future__ import annotations

import asyncio
import os
from datetime import datetime
from zoneinfo import ZoneInfo

from loguru import logger
from openai import AsyncOpenAI
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import (
    EndTaskFrame,
    Frame,
    FunctionCallResultProperties,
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
from pipecat.turns.user_mute import FunctionCallUserMuteStrategy, MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.workers.runner import WorkerRunner

from edge_tts_service import EdgeTTSService
from groq_keys import groq_http_client, load_keys
from report import audit_report
from prompts import karishma_system_prompt, opening_line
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


class DropNoiseTranscripts(FrameProcessor):
    """Whisper invents text for line noise and breaths ("ି་ོ।", "।" on a real
    call). Drop transcripts with fewer than 2 real letters so noise never
    becomes a turn."""

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, TranscriptionFrame):
            letters = sum(1 for ch in frame.text if (ch.isascii() and ch.isalpha()) or "ऀ" <= ch <= "ॿ")
            if letters < 2:
                logger.info(f"Dropped noise transcript: {frame.text!r}")
                return
            logger.info(f"Employee said: {frame.text!r}")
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


async def run_conversation(audio: CallAudio, employee_name: str, hangup_requested: asyncio.Event, remote_ended: asyncio.Event, answered: asyncio.Event, greeting_pcm_task: "asyncio.Task[bytes] | None" = None, known_sites: list[str] | None = None) -> list[dict]:
    """Run Karishma until she ends the call, the employee hangs up, or time runs out.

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
        vad_analyzer=SileroVADAnalyzer(sample_rate=SAMPLE_RATE)
    )
    stt = GroqSTTService(
        api_key=load_keys()[0],  # replaced per request by the rotating transport
        http_client=groq_http_client(),
        # Start in Hindi: on auto-detect, Whisper turned "Hindi" into "Indeed."
        # and "दो" into "no" on a real call. set_language switches it once the
        # employee picks a language.
        settings=GroqSTTService.Settings(
            model=os.getenv("GROQ_STT_MODEL", "whisper-large-v3"), prompt=stt_prompt, language=Language.HI
        ),
    )
    llm = RotatingGroqLLMService(
        api_key=load_keys()[0],
        settings=GroqLLMService.Settings(
            model=os.getenv("GROQ_MODEL", "qwen/qwen3.8-27b"),
            system_instruction=karishma_system_prompt(employee_name, today, sites_text[:1500]),
            temperature=0.4,
            max_completion_tokens=200,
        ),
    )
    tts = _build_tts()

    end_call_fn = FunctionSchema(
        name="end_call",
        description="Say a short goodbye and hang up. Only once every report question is answered (reason report_complete), or when the employee is busy, or nobody responds.",
        properties={
            "goodbye": {
                "type": "string",
                "description": "One short goodbye sentence in the employee's language (Devanagari for Hindi).",
            },
            "reason": {
                "type": "string",
                "enum": ["report_complete", "employee_busy", "no_response"],
            },
        },
        required=["goodbye", "reason"],
    )
    greeting = opening_line(employee_name)
    # The greeting is spoken with TTSSpeakFrame (no LLM round-trip), which
    # doesn't enter the context on its own — seed it so the LLM and the saved
    # transcript both know what was already said.
    set_language_fn = FunctionSchema(
        name="set_language",
        description="Call once, right after the employee chooses Hindi or English, before asking anything else.",
        properties={"language": {"type": "string", "enum": ["hindi", "english"]}},
        required=["language"],
    )
    # The greeting enters the context by itself once spoken (TTSSpeakFrame).
    context = LLMContext(tools=ToolsSchema(standard_tools=[set_language_fn, end_call_fn]))
    user_agg, assistant_agg = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            # End of turn = 0.55 s of silence. The default (Smart Turn, a local
            # ML model run at every pause) was slow on the loaded server PC
            # and can hold a turn open for up to 5 s when unsure.
            user_turn_strategies=UserTurnStrategies(
                stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=float(os.getenv("TURN_SILENCE_SECONDS", "0.55")))]
            ),
            user_mute_strategies=[
                # People answer with "Hello?" — don't let that cut off the
                # greeting; the language question needs to be heard in full.
                MuteUntilFirstBotCompleteUserMuteStrategy(),
                # Nor let speech interrupt the goodbye once end_call fired.
                FunctionCallUserMuteStrategy(),
            ],
        ),
    )

    pipeline = Pipeline(
        [transport.input(), vad, stt, DropNoiseTranscripts(), user_agg, llm, tts, transport.output(), assistant_agg]
    )
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    gate = {"refusals": 0}

    async def set_language(params: FunctionCallParams):
        lang = (params.arguments or {}).get("language", "hindi")
        code = Language.EN_IN if lang == "english" else Language.HI
        logger.info(f"Employee chose {lang} — speech recognition now {code}")
        await params.llm.push_frame(
            STTUpdateSettingsFrame(delta=GroqSTTService.Settings(language=code)), FrameDirection.UPSTREAM
        )
        await params.result_callback({"ok": True, "language": lang})

    llm.register_function("set_language", set_language)

    async def end_call(params: FunctionCallParams):
        args = params.arguments or {}
        goodbye = args.get("goodbye") or "धन्यवाद, आपका दिन शुभ हो।"
        reason = args.get("reason") or "report_complete"
        # Hang-up gate. The model wraps up early — after the first site, or by
        # calling a talkative employee "busy" — so every hang-up except a truly
        # silent line is checked against the transcript. Three refusals max, so
        # a confused call can still end.
        transcript = _transcript(context)
        employee_spoke = sum(1 for t in transcript if t["role"] == "user") >= 2
        if gate["refusals"] < 3 and (reason != "no_response" or employee_spoke):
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
                logger.info(f"Hang-up refused ({gate['refusals']}/3): {problem} Missing: {missing}")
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
