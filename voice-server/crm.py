"""Everything the voice server reads from / writes to the CRM's Firebase.

The CRM never talks to this server directly. It queues work by writing a
`voiceCalls/{id}` doc (via /api/vapi/call, server-side), and this server:
  - listens for docs with status == "queued" and dials them,
  - writes live status back to that doc (dialing → ringing → in-progress → ended),
  - on hang-up, writes the call into `employees/{id}/calls` in the exact shape
    the old Vapi webhook used (so the Employees page history just works),
  - uploads the recording to Cloudinary,
  - for a call an employee makes TO the Viva number: finds them by their
    number, keeps a voiceCalls doc for live status (source "inbound") and saves
    the call on them the same way (unknown numbers go to unmatchedCalls),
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

    def set_status(self, call_id: str, status: str, **extra) -> None:
        self.db.collection("voiceCalls").document(call_id).set(
            {"status": status, "updatedAt": firestore.SERVER_TIMESTAMP, **extra}, merge=True
        )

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

    # ── incoming calls ───────────────────────────────────────────────────
    _emp_cache: tuple[float, list[tuple[str, str, str]]] = (0.0, [])

    def find_employee_by_phone(self, number: str) -> tuple[str, str] | None:
        """(id, name) of the employee whose contact number is `number` (last 10 digits compared), else None.
        One read per employee, cached 10 min."""
        import time

        want = "".join(ch for ch in number if ch.isdigit())[-10:]
        if len(want) < 10:
            return None
        fetched_at, emps = self._emp_cache
        if not emps or time.time() - fetched_at > 600:
            emps = []
            for d in self.db.collection("employees").select(["name", "contact"]).stream():
                x = d.to_dict() or {}
                emps.append((d.id, str(x.get("name") or "").strip(), "".join(ch for ch in str(x.get("contact") or "") if ch.isdigit())[-10:]))
            self._emp_cache = (time.time(), emps)
        for emp_id, name, contact in emps:
            if contact == want:
                return emp_id, name
        return None

    def start_inbound_call(self, employee_id: str, employee_name: str, caller: str) -> str:
        """A voiceCalls doc for a call someone made to us, so the CRM shows it live like the ones we place."""
        ref = self.db.collection("voiceCalls").document()
        ref.set({
            "employeeId": employee_id or None,
            "employeeName": employee_name or None,
            "phoneNumber": caller,
            "source": "inbound",
            "direction": "inbound",
            "provider": "galaxy",
            "status": "in-progress",
            "createdAt": firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        })
        return ref.id

    def save_unmatched_call(self, *, call_id: str, caller: str, started_at: datetime | None, ended_at: datetime,
                            ended_reason: str, transcript: str, recording_url: str, report: dict | None) -> None:
        """An incoming call from a number no employee has: kept (Employees page > Unrecognized inbound calls)."""
        self.db.collection("unmatchedCalls").document(call_id).set({
            "startedAt": started_at.isoformat() if started_at else None,
            "endedAt": ended_at.isoformat(),
            "endedReason": ended_reason,
            "transcript": transcript,
            "recordingUrl": recording_url,
            "summary": (report or {}).get("summary", ""),
            "analysis": report,
            "direction": "inbound",
            "provider": "galaxy-voice",
            "voiceCallId": call_id,
            "callerNumber": caller,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

    def save_call(self, *, call_id: str, employee_id: str, started_at: datetime | None, ended_at: datetime,
                  ended_reason: str, answered: bool, transcript: str, recording_url: str, report: dict | None,
                  source: str, recording_error: str = "", direction: str = "outbound") -> None:
        record = {
            "startedAt": started_at.isoformat() if started_at else None,
            "endedAt": ended_at.isoformat(),
            "endedReason": ended_reason,
            "transcript": transcript,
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
    def heartbeat(self, *, sip_account: str, active_call_id: str | None, version: str) -> None:
        self.db.collection("settings").document("voiceAgent").set(
            {
                "serverHeartbeatAt": firestore.SERVER_TIMESTAMP,
                "serverVersion": version,
                "sipAccount": sip_account,
                "activeCallId": active_call_id,
            },
            merge=True,
        )

    def mark_offline(self) -> None:
        try:
            self.db.collection("settings").document("voiceAgent").set(
                {"serverHeartbeatAt": None, "activeCallId": None}, merge=True
            )
        except Exception:
            pass
