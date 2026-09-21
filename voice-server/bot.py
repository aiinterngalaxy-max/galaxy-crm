"""The call pipeline: Twilio Media Stream -> Deepgram (STT) -> Groq (LLM) ->
Cartesia (TTS) -> Twilio Media Stream.

Adapted from Pipecat's own outbound Twilio example
(pipecat-ai/pipecat-examples, twilio-chatbot/outbound/bot.py) — same
transport/pipeline wiring, swapped GoogleLLMService for GroqLLMService per
DEPLOYMENT.md's stack, plus: a scripted greeting so Karishma speaks first
(the reference example waits for the caller to speak first, which is wrong
for an outbound check-in call where the employee doesn't know why the phone
is ringing), and transcript capture for the CRM webhook report.

The Pipecat-Cloud-specific bits from the reference example (the
`if __name__ == "__main__"` entrypoint, `_pipecatCloudServiceHost` stream
parameter) are dropped — this runs as a plain container on a VPS via
docker-compose, not on Pipecat Cloud.
"""

import os
import sys

from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import LLMRunFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.runner.types import RunnerArguments
from pipecat.runner.utils import create_transport
from pipecat.services.cartesia.tts import CartesiaTTSService
from pipecat.services.deepgram.stt import DeepgramSTTService
from pipecat.services.groq.llm import GroqLLMService
from pipecat.transports.base_transport import BaseTransport
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams
from pipecat.workers.runner import WorkerRunner

from prompts import karishma_system_prompt

logger.remove(0)
logger.add(sys.stderr, level="DEBUG")


async def run_bot(transport: BaseTransport, employee_name: str, on_transcript_ready, handle_sigint: bool):
    llm = GroqLLMService(
        api_key=os.getenv("GROQ_API_KEY"),
        settings=GroqLLMService.Settings(
            model=os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile"),
            system_instruction=karishma_system_prompt(employee_name),
        ),
    )

    stt = DeepgramSTTService(api_key=os.getenv("DEEPGRAM_API_KEY"))

    tts = CartesiaTTSService(
        api_key=os.getenv("CARTESIA_API_KEY"),
        settings=CartesiaTTSService.Settings(
            voice=os.getenv("CARTESIA_VOICE_ID"),
        ),
    )

    context = LLMContext()
    user_aggregator, assistant_aggregator = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(),
        ),
    )

    pipeline = Pipeline(
        [
            transport.input(),  # Twilio Media Stream in
            stt,
            user_aggregator,
            llm,
            tts,
            transport.output(),  # Twilio Media Stream out
            assistant_aggregator,
        ]
    )

    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(
            audio_in_sample_rate=8000,
            audio_out_sample_rate=8000,
            enable_metrics=True,
            enable_usage_metrics=True,
        ),
    )

    runner = WorkerRunner(handle_sigint=handle_sigint)
    await runner.add_workers(worker)

    @transport.event_handler("on_client_connected")
    async def on_client_connected(transport, client):
        logger.info(f"Call connected — Karishma starting check-in with {employee_name}")
        # The employee doesn't know why the phone is ringing, so Karishma
        # opens the call instead of waiting for them to speak first.
        await worker.queue_frames([LLMRunFrame()])

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(transport, client):
        logger.info(f"Call ended with {employee_name}")
        transcript_lines = [
            f"{m.get('role', '?')}: {m.get('content', '')}"
            for m in context.messages
            if m.get("role") in ("user", "assistant")
        ]
        await on_transcript_ready("\n".join(transcript_lines))
        await runner.cancel()

    await runner.run()


async def bot(runner_args: RunnerArguments, employee_id: str, employee_name: str, on_transcript_ready) -> None:
    """Entry point called by main.py's websocket handler for each call."""

    transport_params = {
        "twilio": lambda: FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
        ),
    }

    transport = await create_transport(runner_args, transport_params)

    logger.info(f"Starting bot for employee {employee_id} ({employee_name})")

    await run_bot(transport, employee_name, on_transcript_ready, runner_args.handle_sigint)
