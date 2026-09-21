"""FastAPI server: receives call-trigger requests from the CRM, places the
outbound call via Twilio, serves the TwiML that connects the call to our
Media Stream websocket, and tracks call status for polling.

Endpoints match DEPLOYMENT.md:
  GET  /health            -> {"ok": true}
  POST /call               (x-call-secret header) -> {"callId", "status"}
  GET  /status/{call_id}   (x-call-secret header) -> {"status", "endedReason"}
  POST /twiml              Twilio webhook, returns TwiML
  POST /call-status        Twilio status callback
  WS   /ws                 Twilio Media Stream
"""

import os

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import HTMLResponse, JSONResponse
from loguru import logger
from twilio.rest import Client as TwilioClient
from twilio.twiml.voice_response import Connect, Stream, VoiceResponse

import call_store

load_dotenv(override=True)

app = FastAPI()

STATUS_MAP = {
    "queued": "ringing",
    "ringing": "ringing",
    "in-progress": "in-progress",
    "answered": "in-progress",
}
ENDED_STATUSES = {"completed", "busy", "failed", "no-answer", "canceled"}


def _public_base_url() -> str:
    base = os.getenv("PUBLIC_BASE_URL")
    if not base:
        raise RuntimeError("PUBLIC_BASE_URL not configured")
    return base.rstrip("/")


def _require_call_secret(req: Request) -> None:
    expected = os.getenv("CALL_TRIGGER_SECRET")
    if not expected or req.headers.get("x-call-secret") != expected:
        raise HTTPException(status_code=401, detail="invalid or missing x-call-secret")


@app.get("/health")
async def health():
    return {"ok": True}


@app.post("/call")
async def handle_call(request: Request):
    _require_call_secret(request)

    body = await request.json()
    employee_id = body.get("employeeId")
    employee_name = body.get("employeeName")
    phone_number = body.get("phoneNumber")
    if not employee_id or not employee_name or not phone_number:
        raise HTTPException(status_code=400, detail="employeeId, employeeName and phoneNumber are required")

    account_sid = os.getenv("TWILIO_ACCOUNT_SID")
    auth_token = os.getenv("TWILIO_AUTH_TOKEN")
    from_number = os.getenv("TWILIO_PHONE_NUMBER")
    if not account_sid or not auth_token or not from_number:
        raise HTTPException(status_code=501, detail="Twilio is not configured")

    base = _public_base_url()
    client = TwilioClient(account_sid, auth_token)
    try:
        call = client.calls.create(
            to=phone_number,
            from_=from_number,
            url=f"{base}/twiml",
            method="POST",
            status_callback=f"{base}/call-status",
            status_callback_method="POST",
            status_callback_event=["initiated", "ringing", "answered", "completed"],
        )
    except Exception as exc:
        logger.error(f"Twilio call creation failed: {exc}")
        raise HTTPException(status_code=502, detail=str(exc))

    call_store.create(call.sid, employee_id, employee_name, phone_number)
    logger.info(f"Placed call {call.sid} to {employee_name} ({phone_number})")
    return {"callId": call.sid, "status": "ringing"}


@app.get("/status/{call_id}")
async def handle_status(call_id: str, request: Request):
    _require_call_secret(request)
    record = call_store.get(call_id)
    if not record:
        raise HTTPException(status_code=404, detail="unknown call")
    return {"status": record["status"], "endedReason": record["ended_reason"]}


@app.post("/twiml")
async def get_twiml(request: Request) -> HTMLResponse:
    form = await request.form()
    call_sid = form.get("CallSid")
    record = call_store.get(call_sid) if call_sid else None
    if not record:
        logger.warning(f"/twiml called for unknown CallSid {call_sid}")
        response = VoiceResponse()
        response.say("Sorry, this call could not be connected. Goodbye.")
        response.hangup()
        return HTMLResponse(content=str(response), media_type="application/xml")

    base = _public_base_url()
    ws_base = base.replace("https://", "wss://").replace("http://", "ws://")

    response = VoiceResponse()
    connect = Connect()
    stream = Stream(url=f"{ws_base}/ws?callSid={call_sid}")
    connect.append(stream)
    response.append(connect)
    response.pause(length=20)
    return HTMLResponse(content=str(response), media_type="application/xml")


@app.post("/call-status")
async def call_status_callback(request: Request):
    form = await request.form()
    call_sid = form.get("CallSid")
    call_status = form.get("CallStatus")
    if not call_sid:
        return JSONResponse({"ignored": True})

    record = call_store.get(call_sid)
    if not record:
        return JSONResponse({"ignored": True, "reason": "unknown call_sid"})

    if call_status in STATUS_MAP:
        call_store.mark_in_progress(call_sid) if STATUS_MAP[call_status] == "in-progress" else None

    # A call that never reaches the websocket (no-answer, busy, failed, the
    # callee hangs up before Twilio connects the stream) never fires the
    # bot's on_client_disconnected handler, so this is the only place those
    # get reported to the CRM. Guard against double-reporting a call the bot
    # already finished and reported via the websocket path.
    if call_status in ENDED_STATUSES and record["status"] != "ended":
        call_store.mark_ended(call_sid, ended_reason=call_status, transcript="")
        await call_store.report_to_crm(call_sid)

    return JSONResponse({"ok": True})


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    from pipecat.runner.types import WebSocketRunnerArguments

    from bot import bot

    call_sid = websocket.query_params.get("callSid")
    record = call_store.get(call_sid) if call_sid else None
    if not record:
        logger.error(f"/ws connection for unknown callSid {call_sid}, closing")
        await websocket.close(code=1008)
        return

    await websocket.accept()
    logger.info(f"Media stream connected for call {call_sid}")

    async def on_transcript_ready(transcript: str) -> None:
        call_store.mark_ended(call_sid, ended_reason="completed", transcript=transcript)
        await call_store.report_to_crm(call_sid)

    try:
        runner_args = WebSocketRunnerArguments(websocket=websocket)
        await bot(runner_args, record["employee_id"], record["employee_name"], on_transcript_ready)
    except Exception as exc:
        logger.error(f"Error running bot for call {call_sid}: {exc}")
        # Make sure a bot crash still gets reported instead of leaving the
        # call stuck "in-progress" forever in the CRM's status poll.
        if call_store.get(call_sid) and call_store.get(call_sid)["status"] != "ended":
            call_store.mark_ended(call_sid, ended_reason="bot-error", transcript="")
            await call_store.report_to_crm(call_sid)


if __name__ == "__main__":
    port = int(os.getenv("PORT", "8765"))
    logger.info(f"Starting voice-server on port {port}")
    uvicorn.run(app, host="0.0.0.0", port=port)
