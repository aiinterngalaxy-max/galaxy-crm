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
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import EndTaskFrame, FunctionCallResultProperties, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.groq.llm import GroqLLMService
from pipecat.services.groq.stt import GroqSTTService
from pipecat.services.llm_service import FunctionCallParams
from pipecat.transports.base_transport import TransportParams
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.turns.user_mute import FunctionCallUserMuteStrategy, MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.workers.runner import WorkerRunner

from edge_tts_service import EdgeTTSService
from prompts import karishma_system_prompt, opening_line
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport

MAX_CALL_SECONDS = int(os.getenv("MAX_CALL_SECONDS", "360"))

# Whisper prompt: biases recognition toward the vocabulary and the
# Devanagari-plus-English-words style of a site report.
STT_PROMPT = (
    "Galaxy Home Automation site report. आज site पर wiring, switch, panel, sensor, "
    "curtain motor का काम हुआ। Material, client, payment, installation, tomorrow."
)


def _build_tts():
    provider = os.getenv("TTS_PROVIDER", "edge").lower()
    if provider == "sarvam":
        from pipecat.services.sarvam.tts import SarvamTTSService

        return SarvamTTSService(api_key=os.environ["SARVAM_API_KEY"], sample_rate=SAMPLE_RATE)
    return EdgeTTSService(voice=os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural"), sample_rate=SAMPLE_RATE)


async def run_conversation(audio: CallAudio, employee_name: str, hangup_requested: asyncio.Event, remote_ended: asyncio.Event, answered: asyncio.Event, greeting_pcm_task: "asyncio.Task[bytes] | None" = None) -> list[dict]:
    """Run Karishma until she ends the call, the employee hangs up, or time runs out.

    Returns the transcript as [{"role": "assistant"|"user", "text": str}].
    """
    today = datetime.now(ZoneInfo("Asia/Kolkata")).strftime("%A, %d %B %Y")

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
        api_key=os.environ["GROQ_API_KEY"],
        settings=GroqSTTService.Settings(model=os.getenv("GROQ_STT_MODEL", "whisper-large-v3"), prompt=STT_PROMPT),
    )
    llm = GroqLLMService(
        api_key=os.environ["GROQ_API_KEY"],
        settings=GroqLLMService.Settings(
            model=os.getenv("GROQ_MODEL", "qwen/qwen3.8-27b"),
            system_instruction=karishma_system_prompt(employee_name, today),
            temperature=0.4,
            max_completion_tokens=200,
        ),
    )
    tts = _build_tts()

    end_call_fn = FunctionSchema(
        name="end_call",
        description="Say a short goodbye and hang up. Call this when the report is complete, the employee wants to talk later, or nobody is responding.",
        properties={
            "goodbye": {
                "type": "string",
                "description": "One short goodbye sentence in the employee's language (Devanagari for Hindi).",
            }
        },
        required=["goodbye"],
    )
    greeting = opening_line(employee_name)
    # The greeting is spoken with TTSSpeakFrame (no LLM round-trip), which
    # doesn't enter the context on its own — seed it so the LLM and the saved
    # transcript both know what was already said.
    context = LLMContext(
        messages=[{"role": "assistant", "content": greeting}],
        tools=ToolsSchema(standard_tools=[end_call_fn]),
    )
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

    pipeline = Pipeline([transport.input(), vad, stt, user_agg, llm, tts, transport.output(), assistant_agg])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    async def end_call(params: FunctionCallParams):
        goodbye = (params.arguments or {}).get("goodbye") or "धन्यवाद, आपका दिन शुभ हो।"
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
