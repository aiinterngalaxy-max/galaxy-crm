"""Galaxy voice agent — Karishma's daily site-report calls, self-hosted.

Runs as one always-on container on the office server PC:
  CRM "Call Now" / daily cron → Firestore voiceCalls/{id} (status: queued)
  → this process dials via the Viva SIP account → Karishma talks (Hindi/English)
  → transcript + English report + recording saved on the employee in the CRM.

An employee can also call the Viva number themselves: this process is registered
on it, Karishma picks up, takes the same report, and the call is saved on them
the same way (source "inbound").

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

from bot import run_conversation  # noqa: E402
from report import build_report, encode_mp3, transcript_text  # noqa: E402
from sip_phone import CallAudio, SipConfig, SipMessage, SipPhone, caller_number, to_viva_number  # noqa: E402

VERSION = "1.0.0"
RING_TIMEOUT_S = int(os.getenv("RING_TIMEOUT_SECONDS", "45"))
HEARTBEAT_S = 120
MAX_QUEUE_AGE_S = 2 * 60 * 60
# answer calls made to the Viva number (set INBOUND_CALLS=0 to leave them to whatever answered before)
INBOUND_CALLS = os.getenv("INBOUND_CALLS", "1") != "0"
DATA_DIR = Path(os.getenv("DATA_DIR", "/data"))
HEALTH_FILE = Path("/tmp/voice-agent-alive")
STATUS_WRITER = ThreadPoolExecutor(max_workers=1)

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


CALL_FLAG = DATA_DIR / "call-active"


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
    is_announcement = purpose == "location-reminder"
    from prompts import opening_line, location_reminder_message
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

    await _after_pickup(phone, call, res, audio, convo, ended_evt, hangup_requested, employee_name, report=not is_announcement)
    return res


async def _after_pickup(phone: SipPhone, call, res: CallResult, audio: CallAudio, convo: asyncio.Task, ended_evt: asyncio.Event,
                        hangup_requested: asyncio.Event, employee_name: str, report: bool) -> None:
    """The conversation is already running: wait for it to finish, hang up, then report + recording."""
    try:
        res.transcript = await convo
    except Exception as exc:
        logger.exception(f"conversation crashed: {exc}")
        hangup_requested.set()
        res.ended_reason = "bot-error"

    if ended_evt.is_set():
        if res.ended_reason == "unknown":
            res.ended_reason = "customer-ended-call"
    else:
        await asyncio.sleep(0.3)  # let the last ~80 ms of goodbye audio leave the buffer
        phone.hangup(call)
        try:
            await asyncio.wait_for(ended_evt.wait(), 10)
        except asyncio.TimeoutError:
            logger.warning("no BYE confirmation within 10s")
        if res.ended_reason == "unknown":
            res.ended_reason = "completed"
    res.ended_at = datetime.now(timezone.utc)

    # No transcript to summarize for a one-way announcement — skip the LLM
    # call entirely rather than asking it to report on an empty exchange.
    if report:
        res.report = await build_report(res.transcript, employee_name)
    try:
        rec = audio.mixed_recording()
        if not rec:
            res.recording_error = "no audio was captured on the call"
        else:
            res.mp3 = await asyncio.to_thread(encode_mp3, rec)
    except Exception as exc:
        res.recording_error = f"encode failed: {exc}"
        logger.warning(f"recording encode failed: {exc}")


async def take_incoming_call(phone: SipPhone, invite: SipMessage, employee_name: str, known_sites: list[str] | None = None) -> CallResult:
    """Answer a call made to the Viva number and take the daily site report, exactly as on the calls we place."""
    flag = asyncio.create_task(_touch_call_flag())
    try:
        return await _take_incoming_call(phone, invite, employee_name, known_sites)
    finally:
        flag.cancel()
        await asyncio.gather(flag, return_exceptions=True)


async def _take_incoming_call(phone: SipPhone, invite: SipMessage, employee_name: str, known_sites: list[str] | None) -> CallResult:
    loop = asyncio.get_running_loop()
    audio = CallAudio(loop=loop, rx_queue=asyncio.Queue())
    answered_evt, ended_evt, hangup_requested = asyncio.Event(), asyncio.Event(), asyncio.Event()
    res = CallResult()
    res.audio = audio
    sip_end: dict = {}

    def on_event(kind: str, info: dict):
        def _apply():
            if kind == "answered":
                res.answered = True
                res.started_at = datetime.now(timezone.utc)
                answered_evt.set()
            elif kind == "ended":
                sip_end.update(info)
                ended_evt.set()
        loop.call_soon_threadsafe(_apply)

    from prompts import inbound_opening_line
    message = inbound_opening_line(employee_name)
    greeting_task = None
    if os.getenv("TTS_PROVIDER", "edge").lower() == "edge":
        from edge_tts_service import synthesize_pcm

        greeting_task = asyncio.create_task(synthesize_pcm(message, os.getenv("EDGE_TTS_VOICE", "hi-IN-SwaraNeural")))
    convo = asyncio.create_task(
        run_conversation(audio, employee_name, hangup_requested, ended_evt, answered_evt, greeting_task, known_sites, greeting=message)
    )
    # a few rings while the pipeline (VAD model, services) starts, so the greeting plays the moment we pick up
    call = await phone.answer(invite, audio, on_event, ring_secs=float(os.getenv("INBOUND_RING_SECONDS", "3")))
    await asyncio.sleep(0)  # let the "answered" event land
    if not res.answered:  # they hung up while it was ringing
        res.ended_reason = "customer-ended-call"
        ended_evt.set()
        try:
            await asyncio.wait_for(convo, 15)
        except Exception:
            convo.cancel()
        res.ended_at = datetime.now(timezone.utc)
        return res
    await _after_pickup(phone, call, res, audio, convo, ended_evt, hangup_requested, employee_name, report=True)
    return res


async def _upload_recording(crm, employee_id: str, call_id: str, res: CallResult) -> tuple[str, str]:
    """(recording URL, why there is none)."""
    rec_url, rec_error = "", res.recording_error
    if res.mp3:
        # one retry: a short location-reminder call ends in seconds and the upload is the only thing that can fail
        for attempt in (1, 2):
            try:
                rec_url = await asyncio.to_thread(crm.upload_recording, employee_id, call_id, res.mp3)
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


# ── serve mode ─────────────────────────────────────────────────────────────

async def serve(phone: SipPhone, sip_account: str):
    from crm import Crm

    crm = Crm(os.environ.get("FIREBASE_SERVICE_ACCOUNT_FILE", "/run/secrets/firebase.json"))
    loop = asyncio.get_running_loop()
    jobs: asyncio.Queue[str] = asyncio.Queue()
    seen: set[str] = set()
    active: dict[str, str | None] = {"id": None}

    def on_job(call_id: str, _data: dict):
        if call_id not in seen:
            seen.add(call_id)
            jobs.put_nowait(call_id)

    crm.listen_for_queued(loop, on_job)

    async def heartbeat_loop():
        while True:
            try:
                await asyncio.to_thread(crm.heartbeat, sip_account=sip_account, active_call_id=active["id"], version=VERSION)
                HEALTH_FILE.write_text(str(time.time()))
            except Exception as exc:
                logger.warning(f"heartbeat failed: {exc}")
            await asyncio.sleep(HEARTBEAT_S)

    hb = asyncio.create_task(heartbeat_loop())

    # One call at a time, in or out: the Viva account's channel count is small,
    # and a queue of daily calls finishing a few minutes apart is fine.
    line = asyncio.Lock()

    def on_incoming(invite: SipMessage):
        if line.locked():
            logger.info(f"Incoming call from {caller_number(invite) or 'unknown'} while on another call — busy")
            phone.respond(invite, 486)
            return
        asyncio.create_task(handle_incoming(crm, phone, invite, line, active))

    if INBOUND_CALLS:
        phone.on_incoming = on_incoming
        phone.start_registration()

    try:
        while True:
            call_id = await jobs.get()
            async with line:
                data = await asyncio.to_thread(crm.claim, call_id)
                if not data:
                    seen.discard(call_id)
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
    finally:
        hb.cancel()
        await asyncio.to_thread(crm.mark_offline)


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

    # A call queued while this server was down (e.g. the 9 PM batch during a
    # WSL restart) is only worth placing if it's still recent — never ring
    # someone at midnight for a check-in queued in the evening.
    created = data.get("createdAt")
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
    res = await place_call(phone, number, name, on_status, sites, purpose=data.get("source", "manual"))
    rec_url, rec_error = await _upload_recording(crm, employee_id, call_id, res)

    await asyncio.to_thread(
        crm.save_call,
        call_id=call_id,
        employee_id=employee_id,
        started_at=res.started_at,
        ended_at=res.ended_at or datetime.now(timezone.utc),
        ended_reason=res.ended_reason,
        answered=res.answered,
        transcript=transcript_text(res.transcript, name),
        recording_url=rec_url,
        recording_error=rec_error,
        report=res.report,
        source=data.get("source", "manual"),
    )
    await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason=res.ended_reason, answered=res.answered)
    logger.info(f"Job {call_id} done: {res.ended_reason}, {len(res.transcript)} turns")


async def handle_incoming(crm, phone: SipPhone, invite: SipMessage, line: asyncio.Lock, active: dict):
    """An employee called the Viva number: Karishma takes their daily site report; transcript, report and
    recording are saved on them like any other call. A number no employee has goes to unmatchedCalls."""
    async with line:
        caller = caller_number(invite)
        try:
            emp = await asyncio.to_thread(crm.find_employee_by_phone, caller)
        except Exception as exc:
            logger.warning(f"couldn't look up the caller: {exc}")
            emp = None
        employee_id, name = emp or ("", "")
        logger.info(f"Incoming call from {caller or 'unknown'} → {name or 'no employee has this number'}")
        call_id = await asyncio.to_thread(crm.start_inbound_call, employee_id, name, caller)
        active["id"] = call_id
        try:
            try:
                sites = await asyncio.to_thread(crm.site_vocabulary)
            except Exception as exc:
                logger.warning(f"couldn't load site names: {exc}")
                sites = []
            res = await take_incoming_call(phone, invite, name or "there", sites)
            rec_url, rec_error = await _upload_recording(crm, employee_id or "unknown", call_id, res)
            transcript = transcript_text(res.transcript, name or "Caller")
            ended_at = res.ended_at or datetime.now(timezone.utc)
            if employee_id:
                await asyncio.to_thread(
                    crm.save_call,
                    call_id=call_id, employee_id=employee_id, started_at=res.started_at, ended_at=ended_at,
                    ended_reason=res.ended_reason, answered=res.answered, transcript=transcript,
                    recording_url=rec_url, recording_error=rec_error, report=res.report,
                    source="inbound", direction="inbound",
                )
            else:
                await asyncio.to_thread(
                    crm.save_unmatched_call,
                    call_id=call_id, caller=caller, started_at=res.started_at, ended_at=ended_at,
                    ended_reason=res.ended_reason, transcript=transcript, recording_url=rec_url, report=res.report,
                )
            await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason=res.ended_reason, answered=res.answered)
            logger.info(f"Incoming call {call_id} done: {res.ended_reason}, {len(res.transcript)} turns")
        except Exception as exc:
            logger.exception(f"incoming call {call_id} failed: {exc}")
            await asyncio.to_thread(crm.set_status, call_id, "ended", endedReason="server-error", error=str(exc)[:300])
        finally:
            active["id"] = None


# ── entrypoint ─────────────────────────────────────────────────────────────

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

    phone = SipPhone(sip_cfg)
    await phone.start()

    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            asyncio.get_running_loop().add_signal_handler(sig, stop.set)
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
                "report": res.report,
                "recording": f"test-{stamp}.mp3" if res.mp3 else None,
            }
            (DATA_DIR / f"test-{stamp}.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            server = asyncio.create_task(serve(phone, sip_cfg.user))
            await asyncio.wait({server, asyncio.create_task(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
            server.cancel()
            try:
                await server
            except (asyncio.CancelledError, Exception):
                pass
    finally:
        phone.stop()


if __name__ == "__main__":
    asyncio.run(amain())
