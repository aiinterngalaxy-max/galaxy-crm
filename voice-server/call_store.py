"""In-memory call status + the report-back-to-CRM step.

Single dict, single process — matches DEPLOYMENT.md's stated limitation
("fine for one VPS instance; if you ever run more than one replica behind a
load balancer, that store needs to move to Redis").
"""

import asyncio
import os
from datetime import datetime, timezone
from typing import Optional, TypedDict

import httpx
from loguru import logger


class CallRecord(TypedDict, total=False):
    call_sid: str
    employee_id: str
    employee_name: str
    phone_number: str
    status: str  # ringing | in-progress | ended
    ended_reason: Optional[str]
    started_at: str
    ended_at: Optional[str]
    transcript: str
    summary: str
    recording_url: str


_calls: dict[str, CallRecord] = {}


def create(call_sid: str, employee_id: str, employee_name: str, phone_number: str) -> None:
    _calls[call_sid] = {
        "call_sid": call_sid,
        "employee_id": employee_id,
        "employee_name": employee_name,
        "phone_number": phone_number,
        "status": "ringing",
        "ended_reason": None,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "ended_at": None,
        "transcript": "",
        "summary": "",
        "recording_url": "",
    }


def get(call_sid: str) -> Optional[CallRecord]:
    return _calls.get(call_sid)


def mark_in_progress(call_sid: str) -> None:
    if call_sid in _calls:
        _calls[call_sid]["status"] = "in-progress"


def mark_ended(call_sid: str, ended_reason: str, transcript: str, summary: str = "") -> None:
    record = _calls.get(call_sid)
    if not record:
        logger.warning(f"mark_ended: unknown call_sid {call_sid}")
        return
    record["status"] = "ended"
    record["ended_reason"] = ended_reason
    record["transcript"] = transcript
    record["summary"] = summary
    record["ended_at"] = datetime.now(timezone.utc).isoformat()


async def report_to_crm(call_sid: str) -> None:
    """POST the finished call's record to the CRM's /api/voice/webhook.

    Mirrors the record shape api/voice/[action].ts's webhook branch expects,
    which in turn mirrors api/vapi/[action].ts, so the call-history panel and
    lastCallStatus badge work unchanged regardless of which backend placed
    the call.
    """
    record = _calls.get(call_sid)
    if not record:
        logger.warning(f"report_to_crm: unknown call_sid {call_sid}")
        return

    webhook_url = os.getenv("CRM_WEBHOOK_URL")
    webhook_secret = os.getenv("CRM_WEBHOOK_SECRET")
    if not webhook_url:
        logger.warning("CRM_WEBHOOK_URL not set — skipping report, call result stays local only")
        return

    payload = {
        "employeeId": record["employee_id"],
        "startedAt": record["started_at"],
        "endedAt": record["ended_at"],
        "endedReason": record["ended_reason"] or "unknown",
        "transcript": record["transcript"],
        "recordingUrl": record["recording_url"],
        "summary": record["summary"],
    }
    headers = {"Content-Type": "application/json"}
    if webhook_secret:
        headers["x-webhook-secret"] = webhook_secret

    for attempt in range(3):
        try:
            async with httpx.AsyncClient(timeout=10) as client:
                resp = await client.post(webhook_url, json=payload, headers=headers)
                resp.raise_for_status()
                logger.info(f"Reported call {call_sid} to CRM ({resp.status_code})")
                return
        except Exception as exc:
            logger.error(f"CRM webhook attempt {attempt + 1}/3 failed for {call_sid}: {exc}")
            if attempt < 2:
                await asyncio.sleep(2 * (attempt + 1))

    logger.error(f"Giving up reporting call {call_sid} to CRM after 3 attempts")
