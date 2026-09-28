"""Post-call: turn the transcript into a structured daily site report (English)."""

from __future__ import annotations

import json
import os

import httpx

from groq_keys import groq_http_client
from loguru import logger

from prompts import RECEPTION_REPORT_PROMPT, REPORT_SYSTEM_PROMPT


def transcript_text(transcript: list[dict], employee_name: str) -> str:
    """Same "Speaker: line" layout the Vapi transcripts use, so the CRM renders both alike."""
    who = {"assistant": "Karishma", "user": employee_name}
    return "\n".join(f"{who.get(t['role'], t['role'])}: {t['text']}" for t in transcript)


async def build_report(transcript: list[dict], employee_name: str, reception: bool = False) -> dict | None:
    """The daily site report — or, for an incoming call from a non-employee
    (reception=True), the caller's message for the team."""
    if not any(t["role"] == "user" for t in transcript):
        return None  # employee never spoke — nothing to report
    who = "Caller" if reception else "Employee"
    body = {
        "model": os.getenv("GROQ_REPORT_MODEL", "openai/gpt-oss-120b"),
        "messages": [
            {"role": "system", "content": RECEPTION_REPORT_PROMPT if reception else REPORT_SYSTEM_PROMPT},
            {"role": "user", "content": f"{who}: {employee_name}\n\nTranscript:\n{transcript_text(transcript, employee_name)}"},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0.1,
        "max_completion_tokens": 1500,
    }
    if "gpt-oss" in body["model"]:
        body["reasoning_effort"] = "low"
    for attempt in range(3):
        try:
            r = await groq_http_client().post(
                "https://api.groq.com/openai/v1/chat/completions", json=body, timeout=45
            )
            r.raise_for_status()
            return json.loads(r.json()["choices"][0]["message"]["content"])
        except Exception as exc:
            logger.warning(f"report attempt {attempt + 1} failed: {exc}")
    return None


def encode_mp3(pcm: bytes, sample_rate: int = 8000) -> bytes:
    import lameenc

    enc = lameenc.Encoder()
    enc.set_bit_rate(32)
    enc.set_in_sample_rate(sample_rate)
    enc.set_channels(1)
    enc.set_quality(5)
    return bytes(enc.encode(pcm) + enc.flush())


async def audit_report(transcript: list[dict], employee_name: str) -> dict | None:
    """{"missing": [...], "employee_asked_to_stop": bool} per COVERAGE_CHECK_PROMPT.
    Retries once; None if both attempts fail (the caller then lets the call end,
    so a Groq outage can never trap someone on the line)."""
    from prompts import COVERAGE_CHECK_PROMPT

    body = {
        "model": os.getenv("GROQ_REPORT_MODEL", "openai/gpt-oss-120b"),
        "messages": [
            {"role": "system", "content": COVERAGE_CHECK_PROMPT},
            {"role": "user", "content": transcript_text(transcript, employee_name)},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0,
        "max_completion_tokens": 800,
    }
    if "gpt-oss" in body["model"]:
        body["reasoning_effort"] = "low"
    for attempt in range(2):
        try:
            r = await groq_http_client().post(
                "https://api.groq.com/openai/v1/chat/completions", json=body, timeout=8
            )
            r.raise_for_status()
            d = json.loads(r.json()["choices"][0]["message"]["content"])
            return {
                "missing": [str(m) for m in (d.get("missing") or []) if str(m).strip()],
                "employee_asked_to_stop": bool(d.get("employee_asked_to_stop")),
            }
        except Exception as exc:
            logger.warning(f"report audit attempt {attempt + 1} failed: {exc}")
    return None
