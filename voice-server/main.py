"""Galaxy voice agent — Karishma's daily site-report calls, self-hosted.

Runs as one always-on container on the office server PC:
  CRM "Call Now" / daily cron → Firestore voiceCalls/{id} (status: queued)
  → this process dials via the Viva SIP account → Karishma talks (Hindi/English)
  → transcript + English report + recording saved on the employee in the CRM.
Incoming: the same process registers the Viva account, so calls to the DID
ring here. An employee calling in gets the site-report call; anyone else gets
Karishma as receptionist, and their message lands in the CRM's
"Unrecognized inbound calls" panel.

Usage:
  python main.py                                   # serve: watch Firestore, dial queued calls
  python main.py --test-call 91XXXXXXXXXX --name Rahul   # one call, no Firestore; prints results
"""

from __future__ import annotations

import argparse
import asyncio
import os
import signal
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv
from loguru import logger

load_dotenv()

from bot import CALLBACK_CTX, run_conversation  # noqa: E402
from report import build_report, encode_mp3, transcript_text, translate_transcript  # noqa: E402
from sip_phone import CallAudio, InboundCall, SipConfig, SipPhone, to_viva_number  # noqa: E402

VERSION = "1.3.0"  # 1.3.0: source "callback-request" = say "please call me back" in Hindi, hang up. 1.2.0: "are you free?" + call-back scheduling, noise/background-voice filters. 1.1.0: honours voiceCalls notBefore
RING_TIMEOUT_S = int(os.getenv("RING_TIMEOUT_SECONDS", "45"))
HEARTBEAT_S = 45
MAX_QUEUE_AGE_S = 2 * 60 * 60
DATA_DIR = Path(os.getenv("DATA_DIR", "/data"))
HEALTH_FILE = Path(os.getenv("HEALTH_FILE", "/tmp/voice-agent-alive"))
STATUS_WRITER = ThreadPoolExecutor(max_workers=1)
INBOUND_ENABLED = os.getenv("INBOUND_CALLS", "on").lower() != "off"
# Callers Karishma never picks up for — the owner's own phone (he asked to be
# left out of incoming handling). Comma-separated; any format.
INBOUND_IGNORE = {
    to_viva_number(n) or n.strip()
    for n in os.getenv("INBOUND_IGNORE_NUMBERS", "919082648901").split(",")
    if n.strip()
}

logger.remove()
logger.add(sys.stderr, level=os.getenv("LOG_LEVEL", "INFO"))


class CallResult:
    def __init__(self):
        self.answered = False
        self.started_at: datetime | None = None
        self.ended_at: datetime | None = None
        self.ended_reason = "unknown"
        self.transcript: list[dict] = []
        self.report: dict | None = None
        self.mp3 = b""
        self.recording_error = ""
        self.audio: CallAudio | None = None
        self.sip_detail = ""  # Viva's rejection line, e.g. "SIP/2.0 403 Forbidden"


CALL_FLAG = DATA_DIR / "call-active"


def not_before_of(data: dict) -> datetime | None:
    """voiceCalls.notBefore (ISO-8601 UTC, written by api/vapi daily-calls):
    the 9:30 PM daily calls are queued earlier in the evening — Vercel's daily
    cron can fire anywhere in its hour — and held here until that moment, so
    they ring at 9:30 PM sharp."""
    raw = data.get("notBefore")
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


async def _touch_call_flag():
    """Tells the host's WSL memory-cap task (wsl-dynamic-cap.ps1) not to
    restart WSL — which would kill this container — mid-call."""
    try:
        while True:
            try:
                DATA_DIR.mkdir(parents=True, exist_ok=True)
                CALL_FLAG.write_text(str(time.time()))
            except OSError:
                pass
            await asyncio.sleep(5)
    finally:
        CALL_FLAG.unlink(missing_ok=True)


async def place_call(phone: SipPhone, number: str, employee_name: str, on_status=lambda s: None, known_sites: list[str] | None = None, purpose: str = "daily") -> CallResult:
    """Dial, talk, hang up. Never raises for call-level failures — they end up in endedReason."""
    flag = asyncio.create_task(_touch_call_flag())
    try:
        return await _place_call(phone, number, employee_name, on_status, known_sites, purpose)
    finally:
        flag.cancel()
        await asyncio.gather(flag, return_exceptions=True)


async def _place_call(phone: SipPhone, number: str, employee_name: str, on_status=lambda s: None, known_sites: list[str] | None = None, purpose: str = "daily") -> CallResult:
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    answered_evt, ended_evt, hangup_requested = asyncio.Event(), asyncio.Event(), asyncio.Event()
    res = CallResult()
    res.audio = audio
    sip_end: dict = {}

    def on_event(kind: str, info: dict):
        def _apply():
            if kind == "ringing":
                on_status("ringing")
            elif kind == "answered":
                res.answered = True
                res.started_at = datetime.now(timezone.utc)
                answered_evt.set()
                on_status("in-progress")
            elif kind == "ended":
                sip_end.update(info)
                ended_evt.set()
        loop.call_soon_threadsafe(_apply)

    try:
        call = await phone.dial(number, audio, on_event)
    except Exception as exc:
        logger.error(f"dial failed: {exc}")
        res.ended_reason = "dial-failed"
        res.ended_at = datetime.now(timezone.utc)
        return res

    # Everything that can happen before pickup does: pre-render the opening
    # line and build/start the pipeline while it rings, so it plays the
    # instant they answer. location-reminder calls are a single announcement
    # (no STT/LLM back-and-forth) — see announcement.py for why.
    is_announcement = purpose in ("location-reminder", "callback-request")
    from prompts import opening_line, location_reminder_message, callback_request_message
    if purpose == "callback-request":
        message = callback_request_message(employee_name)
    else:
        message = location_reminder_message(employee_name) if is_announcement else opening_line(employee_name)

    greeting_task = None
    if os.getenv("TTS_PROVIDER", "edge").lower() == "edge":
        from edge_tts_service import synthesize_pcm

        greeting_task = asyncio.create_task(
            synthesize_pcm(message, os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural"))
        )
    if is_announcement:
        from announcement import run_announcement
        convo = asyncio.create_task(
            run_announcement(audio, message, hangup_requested, ended_evt, answered_evt, greeting_task)
        )
    else:
        convo = asyncio.create_task(
            run_conversation(audio, employee_name, hangup_requested, ended_evt, answered_evt, greeting_task, known_sites)
        )

    # Wait for pickup (or failure / no answer).
    waiter = asyncio.create_task(answered_evt.wait())
    ender = asyncio.create_task(ended_evt.wait())
    await asyncio.wait({waiter, ender}, timeout=RING_TIMEOUT_S, return_when=asyncio.FIRST_COMPLETED)
    waiter.cancel(); ender.cancel()

    if not res.answered:
        if not ended_evt.is_set():
            phone.hangup(call)
            try:
                await asyncio.wait_for(ended_evt.wait(), 10)
            except asyncio.TimeoutError:
                pass
            res.ended_reason = "customer-did-not-answer"
        else:
            res.ended_reason = sip_end.get("reason", "unknown")
            res.sip_detail = sip_end.get("sip_detail", "")
        ended_evt.set()  # stops the pipeline via its watchdog
        try:
            await asyncio.wait_for(convo, 15)
        except Exception:
            convo.cancel()
        res.ended_at = datetime.now(timezone.utc)
        # a location reminder that was not picked up still gets a recording (the ringing / busy tone), so every
        # reminder call in the CRM has something to play
        if is_announcement:
            try:
                rec = audio.mixed_recording()
                if rec:
                    res.mp3 = await asyncio.to_thread(encode_mp3, rec)
            except Exception as exc:
                res.recording_error = f"encode failed: {exc}"
                logger.warning(f"recording encode failed: {exc}")
        return res

    # Answered — the conversation is already running; wait for it to finish.
    # No transcript to summarize for a one-way announcement — skip the LLM
    # call entirely rather than asking it to report on an empty exchange.
    await _after_answer(res, convo, ended_evt, hangup_requested, lambda: phone.hangup(call),
                        employee_name, report=None if is_announcement else "daily")
    return res


async def _after_answer(res: CallResult, convo: asyncio.Task, ended_evt: asyncio.Event,
                        hangup_requested: asyncio.Event, hang_up, name: str, report: str | None) -> None:
    """Wait for the conversation to end, hang up if the far end hasn't, then
    build the report ("daily" / "reception" / None) and the recording."""
    crash = ""
    try:
        res.transcript = await convo
    except Exception as exc:
        logger.exception(f"conversation crashed: {exc}")
        hangup_requested.set()
        res.ended_reason = "bot-error"
        crash = f"{type(exc).__name__}: {exc}"[:300]

    if ended_evt.is_set():
        if res.ended_reason == "unknown":
            res.ended_reason = "customer-ended-call"
    else:
        await asyncio.sleep(0.3)  # let the last ~80 ms of goodbye audio leave the buffer
        hang_up()
        try:
            await asyncio.wait_for(ended_evt.wait(), 10)
        except asyncio.TimeoutError:
            logger.warning("no BYE confirmation within 10s")
        if res.ended_reason == "unknown":
            res.ended_reason = "completed"
    res.ended_at = datetime.now(timezone.utc)

    if report:
        res.report = await build_report(res.transcript, name, reception=report == "reception")
    try:
        rec = res.audio.mixed_recording()
        if not rec:
            res.recording_error = "no audio was captured on the call"
        else:
            res.mp3 = await asyncio.to_thread(encode_mp3, rec)
    except Exception as exc:
        res.recording_error = f"encode failed: {exc}"
        logger.warning(f"recording encode failed: {exc}")
    if crash:  # shown on the call in the CRM, so a "Bot Error" says what broke without opening the server log
        res.recording_error = f"Bot crashed - {crash}"


async def answer_call(call: InboundCall, name: str, reception: bool, known_sites: list[str] | None = None) -> CallResult:
    """Pick up an incoming call (still ringing) and run it to the end."""
    flag = asyncio.create_task(_touch_call_flag())
    try:
        return await _answer_call(call, name, reception, known_sites)
    finally:
        flag.cancel()
        await asyncio.gather(flag, return_exceptions=True)


async def _answer_call(call: InboundCall, name: str, reception: bool, known_sites: list[str] | None) -> CallResult:
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    answered_evt, ended_evt, hangup_requested = asyncio.Event(), asyncio.Event(), asyncio.Event()
    res = CallResult()
    res.audio = audio

    def on_event(kind: str, info: dict):
        if kind == "answered":
            res.answered = True
            res.started_at = datetime.now(timezone.utc)
            answered_evt.set()
        elif kind == "ended":
            ended_evt.set()

    call.on_event = on_event  # a CANCEL while it still rings ends things too

    from prompts import inbound_opening_line, reception_opening_line

    # The employee rang us: Karishma picks up ("I'll take today's update"), not "calling for" it.
    greeting = reception_opening_line() if reception else inbound_opening_line(name)
    greeting_task = None
    if os.getenv("TTS_PROVIDER", "edge").lower() == "edge":
        from edge_tts_service import synthesize_pcm

        greeting_task = asyncio.create_task(synthesize_pcm(greeting, os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural")))
    convo = asyncio.create_task(
        run_conversation(audio, name, hangup_requested, ended_evt, answered_evt, greeting_task, known_sites,
                         reception=reception, caller_number=call.caller, greeting_text=greeting)
    )
    # Pick up almost at once: Viva's test calls were cancelled ~1.3 s after
    # arriving. The greeting renders during this short ring and the first
    # second after answer (bot.py waits up to 3 s for the pre-render).
    await asyncio.sleep(float(os.getenv("INBOUND_RING_SECONDS", "0.3")))
    if not await call.answer(audio, on_event):
        ended_evt.set()  # stops the pipeline via its watchdog
        try:
            await asyncio.wait_for(convo, 15)
        except Exception:
            convo.cancel()
        res.ended_reason = "customer-ended-call"  # hung up while it rang
        res.ended_at = datetime.now(timezone.utc)
        return res

    await _after_answer(res, convo, ended_evt, hangup_requested, lambda: asyncio.create_task(call.hangup()),
                        name, report="reception" if reception else "daily")
    return res


async def answer_twin(call: InboundCall, crm=None) -> None:
    """Krish's mobile -> his voice twin (twin_call.py, brain = Galaxy HQ, passphrase first). Until 30 Sep 2026 his
    number was rejected with 486 Busy (INBOUND_IGNORE), so every test call he made was cut at once; the twin routing
    lived only on the unmerged feat/inbound-no-vapi branch. TWIN_CALLS=off restores the old reject."""
    from twin_call import run_twin_conversation

    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    answered_evt, ended_evt, hangup_requested = asyncio.Event(), asyncio.Event(), asyncio.Event()

    started: dict = {}

    def on_event(kind: str, info: dict):
        if kind == "answered":
            started["at"] = datetime.now(timezone.utc)
            answered_evt.set()
        elif kind == "ended":
            ended_evt.set()

    call.on_event = on_event
    call.media_timeout = 150   # Krish talks for minutes and the PC's network blips; do not hang up on a short drop
    call.ring()
    convo = asyncio.create_task(run_twin_conversation(audio, hangup_requested, ended_evt, answered_evt))
    await asyncio.sleep(float(os.getenv("INBOUND_RING_SECONDS", "0.3")))
    logger.info("Incoming: Krish -> voice twin")
    if not await call.answer(audio, on_event):
        ended_evt.set()
        try:
            await asyncio.wait_for(convo, 15)
        except Exception:
            convo.cancel()
        return
    hang = asyncio.create_task(hangup_requested.wait())
    await asyncio.wait({convo, hang, asyncio.create_task(ended_evt.wait())}, return_when=asyncio.FIRST_COMPLETED)
    logger.info(f"Twin call over: conversation_done={convo.done()} hangup_requested={hangup_requested.is_set()} far_end_ended={ended_evt.is_set()}")
    if hangup_requested.is_set() and not ended_evt.is_set():
        await call.hangup()
    turns: list[dict] = []
    try:
        turns = await asyncio.wait_for(convo, 20) or []
    except Exception:
        convo.cancel()
    if crm is not None and started:
        try:
            await save_twin_call(crm, call, audio, turns, started["at"], hangup_requested.is_set())
        except Exception as exc:
            logger.exception(f"couldn't save the twin call to the CRM: {exc}")


async def save_twin_call(crm, call: InboundCall, audio: CallAudio, turns: list[dict], started_at: datetime,
                         we_hung_up: bool) -> None:
    """Test calls from the owner's own phone used to vanish: no recording, no transcript. Save them like any
    inbound call — on the employee whose contact matches the number, else in the Employees page's
    "Unrecognized inbound calls" panel."""
    try:
        match = await asyncio.wait_for(asyncio.to_thread(crm.find_employee_by_phone, call.caller), 3)
    except Exception:
        match = crm.find_employee_in_cache(call.caller)
    employee_id, name = match if match else ("", "")
    name = name.strip() or "Krish"
    res = CallResult()
    res.answered, res.audio = True, audio
    try:
        rec = audio.mixed_recording()
        if rec:
            res.mp3 = await asyncio.to_thread(encode_mp3, rec)
        else:
            res.recording_error = "no audio was captured on the call"
    except Exception as exc:
        res.recording_error = f"encode failed: {exc}"
    call_id = f"in-{datetime.now().strftime('%Y%m%d-%H%M%S')}-{call.caller[-4:]}"
    rec_url, rec_error = await upload_recording(crm, res, employee_id or "unmatched", call_id)
    who = {"assistant": "Galaxy AI", "user": name}
    text = chr(10).join(f"{who[t['role']]}: {t['text']}" for t in turns)
    common = dict(
        call_id=call_id, started_at=started_at, ended_at=datetime.now(timezone.utc),
        ended_reason="completed" if we_hung_up else "customer-ended-call",
        transcript=text, transcript_original="", recording_url=rec_url, recording_error=rec_error, report=None,
    )
    if match:
        await asyncio.to_thread(crm.save_call, employee_id=employee_id, answered=True, source="inbound",
                                direction="inbound", **common)
    else:
        await asyncio.to_thread(crm.save_unmatched_call, caller_number=call.caller, **common)
    logger.info(f"Twin call {call_id} saved: {len(turns)} turns, recording {'yes' if rec_url else 'no'}")


# ── serve mode ─────────────────────────────────────────────────────────────

async def serve(phone: SipPhone, sip_account: str):
    from crm import Crm

    crm = Crm(os.environ.get("FIREBASE_SERVICE_ACCOUNT_FILE", "/run/secrets/firebase.json"))
    loop = asyncio.get_running_loop()
    jobs: asyncio.Queue[str] = asyncio.Queue()
    seen: set[str] = set()
    active: dict[str, str | None] = {"id": None}

    def on_job(call_id: str, data: dict):
        if call_id in seen:
            return
        seen.add(call_id)
        # Held until its notBefore (9:30 PM for the daily call). If this server
        # restarts meanwhile, the queued doc is seen again and re-held.
        wait = 0.0
        nb = not_before_of(data)
        if nb:
            wait = (nb - datetime.now(timezone.utc)).total_seconds()
        if wait > 0:
            logger.info(f"Job {call_id}: holding {wait / 60:.1f} min until {nb.isoformat()}")
            loop.call_later(wait, jobs.put_nowait, call_id)
        else:
            jobs.put_nowait(call_id)

    crm.listen_for_queued(loop, on_job)

    # One call at a time, whichever direction: an incoming call while we're on
    # another gets "busy", and a queued outbound call waits for the line.
    line = {"busy": False}
    line_free = asyncio.Event()
    line_free.set()

    def take_line():
        line["busy"] = True
        line_free.clear()

    def release_line():
        line["busy"] = False
        line_free.set()

    def on_incoming(call: InboundCall):
        if call.caller in INBOUND_IGNORE and os.getenv("TWIN_CALLS", "on").lower() == "off":
            logger.info(f"Incoming call from {call.caller} is on INBOUND_IGNORE_NUMBERS - not answering")
            asyncio.create_task(call.reject(486))
            return
        if line["busy"]:
            logger.info(f"Incoming call from {call.caller} while another call is on — busy")
            asyncio.create_task(call.reject(486))
            return
        take_line()

        async def _run():
            active["id"] = f"inbound-{call.call_id[:12]}"
            try:
                if call.caller in INBOUND_IGNORE:   # Krish's own mobile -> his voice twin (passphrase first), not Karishma
                    await answer_twin(call, crm)
                    return
                await handle_incoming(crm, call)
            except Exception as exc:
                logger.exception(f"incoming call failed: {exc}")
                await call.hangup()
            finally:
                active["id"] = None
                release_line()

        asyncio.create_task(_run())

    registration = None
    if INBOUND_ENABLED:
        phone.on_incoming = on_incoming
        registration = asyncio.create_task(phone.run_registration())

    async def heartbeat_loop():
        while True:
            try:
                await asyncio.to_thread(crm.heartbeat, sip_account=sip_account, active_call_id=active["id"], version=VERSION,
                                        inbound_registered=phone.registered if INBOUND_ENABLED else None)
                HEALTH_FILE.write_text(str(time.time()))
            except Exception as exc:
                logger.warning(f"heartbeat failed: {exc}")
            await asyncio.sleep(HEARTBEAT_S)

    hb = asyncio.create_task(heartbeat_loop())

    async def employee_cache_loop():
        # Keep the employee roster warm so an incoming call's caller lookup is
        # instant — a cold Firestore read took ~4 s and callers hung up.
        while True:
            try:
                await asyncio.to_thread(crm.find_employee_by_phone, "0" * 10)
            except Exception as exc:
                logger.warning(f"employee roster refresh failed: {exc}")
            await asyncio.sleep(540)

    roster = asyncio.create_task(employee_cache_loop()) if INBOUND_ENABLED else None

    if INBOUND_ENABLED and os.getenv("TWIN_CALLS", "on").lower() != "off":
        from twin_call import context_refresher
        twin_ctx = asyncio.create_task(context_refresher())   # keeps Krish's twin context warm so answering is instant

    from netwatch import watch as netwatch
    net_task = asyncio.create_task(netwatch())   # logs the exact second internet / DNS / HQ drops

    # Sales-trainee practice calls (28 Oct 2026): internal staff only, job files in DATA_DIR/trainee_jobs. Off unless TRAINEE_CALLS=on.
    trainee_task = None
    if os.getenv("TRAINEE_CALLS", "off").lower() == "on":
        from trainee_call import watch_jobs
        trainee_task = asyncio.create_task(watch_jobs(sys.modules[__name__], phone, line, line_free, take_line, release_line, active))

    # One call at a time: the Viva account's channel count is small, and a
    # queue of daily calls finishing a few minutes apart is fine.
    try:
        while True:
            call_id = await jobs.get()
            while line["busy"]:
                await line_free.wait()
            take_line()
            try:
                try:
                    data = await asyncio.to_thread(crm.claim, call_id)
                except Exception as exc:   # a failed Firestore read must not end the whole server
                    logger.exception(f"could not claim job {call_id}: {exc}")
                    continue
                if not data:
                    continue
                active["id"] = call_id
                try:
                    await handle_job(crm, phone, call_id, data)
                except Exception as exc:
                    logger.exception(f"job {call_id} failed: {exc}")
                    await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason="server-error", error=str(exc)[:300])
            finally:
                active["id"] = None
                seen.discard(call_id)
                release_line()
    finally:
        hb.cancel()
        if registration:
            registration.cancel()
        if roster:
            roster.cancel()
        try:
            await asyncio.to_thread(crm.mark_offline)
        except Exception as exc:
            logger.warning(f"could not mark the agent offline: {exc}")


async def upload_recording(crm, res: CallResult, owner_id: str, call_id: str) -> tuple[str, str]:
    """(recording url, why there is none). One retry: the upload is the step most likely to fail."""
    rec_url, rec_error = "", res.recording_error
    if res.mp3:
        for attempt in (1, 2):
            try:
                rec_url = await asyncio.to_thread(crm.upload_recording, owner_id, call_id, res.mp3)
                rec_error = ""
                break
            except Exception as exc:
                rec_error = f"upload failed: {exc}"[:200]
                logger.warning(f"recording upload failed (attempt {attempt}): {exc}")
                await asyncio.sleep(2)
    elif not rec_error and res.answered:
        rec_error = "no recording was made"
    logger.info(f"Call {call_id}: recording {'saved' if rec_url else 'missing — ' + rec_error}")
    return rec_url, rec_error


async def english_transcript(transcript: list[dict], name: str) -> dict:
    """save_call's transcript fields: the conversation in English (what the CRM
    shows), plus the as-spoken Hindi when it was translated."""
    original = transcript_text(transcript, name)
    english = transcript_text(await translate_transcript(transcript), name)
    return {"transcript": english, "transcript_original": original if english != original else ""}



def _callback_ctx(crm, employee_id: str, name: str, phone_number: str, depth: int) -> dict:
    """What the schedule_callback tool in bot.py needs: a way to queue the employee's requested call-back."""
    async def enqueue(when_utc: datetime) -> str:
        return await asyncio.to_thread(crm.queue_callback, employee_id, name, phone_number, when_utc.isoformat(), depth + 1)
    return {"enqueue": enqueue, "depth": depth, "scheduled": False}


async def handle_job(crm, phone: SipPhone, call_id: str, data: dict):
    employee_id = data.get("employeeId") or ""
    name = (data.get("employeeName") or "").strip() or "there"
    number = to_viva_number(data.get("phoneNumber") or "")
    logger.info(f"Job {call_id}: calling {name} ({data.get('phoneNumber')}) → {number}, source={data.get('source')!r}")
    # TEMPORARY: mirrors what this process actually saw for `source` onto the
    # voiceCalls doc itself, so it can be checked via the API/Firestore
    # instead of needing someone at this machine's terminal every time.
    await asyncio.to_thread(crm.set_status, call_id, "dialing", debugSourceSeen=data.get("source"))

    if not employee_id or not number:
        await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason="invalid-number")
        return

    # "Turn your location on" reminder calls are switched off for good
    # (2026-10-02, owner's request) — the CRM no longer queues them, and any
    # still sitting in the queue are dropped here without dialing.
    if data.get("source") == "location-reminder":
        logger.info(f"Job {call_id}: location-reminder calls are disabled — not dialing")
        await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason="location-reminder-disabled")
        return

    # A call queued while this server was down (e.g. the 6 PM batch during a
    # WSL restart) is only worth placing if it's still recent — never ring
    # someone at midnight for a check-in queued in the evening.
    # Age counts from when the call was due (notBefore), not when it was queued.
    created = not_before_of(data) or data.get("createdAt")
    if created is not None and (datetime.now(timezone.utc) - created).total_seconds() > MAX_QUEUE_AGE_S:
        logger.info(f"Job {call_id}: queued at {created}, too old — skipping")
        await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason="expired")
        return

    def on_status(s: str):
        # One writer thread keeps live-status updates in order (ringing before in-progress).
        asyncio.get_running_loop().run_in_executor(STATUS_WRITER, lambda: crm.set_status(call_id, s))

    try:
        sites = await asyncio.to_thread(crm.site_vocabulary)
    except Exception as exc:
        logger.warning(f"couldn't load site names: {exc}")
        sites = []
    CALLBACK_CTX.set(_callback_ctx(crm, employee_id, name, data.get("phoneNumber") or number, int(data.get("callbackDepth") or 0)))
    res = await place_call(phone, number, name, on_status, sites, purpose=data.get("source", "manual"))
    rec_url, rec_error = await upload_recording(crm, res, employee_id, call_id)

    await asyncio.to_thread(
        crm.save_call,
        call_id=call_id,
        employee_id=employee_id,
        started_at=res.started_at,
        ended_at=res.ended_at or datetime.now(timezone.utc),
        ended_reason=res.ended_reason,
        answered=res.answered,
        **await english_transcript(res.transcript, name),
        recording_url=rec_url,
        recording_error=rec_error,
        report=res.report,
        source=data.get("source", "manual"),
    )
    await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason=res.ended_reason, answered=res.answered,
                            **({"sipDetail": res.sip_detail} if res.sip_detail else {}))
    logger.info(f"Job {call_id} done: {res.ended_reason}, {len(res.transcript)} turns")


async def handle_incoming(crm, call: InboundCall):
    call.ring()
    try:
        match = await asyncio.wait_for(asyncio.to_thread(crm.find_employee_by_phone, call.caller), 1.5)
    except Exception as exc:
        logger.warning(f"employee lookup failed ({exc!r}) — matching against the cached roster")
        match = crm.find_employee_in_cache(call.caller)
    employee_id, name = match if match else ("", "")
    name = name.strip() or ("there" if match else "Caller")
    reception = not match
    logger.info(f"Incoming call from {call.caller}: {'employee ' + name if match else 'not an employee — reception'}")
    sites: list[str] = []
    if not reception:
        # Cached for 6 h; never hold the ringing caller on a slow refresh.
        try:
            sites = await asyncio.wait_for(asyncio.to_thread(crm.site_vocabulary), 0.5)
        except Exception as exc:
            logger.warning(f"couldn't load site names in time: {exc!r}")

    if match and employee_id:
        CALLBACK_CTX.set(_callback_ctx(crm, employee_id, name, call.caller, 0))
    res = await answer_call(call, name, reception, sites)
    if not res.answered:
        logger.info(f"Incoming call from {call.caller} ended before we answered")
        return

    call_id = f"in-{datetime.now().strftime('%Y%m%d-%H%M%S')}-{call.caller[-4:]}"
    rec_url, rec_error = await upload_recording(crm, res, employee_id or "unmatched", call_id)
    common = dict(
        call_id=call_id,
        started_at=res.started_at,
        ended_at=res.ended_at or datetime.now(timezone.utc),
        ended_reason=res.ended_reason,
        **await english_transcript(res.transcript, name),
        recording_url=rec_url,
        recording_error=rec_error,
        report=res.report,
    )
    if match:
        await asyncio.to_thread(crm.save_call, employee_id=employee_id, answered=True, source="inbound",
                                direction="inbound", **common)
    else:
        await asyncio.to_thread(crm.save_unmatched_call, caller_number=call.caller, **common)
    logger.info(f"Incoming call {call_id} saved: {res.ended_reason}, {len(res.transcript)} turns")


# ── entrypoint ─────────────────────────────────────────────────────────────

PING_DIR = DATA_DIR / "ping_queue"
PING_ALLOWED = {x.strip() for x in os.getenv("PING_ALLOWED", "919082648901").split(",") if x.strip()}   # Krish's mobile only


async def ping_watcher(phone: SipPhone):
    """Missed-call pings (Krish, 7 Oct 2026: 'you need to call me when it is done'). The twin cannot hold an outbound conversation, but it can make
    his phone ring: a script drops a small JSON file in /data/ping_queue, this task dials the number, lets it ring a few seconds, and cancels, which
    shows as a missed call from the twin line. Only numbers in PING_ALLOWED can be dialled. Quiet hours and rate limits are enforced by the sender
    (galaxy-hq/core/ping_krish.py), which also sends the Telegram message."""
    import json

    PING_DIR.mkdir(parents=True, exist_ok=True)
    while True:
        await asyncio.sleep(2)
        for p in sorted(PING_DIR.glob("*.json")):
            try:
                req = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                req = {}
            try:
                p.unlink()
            except OSError:
                pass
            number = to_viva_number(str(req.get("number", "")))
            if not number or number not in PING_ALLOWED:
                logger.warning(f"Ping refused: {req.get('number')!r} is not an allowed number")
                continue
            ring = max(3.0, min(15.0, float(req.get("ring_seconds", 6))))
            try:
                audio = CallAudio(loop=asyncio.get_running_loop(), rx_queue=asyncio.Queue())
                handle = await phone.dial(number, audio, lambda kind, info: logger.info(f"Ping call: {kind}"))
                logger.info(f"Ping: ringing {number} for {ring:.0f}s ({str(req.get('reason', ''))[:80]})")
                await asyncio.sleep(ring)
                phone.hangup(handle)
            except Exception as exc:
                logger.warning(f"Ping failed: {exc!r}")


async def amain():
    ap = argparse.ArgumentParser()
    ap.add_argument("--test-call", metavar="NUMBER")
    ap.add_argument("--name", default="Test")
    args = ap.parse_args()

    sip_cfg = SipConfig(
        user=os.environ["SIP_USER"],
        password=os.environ["SIP_PASSWORD"],
        domain=os.getenv("SIP_DOMAIN", "vivap1.vivphone.com"),
        local_port=int(os.getenv("SIP_LOCAL_PORT", "5062")),
    )
    # Load Pipecat's deferred imports (NLTK sentence splitter etc.) now, not
    # on the first call — otherwise the first call after every restart stalls.
    from pipecat.utils.prewarm import warm_deferred_imports

    t0 = time.monotonic()
    await asyncio.to_thread(warm_deferred_imports)
    logger.info(f"Pipeline imports warmed in {time.monotonic() - t0:.1f}s")
    if os.getenv("TTS_PROVIDER", "edge").lower() == "edge":
        from edge_tts_service import warm_phrase_cache

        n = await warm_phrase_cache(os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural"))
        logger.info(f"{n} acknowledgement phrases pre-rendered")

    try:   # finish any call that was cut by a crash or restart: its live record in /data/calls has no end marker
        import twin_call
        asyncio.create_task(asyncio.to_thread(twin_call.recover_calls))
    except Exception as exc:
        logger.warning(f"call recovery not started: {exc}")

    phone = SipPhone(sip_cfg)
    await phone.start()

    stop = asyncio.Event()
    def _on_signal(name: str):
        logger.warning(f"Received {name} from outside - shutting down")
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            asyncio.get_running_loop().add_signal_handler(sig, _on_signal, sig.name)
        except NotImplementedError:
            pass

    try:
        if args.test_call:
            number = to_viva_number(args.test_call)
            if not number:
                sys.exit(f"Can't turn {args.test_call!r} into a 91XXXXXXXXXX number")
            sites: list[str] = []
            sa = os.environ.get("FIREBASE_SERVICE_ACCOUNT_FILE", "/run/secrets/firebase.json")
            if os.path.exists(sa):
                from crm import Crm

                sites = await asyncio.to_thread(Crm(sa).site_vocabulary)
                logger.info(f"{len(sites)} site names loaded from the CRM")
            res = await place_call(phone, number, args.name, lambda s: logger.info(f"status → {s}"), sites)
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            if res.mp3:
                (DATA_DIR / f"test-{stamp}.mp3").write_bytes(res.mp3)
            if res.audio:  # separate tracks, for checking each side on its own
                (DATA_DIR / f"test-{stamp}-karishma.mp3").write_bytes(encode_mp3(b"".join(res.audio.rec_tx)))
                (DATA_DIR / f"test-{stamp}-callee.mp3").write_bytes(encode_mp3(b"".join(res.audio.rec_rx)))
            import json
            out = {
                "endedReason": res.ended_reason,
                "answered": res.answered,
                "transcript": transcript_text(res.transcript, args.name),
                "transcriptEnglish": transcript_text(await translate_transcript(res.transcript), args.name),
                "report": res.report,
                "recording": f"test-{stamp}.mp3" if res.mp3 else None,
            }
            (DATA_DIR / f"test-{stamp}.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            server = asyncio.create_task(serve(phone, sip_cfg.user))
            pinger = asyncio.create_task(ping_watcher(phone))
            await asyncio.wait({server, asyncio.create_task(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
            died = server.done() and not stop.is_set()   # the loop ended by itself: never leave a silent, dead agent behind
            logger.info(f"Main loop finished: stop_requested={stop.is_set()}, server_task_done={server.done()}")
            server.cancel()
            pinger.cancel()
            try:
                await server
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.error(f"voice agent loop crashed: {exc!r}")
                died = True
            if died:
                logger.error("voice agent stopped unexpectedly - exiting with an error so Docker restarts it")
                phone.stop()
                sys.exit(1)
    finally:
        phone.stop()


if __name__ == "__main__":
    try:
        asyncio.run(amain())
    except BaseException as exc:   # SystemExit included: say why the process ended, never exit silently
        logger.opt(exception=exc).error(f"Voice agent process ending: {exc!r}")
        raise
    finally:
        logger.info("Voice agent process exited")
