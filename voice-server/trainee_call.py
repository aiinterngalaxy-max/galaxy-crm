"""Sales-trainee practice call (Krish, 28 Oct 2026): the agent phones a new joiner's office number and plays a customer, then an interior designer
(different voice), climbing from easy to hard. Internal staff numbers only; never a customer or lead. Switch: TRAINEE_CALLS=on (default off).

Nothing here touches HQ: Groq (STT, persona, judge) and ElevenLabs (voices, Edge fallback) only, so an HQ outage cannot make the call stumble.
The ladder and the walk-away rule live in trainee_scenario.Director (code), the LLM only voices what the director says.

A job is a JSON file dropped in DATA_DIR/trainee_jobs/: {"name": "Vishal", "number": "98XXXXXXXX", "lang": "en"}.
Result folder: TRAINEE_OUT/<time>_<name>/ (call.json, call.mp3). Scoring and the report: trainee_report.py in the CEO repo.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import time
import uuid
from collections.abc import AsyncGenerator
from datetime import datetime
from pathlib import Path

from loguru import logger
from openai import AsyncOpenAI
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (BotStartedSpeakingFrame, BotStoppedSpeakingFrame, EndTaskFrame, Frame, LLMContextFrame, TTSSpeakFrame,
                                   UserStartedSpeakingFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.groq.llm import GroqLLMService
from pipecat.services.groq.stt import GroqSTTService
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.turns.user_mute import MuteUntilFirstBotCompleteUserMuteStrategy
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from bot import DropNoiseTranscripts, LevelMeter, RotatingGroqLLMService
from edge_tts_service import EdgeTTSService
from groq_keys import groq_http_client, load_keys
from sip_phone import SAMPLE_RATE, CallAudio
from sip_transport import SipTransport
import math

from pipecat.frames.frames import TTSAudioRawFrame
from tts_factory import PhoneHttpTTSService, TAG_RE
from trainee_scenario import CUSTOMER_NAME, DESIGNER_NAME, FACTS, PERSONA_BASE, Director, Verdict

OUT_ROOT = Path(os.getenv("TRAINEE_OUT", r"E:\galaxy-pipelines-data\trainee_calls"))
MAX_SECONDS = int(os.getenv("TRAINEE_MAX_SECONDS", "960"))
TURN_SECS = float(os.getenv("TRAINEE_TURN_SECS", "1.0"))        # silence that ends a turn; salespeople pause mid-explanation
PATIENT_SECS = float(os.getenv("TRAINEE_PATIENT_SECS", "1.3"))  # extra patience after a long statement
JUDGE_BUDGET_S = float(os.getenv("TRAINEE_JUDGE_BUDGET_S", "2.6"))
INTRO_LINES = [
    "Okay good. Listen, I'm doing my flat in Powai, three BHK, the electrician is finishing the wiring this week, so I have to decide on the switches and the smart home things today or tomorrow. "
    "Tell me, what exactly do you do?",
    "Achha, thank you. See, I'm getting a three BHK ready in Powai, wiring is being completed this week, and I need to finalise switches, locks and all today or by tomorrow. "
    "So what exactly is it that you people do?",
    "Right, thanks. I'm in the middle of a three BHK in Powai, the electrician wraps up this week, so I need to take a decision on all the smart stuff today or tomorrow. "
    "What exactly do you offer?",
]
REPEAT_RX = re.compile(r"^\W*(yeah,?\s+|yes,?\s+|oh,?\s+)?(sorry\W*$|sorry\s*\?|pardon|come again|say that again|can you (please )?(repeat|say)|could you (please )?(repeat|say)|what did you say|what\W*$|huh|i (can'?t|couldn'?t|could not|cannot|can not|didn'?t|did not) (hear|catch|get)|can you hear me|didn'?t (hear|get) (that|you))", re.I)
ACK_AFTER_S = 0.9   # if the judge+model are slower than this, a small human "hmm" fills the gap
ACKS = {"customer": ["Hmm.", "Okay.", "Right.", "Achha."], "designer": ["Hmm.", "Okay.", "Right, okay.", "I see."]}
STT_PROMPT = ("A phone call in Mumbai between a customer and a salesperson from Galaxy Home Automation, in English mixed with some Hindi. "
              "Words: Galaxy, Elysia, Vitrum, Zigbee, Tuya, wifi, gateway, touch switch, dimmer, curtain motor, smart lock, fingerprint, COB, track light, Powai, achha, theek hai.")
NUDGES = ["Hello? Are you there?", "Hello? Can you hear me?"]
FINISH_FAILSAFE_S = 30


def _voices() -> dict:
    """role -> (ElevenLabs voice id, Edge fallback voice). Ids are written by the setup step into data/trainee_voices.json."""
    ids: dict = {}
    for p in (Path(os.getenv("DATA_DIR", "data")) / "trainee_voices.json", Path(__file__).parent / "data" / "trainee_voices.json"):
        try:
            ids = json.loads(p.read_text(encoding="utf-8"))
            break
        except (OSError, ValueError):
            continue
    return {"customer": (os.getenv("TRAINEE_VOICE_CUSTOMER") or ids.get("customer") or "2SwahtADKnXmzWIKiDFi", "en-IN-PrabhatNeural"),
            "designer": (os.getenv("TRAINEE_VOICE_DESIGNER") or ids.get("designer") or "EQajdcMa8fccc3KCqwGO", "en-IN-NeerjaNeural")}


class Clarity:
    """Makes a synthetic voice intelligible on an 8 kHz phone line (Krish, 28 Oct 2026: "the man's voice was not very clear").
    Measured on the customer voice: 39 to 51 percent of the energy under 500 Hz (boomy) and only 2 percent between 2 and 3.8 kHz, where the consonants live.
    So: cut the boom, lift 1.7 kHz a little and 2.7 kHz a lot, then a gentle soft limiter so the lifted band does not clip. A streaming biquad cascade (state kept
    between chunks of one utterance). Settings via env TRAINEE_EQ=off to bypass, TRAINEE_EQ_PRESENCE (dB, default 7)."""

    FS = 8000.0

    @staticmethod
    def _biquad(kind: str, f0: float, q: float, gain_db: float = 0.0):
        w0 = 2 * math.pi * f0 / Clarity.FS
        cw, sw = math.cos(w0), math.sin(w0)
        alpha = sw / (2 * q)
        A = 10 ** (gain_db / 40)
        if kind == "hp":
            b0, b1, b2 = (1 + cw) / 2, -(1 + cw), (1 + cw) / 2
            a0, a1, a2 = 1 + alpha, -2 * cw, 1 - alpha
        elif kind == "peak":
            b0, b1, b2 = 1 + alpha * A, -2 * cw, 1 - alpha * A
            a0, a1, a2 = 1 + alpha / A, -2 * cw, 1 - alpha / A
        else:   # low shelf
            sa = 2 * math.sqrt(A) * alpha
            b0 = A * ((A + 1) - (A - 1) * cw + sa)
            b1 = 2 * A * ((A - 1) - (A + 1) * cw)
            b2 = A * ((A + 1) - (A - 1) * cw - sa)
            a0 = (A + 1) + (A - 1) * cw + sa
            a1 = -2 * ((A - 1) + (A + 1) * cw)
            a2 = (A + 1) + (A - 1) * cw - sa
        return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0, 0.0, 0.0, 0.0, 0.0]   # coefficients + x1 x2 y1 y2

    def __init__(self):
        self.on = os.getenv("TRAINEE_EQ", "on").lower() != "off"
        presence = float(os.getenv("TRAINEE_EQ_PRESENCE", "7"))
        self.stages = [self._biquad("hp", 220, 0.7), self._biquad("shelf", 380, 0.7, -4.0),
                       self._biquad("peak", 1700, 1.0, 2.0), self._biquad("peak", 2700, 0.9, presence)]
        self.gain = float(os.getenv("TRAINEE_EQ_GAIN", "1.8"))

    def process(self, pcm: bytes) -> bytes:
        if not self.on or not pcm:
            return pcm
        import numpy as np
        x = np.frombuffer(pcm[: len(pcm) - (len(pcm) % 2)], dtype=np.int16).astype(np.float64).tolist()
        for st in self.stages:
            b0, b1, b2, a1, a2, x1, x2, y1, y2 = st
            out = []
            ap = out.append
            for v in x:
                y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
                x2, x1, y2, y1 = x1, v, y1, y
                ap(y)
            st[5], st[6], st[7], st[8] = x1, x2, y1, y2
            x = out
        y = np.asarray(x) * self.gain
        y = 28000.0 * np.tanh(y / 28000.0)          # soft limiter: no hard clipping
        return y.astype(np.int16).tobytes()


class TraineeTTS(PhoneHttpTTSService):
    """ElevenLabs (or Edge when TRAINEE_TTS=edge) with a per-speaker voice, a spoken-line log and a character counter."""

    def __init__(self, rec: dict, **kw):
        engine = os.getenv("TRAINEE_TTS", "elevenlabs").lower()
        super().__init__(agent="trainee", engine=engine if engine in ("elevenlabs", "cartesia") else "elevenlabs", **kw)
        self._voices, self._rec, self.speaker, self._leak_ctx = _voices(), rec, "customer", None
        self._edge_only = engine == "edge"
        self._broken = self._edge_only or not os.getenv("ELEVENLABS_API_KEY")
        self.set_speaker("customer")

    def set_speaker(self, speaker: str) -> None:
        self.speaker = speaker
        vid, edge = self._voices[speaker]
        self._voice, self._edge_voice = vid, edge
        from tts_factory import _CACHE
        self._cache = _CACHE.setdefault((self._engine, vid), {})

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        # The model once wrote the NEXT director note and the other speaker's line after its own (28 Oct rehearsal). Stop sequences should prevent it;
        # this is the second guard: nothing after a director marker is ever spoken, and the rest of that reply is dropped.
        if self._leak_ctx == context_id:
            return
        m = re.search(r"\[?DIRECTOR\]?|Speaking now:", text)
        if m:
            self._leak_ctx = context_id
            self._rec.setdefault("leaks", []).append(text[:160])
            text = text[:m.start()]
        text = re.sub(r"\[[^\]]{0,80}(\]|$)", "", text)   # any [bracketed] tag the model invents ("[END OF CONVERSATION]") is never spoken
        clean = TAG_RE.sub("", text).strip()
        if any(ch.isalpha() for ch in clean):
            self._rec["spoken"].append({"t": round(time.monotonic() - self._rec["t0"], 2), "speaker": self.speaker, "text": clean})
            if not self._broken:
                self._rec["tts_chars"] += len(clean)
        eq = Clarity()
        async for f in super().run_tts(text, context_id):
            if isinstance(f, TTSAudioRawFrame) and f.audio:
                f = TTSAudioRawFrame(eq.process(bytes(f.audio)), f.sample_rate, f.num_channels, context_id=context_id)
            yield f


class TraineeNoiseFilter(DropNoiseTranscripts):
    """Karishma's background-voice filter, tuned for a conversation with a sales trainee. 28 Oct test call: it dropped real one-second replies ("Sorry?", "Hello.")
    because the loudness window (last 5 s, loudest 15 percent) is mostly silence after a short word, so the level read 8 against a baseline of 5051, and Neha asked
    "Are you there?" while he was answering. So: short transcripts (5 words or fewer) skip the level and confidence gates; longer ones are dropped only when
    far quieter (under 15 percent of his usual level instead of 35 percent), which still removes a colleague talking across the room."""

    SHORT_WORDS = 5
    RATIO = 0.15 / 0.35

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        from pipecat.frames.frames import InterimTranscriptionFrame, TranscriptionFrame
        if isinstance(frame, TranscriptionFrame) and not isinstance(frame, InterimTranscriptionFrame):
            accepted0, base0 = self._accepted, self._baseline
            short = len(frame.text.split()) <= self.SHORT_WORDS
            if short:
                self._accepted = 0                      # both gates need accepted turns before they act
            else:
                self._baseline = base0 * self.RATIO     # the comparison inside uses 0.35 x baseline = 0.15 x his real level
            try:
                await super().process_frame(frame, direction)
            finally:
                took = self._accepted > (0 if short else accepted0)
                if short:
                    self._accepted = accepted0 + (1 if took else 0)
                    self._baseline = base0
                else:
                    lvl = self._meter.speech_level() if self._meter else 0.0
                    self._baseline = (0.7 * base0 + 0.3 * lvl) if (took and lvl > 0 and base0 > 0) else (lvl if took and lvl > 0 else base0)
            return
        await super().process_frame(frame, direction)


class State:
    """What the pipeline processors share."""

    def __init__(self):
        self.t0 = time.monotonic()
        self.bot_speaking = False
        self.last_activity = time.monotonic()
        self.events: list[list] = []        # [t, kind]  u_start | u_stop | b_start | b_stop
        self.finish_requested = False
        self.finish_bot_started = False
        self.finish_done_at = 0.0
        self.pending = False                # a turn is being judged / the next reply is being prepared
        self.user_speaking = False


class Timeline(FrameProcessor):
    """Passive recorder: when the joiner and the customer speak. Delivery metrics (pace, pauses, talk share, reply delay) come from this."""

    def __init__(self, st: State):
        super().__init__()
        self.st = st

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        st, now = self.st, time.monotonic()
        rel = round(now - st.t0, 2)
        if isinstance(frame, VADUserStartedSpeakingFrame):
            st.events.append([rel, "u_start"]); st.last_activity = now; st.user_speaking = True
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            st.events.append([rel, "u_stop"]); st.last_activity = now; st.user_speaking = False
        elif isinstance(frame, BotStartedSpeakingFrame):
            st.events.append([rel, "b_start"]); st.bot_speaking = True; st.last_activity = now
            if st.finish_requested:
                st.finish_bot_started = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            st.events.append([rel, "b_stop"]); st.bot_speaking = False; st.last_activity = now
            if st.finish_requested and st.finish_bot_started:
                st.finish_done_at = now
        await self.push_frame(frame, direction)


def _text(c) -> str:
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(p.get("text", "") for p in c if isinstance(p, dict))
    return ""


def turns_of(context: LLMContext) -> list[dict]:
    out = []
    for m in context.get_messages():
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            continue
        t = " ".join(_text(m.get("content")).split())
        if t and not t.startswith("[DIRECTOR]"):
            out.append({"role": m["role"], "text": t})
    return out


def last_exchange(context: LLMContext) -> tuple[str, str]:
    """(the customer's last line, everything Vishal said since)."""
    ts = turns_of(context)
    ai = max((i for i, t in enumerate(ts) if t["role"] == "assistant"), default=-1)
    said = " ".join(t["text"] for t in ts[ai + 1:] if t["role"] == "user")
    return (ts[ai]["text"] if ai >= 0 else ""), said


JUDGE_SYSTEM = ("You are a strict but fair sales coach scoring ONE answer from a trainee salesperson during a role-play phone call. You get what the customer asked, what the trainee "
                "said, what a good answer contains and the company facts. Judge ONLY against the rubric and facts. Reply with JSON only: "
                '{"status":"answered|partial|off","missed":[short phrases],"wrong":[short phrases],"catalogue":true|false,"note":"max 18 words"}. '
                "The rubric list is ordered: the FIRST TWO points are the core, the rest are bonus. Phone answers are short (two or three sentences is normal), so do not expect everything. "
                "answered = the core points are covered with substance and nothing is wrong, even if the bonus points are missing. partial = only one core point, or vague, or one real gap. off = does not answer, rambles, or deflects. "
                "wrong = a claim that contradicts the facts or an invented number/spec (saying 'I will confirm' is NOT wrong). catalogue = he offered to send a catalogue/brochure/WhatsApp "
                "instead of explaining. The transcript is speech-to-text from a phone line and may have small errors: do not penalise spelling or a mis-heard word.")


async def judge(client: AsyncOpenAI, ask: str, said: str, must: list[str], model: str) -> Verdict:
    if not said.strip():
        return Verdict("off", ["no answer heard"], note="silence")
    prompt = (f"COMPANY FACTS:\n{FACTS}\nCUSTOMER ASKED: {ask}\nTRAINEE SAID: {said[:1800]}\nA GOOD ANSWER: " + "; ".join(must))
    try:
        # gpt-oss counts its hidden reasoning inside max_tokens and Groq's json mode rejects it (tested 28 Oct 2026): plain text, low effort, parse the JSON ourselves.
        r = await asyncio.wait_for(client.chat.completions.create(
            model=model, temperature=0, max_tokens=900, reasoning_effort="low",
            messages=[{"role": "system", "content": JUDGE_SYSTEM}, {"role": "user", "content": prompt}]), JUDGE_BUDGET_S)
        raw = r.choices[0].message.content or ""
        m = re.search(r"\{.*\}", raw, re.S)
        d = json.loads(m.group(0))
        st = str(d.get("status", "unknown")).lower()
        return Verdict(st if st in ("answered", "partial", "off") else "unknown", [str(x) for x in d.get("missed", [])][:4],
                       [str(x) for x in d.get("wrong", [])][:3], bool(d.get("catalogue")), str(d.get("note", ""))[:160])
    except Exception as exc:
        logger.warning(f"Trainee: judge failed ({type(exc).__name__}: {str(exc)[:100]}), conversation continues")
        return Verdict("unknown", note="judge error")


WHO_SYSTEM = ('A phone call to a shared office line. The caller asked to speak to Vishal. Decide from what the person who answered said: reply with ONE word. '
              '"vishal" = the speaker is Vishal himself (e.g. "Vishal speaking", "yes this is Vishal", "Hello, Vishal here", or he simply answers as the person asked for). '
              '"other" = someone else answered or is arranging it ("one moment", "let me call him", "he is not here", "who is calling", "Galaxy, good afternoon"). '
              '"unclear" = cannot tell. Speech-to-text may have small errors.')


async def who_is_on(client: AsyncOpenAI, said: str, model: str) -> str:
    low = said.lower()
    if re.search(r"vishal (speaking|here)|(this is|it'?s|yes,? this is) vishal(?!'?s)|^yes,? speaking", low):
        return "vishal"       # cheap rule first: no model call, no delay
    try:
        r = await asyncio.wait_for(client.chat.completions.create(
            model=model, temperature=0, max_tokens=300, reasoning_effort="low",
            messages=[{"role": "system", "content": WHO_SYSTEM}, {"role": "user", "content": said[:400]}]), 2.5)
        w = (r.choices[0].message.content or "").strip().lower()
        return "vishal" if w.startswith("vishal") else "other" if w.startswith("other") else "unclear"
    except Exception:
        return "unclear"


class Gate(FrameProcessor):
    """Sits between the user aggregator and the LLM. Holds each finished Vishal turn, has it judged, lets the Director choose what the customer does next,
    puts that in as a [DIRECTOR] note, then releases the turn to the LLM. A tiny "Hmm." covers the wait when judging is slow."""

    def __init__(self, st: State, ctl: Director, tts: TraineeTTS, rec: dict, judge_client: AsyncOpenAI, worker_ref: dict):
        super().__init__()
        self.st, self.ctl, self.tts, self.rec, self.jc, self.wr = st, ctl, tts, rec, judge_client, worker_ref
        self.phase = 0              # 0: waiting for Vishal's reply to the opener
        self.task: asyncio.Task | None = None
        self.last_ack, self.last_ack_at, self.greeting, self.asks, self.repeats = "", 0.0, "", 0, 0
        self.first_ask_at = 0.0
        self.committed = False      # True once the director has moved: from then on the turn runs to the end (hand-over, note, release)
        self.model = os.getenv("TRAINEE_JUDGE_MODEL", "openai/gpt-oss-120b")

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, UserStartedSpeakingFrame) and self.task and not self.task.done() and not self.committed:
            self.task.cancel()      # he kept talking: the turn will be re-emitted, with everything he said, when he stops
            self.task = None
            self.st.pending = False
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, LLMContextFrame):
            if self.task and not self.task.done():
                if self.committed:        # a hand-over is under way: let it finish, then take the new turn
                    try:
                        await asyncio.shield(self.task)
                    except Exception:
                        pass
                else:
                    self.task.cancel()
            self.st.pending = True
            self.committed = False
            self.task = asyncio.create_task(self._turn(frame))
            return
        await self.push_frame(frame, direction)

    async def _wait_bot_done(self, started_after: float, limit: float):
        t_end = time.monotonic() + limit
        seen = False
        while time.monotonic() < t_end:
            if self.st.bot_speaking:
                seen = True
            elif seen or time.monotonic() - started_after > 2.5:
                return
            await asyncio.sleep(0.1)

    def _put_note(self, context: LLMContext, note: str) -> None:
        msgs = [m for m in context.get_messages() if not (isinstance(m, dict) and _text(m.get("content")).startswith("[DIRECTOR]"))]
        msgs.append({"role": "user", "content": note})
        context.set_messages(msgs)

    async def _turn(self, frame: LLMContextFrame):
        ack_task = None
        if self.st.finish_requested:       # the customer has already said goodbye: nothing more is spoken (a stale turn once made him say it twice)
            self.st.pending = False
            return
        try:
            ctx = frame.context
            ask, said = last_exchange(ctx)
            t_turn = time.monotonic()

            async def _ack():
                await asyncio.sleep(ACK_AFTER_S)
                opts = [a for a in ACKS[self.tts.speaker] if a != self.last_ack]
                self.last_ack = random.choice(opts)
                self.last_ack_at = time.monotonic()
                await self.push_frame(TTSSpeakFrame(self.last_ack))

            if self.phase == 0:       # whoever answered the shared line: wait until Vishal himself is on
                who = await who_is_on(self.jc, said, self.model)
                self.committed = True
                self.rec["verdicts"].append({"stage": "answering-the-phone", "who": who, "said": said[:300]})
                logger.info(f"Trainee: line answered by {who}: {said[:80]!r}")
                if who == "vishal" or (who == "unclear" and self.asks >= 1):
                    self.phase = 1
                    self.greeting = said    # judged together with his first real answer (name, company)
                    # The situation and the first question are said from a script, not by the model: on 28 Oct 13:38 the model answered "Right." and the
                    # stop sequence cut the rest, so the trainee was marked down for not answering a question he was never asked.
                    line = random.choice(INTRO_LINES)
                    self.rec["verdicts"].append({"stage": "intro-line", "said": line})
                    self.st.pending = False
                    await self.push_frame(TTSSpeakFrame(line))
                    return
                else:
                    self.asks += 1
                    if self.first_ask_at == 0.0:
                        self.first_ask_at = time.monotonic()
                    # a noisy office answers 'Hello?' several times in a few seconds: give up only after 4 tries AND at least 75 s of trying
                    if self.asks >= 4 and time.monotonic() - self.first_ask_at >= 75:
                        dec = self.ctl.give_up("unavailable")
                        decision_note, switch, fixed, finish, speaker = dec.note, False, "", True, dec.speaker
                    else:
                        decision_note, switch, fixed, finish, speaker = (
                            f"[DIRECTOR] Speaking now: {self.ctl.who()}. Someone other than Vishal answered. Respond in a few natural words: if they said hold on or one moment, say "
                            "'Sure, I'll hold' or similar; if they asked who is calling or what it is about, say you are a customer who wants to talk to Vishal about home automation; "
                            "otherwise ask politely for Vishal again. One short sentence. Do not start your story yet.", False, "", False, self.ctl.speaker)
            elif REPEAT_RX.search(said.strip()) and len(said.split()) <= 5 and self.repeats < 2:
                # "Sorry?", "Pardon", "Can you repeat" is not an answer: the customer says it again, simpler, and nothing is scored (28 Oct test call)
                self.repeats += 1
                self.committed = True
                self.rec["verdicts"].append({"t": round(time.monotonic() - self.st.t0, 1), "stage": "asked-to-repeat", "said": said[:200]})
                decision_note, switch, fixed, finish, speaker = (
                    f"[DIRECTOR] Speaking now: {self.ctl.who()}. He did not catch what you said. Repeat your last question once, a little slower and in simpler words, in one sentence. Do not add anything new.",
                    False, "", False, self.ctl.speaker)
            else:
                self.repeats = 0
                if time.monotonic() - self.last_ack_at > 8:
                    ack_task = asyncio.create_task(_ack())
                stage, depth, d_no = self.ctl.stage, self.ctl.depth, self.ctl.di + 1
                judged = (f"[At the start of the call he said: {self.greeting[:200]}] " if stage.key == "intro" and self.greeting else "") + said
                if self.ctl.in_then:       # an answer to a follow-up question: not scored, no judge call, no delay
                    v = Verdict("answered", note="follow-up question")
                else:
                    v = await judge(self.jc, ask, judged, depth.must, self.model)
                self.committed = True
                dec = self.ctl.on_vishal_turn(v)
                decision_note, switch, fixed, finish, speaker = dec.note, dec.switch_voice, dec.fixed_before, dec.finish, dec.speaker
                self.rec["verdicts"].append({"t": round(time.monotonic() - self.st.t0, 1), "stage": stage.key, "depth": d_no, "status": v.status, "missed": v.missed, "wrong": v.wrong,
                                             "catalogue": v.catalogue, "note": v.note, "said": said[:600], "judge_ms": int((time.monotonic() - t_turn) * 1000)})
                logger.info(f"Trainee: [{stage.key}] {v.status} missed={v.missed} wrong={v.wrong} -> {speaker}{' FINISH' if finish else ''} ({int((time.monotonic() - t_turn) * 1000)} ms)")
            if ack_task and ack_task.done() is False:
                ack_task.cancel()
            if switch:
                if fixed:
                    t_fixed = time.monotonic()
                    await self.push_frame(TTSSpeakFrame(fixed))
                    await self._wait_bot_done(t_fixed, 14)
                    await asyncio.sleep(0.45)
                self.tts.set_speaker(speaker)
                self.rec["switches"].append({"t": round(time.monotonic() - self.st.t0, 1), "to": speaker})
            self._put_note(ctx, decision_note)
            if finish:
                self.st.finish_requested = True
            self.st.pending = False
            await self.push_frame(frame)
        except asyncio.CancelledError:
            raise
        except Exception as exc:       # never leave the line dead: let the model answer without a director note
            logger.exception(f"Trainee: gate failed: {exc}")
            self.st.pending = False
            await self.push_frame(frame)
        finally:
            if ack_task and not ack_task.done():
                ack_task.cancel()      # a cancelled turn must not still say "Hmm."


class PatientTurnStop(SpeechTimeoutUserTurnStopStrategy):
    """Salespeople explain at length with pauses; wait longer after a long statement than after a question."""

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
        if (self._user_speech_wait_done and self._stt_wait_done and not self._vad_user_speaking and not self._extended and self._wants_more_time()):
            self._extended = True
            self._user_speech_wait_done = False
            self._user_speech_timeout_task = self.task_manager.create_task(self._user_speech_timeout_handler(PATIENT_SECS), f"{self}::_patient_timeout")
            return
        await super()._maybe_trigger_user_turn_stopped()


async def run_trainee_conversation(audio: CallAudio, hangup_requested: asyncio.Event, remote_ended: asyncio.Event, answered: asyncio.Event,
                                   job: dict, rec: dict) -> list[dict]:
    """Run the whole practice call. rec is filled in place (spoken lines, verdicts, timeline) so a crash still leaves a record."""
    lang = str(job.get("lang", "en")).lower()
    st = State()
    rec.update(t0=st.t0, spoken=[], verdicts=[], switches=[], tts_chars=0)
    ctl = Director(patience=int(job.get("patience", 3)))
    tts = TraineeTTS(rec)

    transport = SipTransport(audio, TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                                                    audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(sample_rate=SAMPLE_RATE,
                                                      params=VADParams(confidence=0.6, start_secs=0.15, stop_secs=0.4, min_volume=0.4)))
    stt = GroqSTTService(api_key=load_keys()[0], http_client=groq_http_client(),
                         include_prob_metrics=True,   # Whisper's own confidence, so the noise filter can drop background voices (28 Oct: "Kasiya, please get out" was taken as Vishal)
                         settings=GroqSTTService.Settings(model=os.getenv("TRAINEE_STT_MODEL", "whisper-large-v3"), prompt=STT_PROMPT,
                                                          language=Language.HI if lang == "hi" else Language.EN))
    llm = RotatingGroqLLMService(api_key=load_keys()[0], settings=GroqLLMService.Settings(
        model=os.getenv("TRAINEE_MODEL", "openai/gpt-oss-120b"), system_instruction=PERSONA_BASE, temperature=0.7, max_completion_tokens=400,
        extra={"reasoning_effort": "low", "stop": ["[DIRECTOR", "Speaking now:"]}))
    judge_client = AsyncOpenAI(api_key=load_keys()[0], base_url="https://api.groq.com/openai/v1", http_client=groq_http_client())

    context = LLMContext()
    user_agg, assistant_agg = LLMContextAggregatorPair(context, user_params=LLMUserAggregatorParams(
        user_turn_strategies=UserTurnStrategies(stop=[PatientTurnStop(user_speech_timeout=TURN_SECS)]),
        user_mute_strategies=[MuteUntilFirstBotCompleteUserMuteStrategy()]))

    worker_ref: dict = {}
    gate = Gate(st, ctl, tts, rec, judge_client, worker_ref)
    meter = LevelMeter()      # how loud the trainee normally is: a much quieter "voice" is someone else in the room
    pipeline = Pipeline([transport.input(), meter, vad, Timeline(st), stt, TraineeNoiseFilter(meter=meter), user_agg, gate, llm, tts, transport.output(), assistant_agg])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=SAMPLE_RATE, audio_out_sample_rate=SAMPLE_RATE))
    worker_ref["w"] = worker
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    async def _greet():
        await answered.wait()
        await asyncio.sleep(1.3)       # a person lets the phone settle before speaking
        await worker.queue_frames([TTSSpeakFrame("Hello? Hello, is this Galaxy Home Automation? Can I speak to Vishal please?")])

    @worker.event_handler("on_pipeline_started")
    async def _started(_w, _f):
        asyncio.create_task(_greet())

    async def _hangup(reason: str):
        logger.info(f"Trainee: hangup ({reason})")
        rec["ended_by"] = reason
        hangup_requested.set()
        await worker.queue_frames([EndTaskFrame()])

    async def _watchdog():
        done = asyncio.create_task(remote_ended.wait())
        try:
            await asyncio.wait_for(asyncio.shield(done), timeout=MAX_SECONDS)
        except asyncio.TimeoutError:
            logger.warning(f"Trainee: {MAX_SECONDS}s call limit")
            rec["ended_by"] = "time-limit"
            hangup_requested.set()
        finally:
            done.cancel()
        await worker.cancel()

    async def _supervisor():
        """Silence nudges, the polite end after the customer's last line, and the failsafe."""
        await answered.wait()
        nudges, fin_at = 0, 0.0
        while True:
            await asyncio.sleep(1.0)
            now = time.monotonic()
            if st.finish_requested:
                fin_at = fin_at or now
                if st.finish_done_at and now - st.finish_done_at > 1.2:
                    await _hangup("director-finished:" + ctl.outcome)
                    return
                if now - fin_at > FINISH_FAILSAFE_S:
                    await _hangup("finish-failsafe")
                    return
                continue
            if st.bot_speaking or st.pending or st.user_speaking or not st.events:
                continue
            waiting = gate.phase == 0           # someone is fetching Vishal: a longer hold, and the nudge asks for him
            if now - st.last_activity > (22.0 if waiting else 9.0):
                if nudges >= (3 if waiting else 2):
                    ctl.finished, ctl.outcome = True, "silent"
                    st.finish_requested = True
                    await worker.queue_frames([TTSSpeakFrame("Hello? I think the line is bad. I'll call you back later, bye.")])
                    continue
                await worker.queue_frames([TTSSpeakFrame("Hello? Is Vishal there?" if waiting else NUDGES[nudges])])
                nudges += 1
                st.last_activity = now
                rec.setdefault("nudges", 0)
                rec["nudges"] += 1

    wd = asyncio.create_task(_watchdog())
    sup = asyncio.create_task(_supervisor())
    started = time.time()
    try:
        await runner.run()
    finally:
        wd.cancel()
        sup.cancel()
        rec.update(director=ctl.summary(), events=st.events, seconds=int(time.time() - started), turns=turns_of(context))
        for t in (gate.task,):
            if t and not t.done():
                t.cancel()
    return rec["turns"]


# ---------------------------------------------------------------- dialling a job from the live agent

def _safe(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "", name) or "trainee"


async def place_trainee_call(host, phone, number: str, job: dict) -> Path:
    """Dial, run the practice call, save the folder. `host` is the running main module (CallResult, _after_answer, ...)."""
    name = job.get("name", "Trainee")
    folder = OUT_ROOT / f"{datetime.now():%Y-%m-%d_%H%M}_{_safe(name)}"
    folder.mkdir(parents=True, exist_ok=True)
    rec: dict = {"t0": time.monotonic(), "spoken": [], "verdicts": [], "switches": [], "tts_chars": 0}
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    answered_evt, ended_evt, hangup_requested = asyncio.Event(), asyncio.Event(), asyncio.Event()
    res = host.CallResult()
    res.audio = audio
    sip_end: dict = {}

    def on_event(kind: str, info: dict):
        def _apply():
            if kind == "answered":
                res.answered = True
                res.started_at = datetime.now().astimezone()
                answered_evt.set()
            elif kind == "ended":
                sip_end.update(info)
                ended_evt.set()
        loop.call_soon_threadsafe(_apply)

    flag = asyncio.create_task(host._touch_call_flag())
    try:
        try:
            call = await phone.dial(number, audio, on_event)
        except Exception as exc:
            logger.error(f"Trainee: dial failed: {exc}")
            res.ended_reason = "dial-failed"
            return _save(folder, job, rec, res, number)
        convo = asyncio.create_task(run_trainee_conversation(audio, hangup_requested, ended_evt, answered_evt, job, rec))
        waiter, ender = asyncio.create_task(answered_evt.wait()), asyncio.create_task(ended_evt.wait())
        await asyncio.wait({waiter, ender}, timeout=host.RING_TIMEOUT_S, return_when=asyncio.FIRST_COMPLETED)
        waiter.cancel(); ender.cancel()
        if not res.answered:
            if not ended_evt.is_set():
                phone.hangup(call)
                try:
                    await asyncio.wait_for(ended_evt.wait(), 10)
                except asyncio.TimeoutError:
                    pass
                res.ended_reason = "not-answered"
            else:
                res.ended_reason = sip_end.get("reason", "unknown")
                res.sip_detail = sip_end.get("sip_detail", "")
            ended_evt.set()
            try:
                await asyncio.wait_for(convo, 15)
            except Exception:
                convo.cancel()
            return _save(folder, job, rec, res, number)
        await host._after_answer(res, convo, ended_evt, hangup_requested, lambda: phone.hangup(call), name, report=None)
        return _save(folder, job, rec, res, number)
    finally:
        flag.cancel()
        await asyncio.gather(flag, return_exceptions=True)


def _save(folder: Path, job: dict, rec: dict, res, number: str) -> Path:
    rec = {k: v for k, v in rec.items() if k != "t0"}
    rec.update(job=job, number_tail=number[-4:], answered=res.answered, ended_reason=res.ended_reason,
               started_at=res.started_at.isoformat() if res.started_at else None, recording_error=res.recording_error,
               saved_at=datetime.now().isoformat(timespec="seconds"))
    if res.mp3:
        (folder / "call.mp3").write_bytes(res.mp3)
    (folder / "call.json").write_text(json.dumps(rec, ensure_ascii=False, indent=1), encoding="utf-8")
    logger.info(f"Trainee: saved {folder} (answered={res.answered}, reason={res.ended_reason}, {rec.get('tts_chars', 0)} TTS chars)")
    cmd = os.getenv("TRAINEE_REPORT_CMD", "").strip()
    if cmd and res.answered:   # detached, never on the call path; the report does its own scoring and sends it to Krish
        import subprocess
        try:
            subprocess.Popen(cmd.replace("{dir}", str(folder)), shell=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=0x00000008 | 0x00000200 if os.name == "nt" else 0)
        except Exception as exc:
            logger.warning(f"Trainee: could not start the report command: {exc}")
    return folder


async def watch_jobs(host, phone, line: dict, line_free: asyncio.Event, take_line, release_line, active: dict) -> None:
    """Poll DATA_DIR/trainee_jobs for job files. Uses the same one-call-at-a-time line lock as every other call, so it never collides with a
    live call. A job file older than 30 minutes is dropped (nobody should be rung long after they were scheduled)."""
    jobs_dir = Path(os.getenv("DATA_DIR", "data")) / "trainee_jobs"
    jobs_dir.mkdir(parents=True, exist_ok=True)
    logger.info(f"Trainee: job folder {jobs_dir} (TRAINEE_CALLS=on)")
    while True:
        await asyncio.sleep(5)
        try:
            files = sorted(jobs_dir.glob("*.json"))
            if not files or line["busy"]:
                continue
            f = files[0]
            if time.time() - f.stat().st_mtime > 1800:
                f.rename(f.with_suffix(".expired")); logger.info(f"Trainee: job {f.name} expired, not dialling"); continue
            job = json.loads(f.read_text(encoding="utf-8"))
            f.rename(f.with_suffix(".running"))
        except Exception as exc:
            logger.warning(f"Trainee: job read failed: {exc}")
            continue
        number = host.to_viva_number(job.get("number", ""))
        if not number or not job.get("staff", False):
            logger.warning(f"Trainee: job {f.name} refused (needs a valid number and \"staff\": true, internal staff numbers only)")
            f.with_suffix(".running").rename(f.with_suffix(".refused"))
            continue
        take_line()
        active["id"] = "trainee-" + uuid.uuid4().hex[:6]
        try:
            try:      # pick up edited scenario/call code without restarting the live agent (the module object stays, its functions are replaced)
                import importlib, sys as _sys
                importlib.reload(_sys.modules["trainee_scenario"])
                importlib.reload(_sys.modules[__name__])
                logger.info("Trainee: scenario and call code reloaded")
            except Exception as exc:
                logger.warning(f"Trainee: reload failed, using the code loaded at start: {exc}")
            logger.info(f"Trainee: calling {job.get('name')} ({number[-4:]}) for a practice call")
            folder = await _sys.modules[__name__].place_trainee_call(host, phone, number, job)
            f.with_suffix(".running").rename(f.with_suffix(".done"))
            logger.info(f"Trainee: done -> {folder}")
        except Exception as exc:
            logger.exception(f"Trainee: call failed: {exc}")
            try:
                f.with_suffix(".running").rename(f.with_suffix(".failed"))
            except OSError:
                pass
        finally:
            active["id"] = None
            release_line()
