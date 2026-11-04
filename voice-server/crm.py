"""Everything the voice server reads from / writes to the CRM's Firebase.

The CRM never talks to this server directly. It queues work by writing a
`voiceCalls/{id}` doc (via /api/vapi/call, server-side), and this server:
  - listens for docs with status == "queued" and dials them,
  - writes live status back to that doc (dialing → ringing → in-progress → ended),
  - on hang-up, writes the call into `employees/{id}/calls` in the exact shape
    the old Vapi webhook used (so the Employees page history just works),
  - uploads the recording to Cloudinary,
  - saves incoming calls (someone dialled the DID) the way the old Vapi
    webhook did: on the matching employee, else in `unmatchedCalls`,
  - heartbeats `settings/voiceAgent` so the CRM can show "Voice agent online".
No inbound port, tunnel or public URL is needed on this machine.
"""

from __future__ import annotations

import asyncio
import os
from datetime import datetime, timezone
from typing import Callable

import firebase_admin
import httpx
from firebase_admin import credentials, firestore
from google.cloud.firestore_v1.base_query import FieldFilter
from loguru import logger


class Crm:
    def __init__(self, service_account_path: str):
        self.app = firebase_admin.initialize_app(credentials.Certificate(service_account_path))
        self.db = firestore.client(self.app)
        self._watch = None

    # ── queue ────────────────────────────────────────────────────────────
    def listen_for_queued(self, loop: asyncio.AbstractEventLoop, on_job: Callable[[str, dict], None]) -> None:
        q = self.db.collection("voiceCalls").where(filter=FieldFilter("status", "==", "queued"))

        def _on_snapshot(_docs, changes, _read_time):
            for ch in changes:
                if ch.type.name in ("ADDED", "MODIFIED"):
                    data = ch.document.to_dict() or {}
                    if data.get("status") == "queued":
                        loop.call_soon_threadsafe(on_job, ch.document.id, data)

        self._watch = q.on_snapshot(_on_snapshot)
        logger.info("Listening for queued calls in Firestore voiceCalls/")

    def claim(self, call_id: str) -> dict | None:
        """Atomically move queued → dialing so a job is never dialed twice."""
        ref = self.db.collection("voiceCalls").document(call_id)

        @firestore.transactional
        def _tx(tx):
            snap = ref.get(transaction=tx)
            if not snap.exists or (snap.to_dict() or {}).get("status") != "queued":
                return None
            tx.update(ref, {"status": "dialing", "claimedAt": firestore.SERVER_TIMESTAMP})
            return snap.to_dict()

        return _tx(self.db.transaction())

    def queue_callback(self, employee_id: str, name: str, phone: str, not_before_iso: str, depth: int) -> str:
        """Queue a call-back the employee asked for ("call me in 30 minutes"). Same shape the CRM writes for daily
        calls, held by notBefore until due; survives a restart because queued docs are re-read on start."""
        _, ref = self.db.collection("voiceCalls").add({
            "employeeId": employee_id,
            "employeeName": name,
            "phoneNumber": phone,
            "source": "daily",
            "notBefore": not_before_iso,
            "status": "queued",
            "callback": True,
            "callbackDepth": depth,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return ref.id

    def set_status(self, call_id: str, status: str, **extra) -> None:
        self.db.collection("voiceCalls").document(call_id).set(
            {"status": status, "updatedAt": firestore.SERVER_TIMESTAMP, **extra}, merge=True
        )

    def employee_reported_since(self, employee_id: str, since_iso: str) -> bool:
        """True if the employee has already called back with a site report after `since_iso`. Checked when a
        call-back retry comes due, so it is skipped the moment the report is in. Same rule as handleCallbackCron:
        an inbound call with client reports, or a real transcript."""
        since = datetime.fromisoformat(since_iso.replace("Z", "+00:00"))
        calls = (self.db.collection("employees").document(employee_id).collection("calls")
                 .where(filter=FieldFilter("createdAt", ">", since)).stream())
        for c in calls:
            d = c.to_dict() or {}
            if d.get("direction") != "inbound":
                continue
            reports = (d.get("analysis") or {}).get("clientReports")
            if isinstance(reports, list) and reports:
                return True
            transcript = d.get("transcript")
            if isinstance(transcript, str) and len(transcript.strip()) > 60:
                return True
        return False

    # ── results ──────────────────────────────────────────────────────────
    def upload_recording(self, employee_id: str, call_id: str, mp3: bytes) -> str:
        """Upload to Cloudinary, the CRM's file store (Firebase Storage isn't
        enabled on this project — it needs the paid Blaze plan). Uses the same
        public unsigned preset the web app's uploads use."""
        if not mp3:
            return ""
        cloud = os.getenv("CLOUDINARY_CLOUD_NAME", "tjez7kaf")
        preset = os.getenv("CLOUDINARY_UPLOAD_PRESET", "filup0gz")
        r = httpx.post(
            f"https://api.cloudinary.com/v1_1/{cloud}/auto/upload",
            data={"upload_preset": preset, "public_id": f"call-{employee_id}-{call_id}", "tags": "call-recording"},
            files={"file": (f"{call_id}.mp3", mp3, "audio/mpeg")},
            timeout=60,
        )
        r.raise_for_status()
        return r.json()["secure_url"]

    def save_call(self, *, call_id: str, employee_id: str, started_at: datetime | None, ended_at: datetime,
                  ended_reason: str, answered: bool, transcript: str, recording_url: str, report: dict | None,
                  source: str, direction: str = "outbound", recording_error: str = "",
                  transcript_original: str = "") -> None:
        record = {
            "startedAt": started_at.isoformat() if started_at else None,
            "endedAt": ended_at.isoformat(),
            "endedReason": ended_reason,
            "transcript": transcript,  # always English (main.english_transcript)
            # the call as spoken (Hindi), when the transcript above was translated
            "transcriptOriginal": transcript_original or None,
            "recordingUrl": recording_url,
            # why there is no recording, when there is none (shown on the Employees page)
            "recordingError": recording_error or None,
            "summary": (report or {}).get("summary", ""),
            "analysis": report,
            "provider": "galaxy-voice",
            "voiceCallId": call_id,
            "source": source,
            "direction": direction,
            "createdAt": firestore.SERVER_TIMESTAMP,
        }
        emp = self.db.collection("employees").document(employee_id)
        emp.collection("calls").document(call_id).set(record)

        today = datetime.now(timezone.utc).date().isoformat()  # matches api/vapi todayKey()
        emp.set(
            {
                "lastCallStatus": "answered" if answered else "missed",
                "lastCallAt": firestore.SERVER_TIMESTAMP,
                **({"dailyCallDate": today, "dailyCallAnswered": True} if answered else {}),
            },
            merge=True,
        )

    def save_unmatched_call(self, *, call_id: str, caller_number: str, started_at: datetime | None,
                            ended_at: datetime, ended_reason: str, transcript: str, recording_url: str,
                            report: dict | None, recording_error: str = "", transcript_original: str = "") -> None:
        """An incoming call from a number that isn't an employee — shown in the
        Employees page's "Unrecognized inbound calls" panel (same shape the Vapi
        webhook writes)."""
        self.db.collection("unmatchedCalls").document(call_id).set(
            {
                "callerNumber": caller_number or None,
                "startedAt": started_at.isoformat() if started_at else None,
                "endedAt": ended_at.isoformat(),
                "endedReason": ended_reason,
                "transcript": transcript,
                "transcriptOriginal": transcript_original or None,
                "recordingUrl": recording_url,
                "recordingError": recording_error or None,
                "summary": (report or {}).get("summary", ""),
                "analysis": report,
                "direction": "inbound",
                "provider": "galaxy-voice",
                "createdAt": firestore.SERVER_TIMESTAMP,
            }
        )

    # ── caller lookup ────────────────────────────────────────────────────
    _employees_cache: tuple[float, list[tuple[str, str, str]]] = (0.0, [])

    def find_employee_by_phone(self, number: str) -> tuple[str, str] | None:
        """(employee id, name) whose contact matches `number` on the last 10
        digits — the same rule as api/vapi's findEmployeeIdByPhone. The roster
        is small; cached 10 min so repeat callers cost no reads."""
        import time

        fetched_at, rows = self._employees_cache
        if not rows or time.time() - fetched_at > 600:
            try:
                fresh = []
                for d in self.db.collection("employees").select(["name", "contact"]).stream():
                    x = d.to_dict() or {}
                    fresh.append((d.id, str(x.get("name") or ""), "".join(ch for ch in str(x.get("contact") or "") if ch.isdigit())[-10:]))
                self._employees_cache = (time.time(), fresh)
            except Exception:
                # The office line drops Google often; a stale roster beats treating an
                # employee as a stranger (2 Oct: Tengen got the receptionist this way).
                if not rows:
                    raise
                logger.warning("employee roster refresh failed — using the cached roster")
        return self.find_employee_in_cache(number)

    def find_employee_in_cache(self, number: str) -> tuple[str, str] | None:
        """Same match against the last roster fetched — no network, never blocks."""
        target = "".join(ch for ch in number if ch.isdigit())[-10:]
        if len(target) < 10:
            return None
        for emp_id, name, contact in self._employees_cache[1]:
            if contact == target:
                return emp_id, name
        return None

    # ── site vocabulary ──────────────────────────────────────────────────
    _sites_cache: tuple[float, list[str]] = (0.0, [])

    def site_vocabulary(self) -> list[str]:
        """Project titles / customers / landmarks, so Whisper and Karishma spell
        site names right ("Himmat Raka", not "Timmat raka"). ~55 reads, cached 6 h."""
        import time

        fetched_at, names = self._sites_cache
        if names and time.time() - fetched_at < 6 * 3600:
            return names
        seen: dict[str, None] = {}
        for d in self.db.collection("projects").select(["title", "customerName", "landmark", "status"]).stream():
            x = d.to_dict() or {}
            if x.get("status") in ("completed", "cancelled"):
                continue
            for k in ("title", "customerName", "landmark"):
                v = str(x.get(k) or "").strip()
                if 2 < len(v) < 60:
                    seen.setdefault(v, None)
        names = list(seen)
        self._sites_cache = (time.time(), names)
        return names

    # ── heartbeat ────────────────────────────────────────────────────────
    def heartbeat(self, *, sip_account: str, active_call_id: str | None, version: str,
                  inbound_registered: bool | None = None) -> None:
        self.db.collection("settings").document("voiceAgent").set(
            {
                "serverHeartbeatAt": firestore.SERVER_TIMESTAMP,
                "serverVersion": version,
                "sipAccount": sip_account,
                "activeCallId": active_call_id,
                # True while Viva has our registration (incoming calls can reach us).
                "inboundRegistered": inbound_registered,
            },
            merge=True,
        )

    def note_inbound(self, caller: str) -> None:
        """Record that Viva delivered an incoming call, before anything can go wrong with it — if the CRM never shows
        one, the call is being stopped at Viva, not by this agent."""
        try:
            self.db.collection("settings").document("voiceAgent").set(
                {"lastInboundAt": firestore.SERVER_TIMESTAMP, "lastInboundFrom": caller or "unknown"}, merge=True
            )
        except Exception:
            pass

    def mark_offline(self) -> None:
        try:
            self.db.collection("settings").document("voiceAgent").set(
                {"serverHeartbeatAt": None, "activeCallId": None}, merge=True
            )
        except Exception:
            pass
