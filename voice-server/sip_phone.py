"""SIP phone: places outbound calls through the Viva SIP account and exposes
each call's audio as plain 8 kHz / 16-bit mono PCM.

Why PJSIP (pjsua2) and not Twilio: Viva gives us a SIP account (the same
credentials the Viva desktop softphone uses), so the server can dial through
Viva directly — no Twilio, no public HTTPS endpoint, no port forwarding. Viva
runs PortaSIP, which latches RTP to wherever our packets come from, so this
works from behind home/office NAT and from inside Docker.

Threading: pjsua2 is not thread-safe, so every pjsua2 API call runs on one
dedicated "pj" thread (a command queue drained between libHandleEvents
calls). Audio callbacks arrive on PJSIP's media-clock thread; they only touch
a lock-protected byte buffer (outgoing) and hand incoming frames to asyncio
via call_soon_threadsafe.
"""

from __future__ import annotations

import asyncio
import queue
import threading
import time
from dataclasses import dataclass, field
from typing import Callable

import pjsua2 as pj
from loguru import logger

SAMPLE_RATE = 8000
FRAME_BYTES = 320  # 20 ms of 16-bit mono at 8 kHz
SILENCE = bytes(FRAME_BYTES)


@dataclass
class SipConfig:
    user: str
    password: str
    domain: str
    local_port: int = 5062
    stun_server: str = "stun.l.google.com:19302"
    log_level: int = 2


@dataclass
class CallAudio:
    """Audio plumbing for one call, shared between the pj media thread and asyncio."""

    loop: asyncio.AbstractEventLoop
    rx_queue: asyncio.Queue  # bytes frames from the far end
    tx_buffer: bytearray = field(default_factory=bytearray)
    tx_lock: threading.Lock = field(default_factory=threading.Lock)
    # Recording: one entry per 20 ms tick in each direction.
    rec_rx: list[bytes] = field(default_factory=list)
    rec_tx: list[bytes] = field(default_factory=list)
    # False while ringing: early media (ringback) is recorded but not handed
    # to the pipeline, so the AI never "hears" the ringtone.
    live: bool = False

    def push_tx(self, pcm: bytes) -> None:
        with self.tx_lock:
            self.tx_buffer.extend(pcm)

    def clear_tx(self) -> None:
        with self.tx_lock:
            self.tx_buffer.clear()

    def tx_buffered_ms(self) -> float:
        with self.tx_lock:
            return len(self.tx_buffer) / (SAMPLE_RATE * 2) * 1000

    def mixed_recording(self) -> bytes:
        """Both sides mixed into one mono track (for the CRM's Play recording)."""
        import array

        n = min(len(self.rec_rx), len(self.rec_tx))
        out = array.array("h")
        for i in range(n):
            a = array.array("h", self.rec_rx[i])
            b = array.array("h", self.rec_tx[i])
            out.extend(max(-32768, min(32767, x + y)) for x, y in zip(a, b))
        return out.tobytes()


class _BridgePort(pj.AudioMediaPort):
    def __init__(self, audio: CallAudio):
        super().__init__()
        self.audio = audio

    def onFrameRequested(self, frame):  # pj media thread → far end
        a = self.audio
        with a.tx_lock:
            if len(a.tx_buffer) >= FRAME_BYTES:
                chunk = bytes(a.tx_buffer[:FRAME_BYTES])
                del a.tx_buffer[:FRAME_BYTES]
            elif a.tx_buffer:
                chunk = bytes(a.tx_buffer) + bytes(FRAME_BYTES - len(a.tx_buffer))
                a.tx_buffer.clear()
            else:
                chunk = SILENCE
        a.rec_tx.append(chunk)
        frame.type = pj.PJMEDIA_FRAME_TYPE_AUDIO
        frame.buf = pj.ByteVector(chunk)

    def onFrameReceived(self, frame):  # far end → pj media thread
        data = bytes(frame.buf)
        if len(data) != FRAME_BYTES:
            data = (data + SILENCE)[:FRAME_BYTES]
        a = self.audio
        a.rec_rx.append(data)
        if a.live:
            a.loop.call_soon_threadsafe(a.rx_queue.put_nowait, data)


# Map the final SIP status of an unanswered call to the endedReason strings
# the CRM (and the old Vapi webhook) already understands.
def _ended_reason(code: int, answered: bool) -> str:
    if answered:
        return "completed"
    if code in (486, 600):
        return "customer-busy"
    if code in (480, 408, 487):
        return "customer-did-not-answer"
    if code in (404, 484, 604):
        return "invalid-number"
    if code == 603:
        return "customer-declined"
    if code in (401, 403, 407):
        return "sip-auth-failed"
    return f"sip-error-{code}"


class SipCall(pj.Call):
    """One outbound call. State changes are forwarded to asyncio callbacks."""

    def __init__(self, phone: "SipPhone", acc: pj.Account, audio: CallAudio, on_event: Callable[[str, dict], None]):
        super().__init__(acc)
        self.phone = phone
        self.audio = audio
        self.on_event = on_event
        self.port: _BridgePort | None = None
        self.answered = False
        self.connected_at: float | None = None

    def onCallState(self, prm):
        ci = self.getInfo()
        logger.info(f"SIP call state: {ci.stateText} {ci.lastStatusCode} {ci.lastReason}")
        if ci.state == pj.PJSIP_INV_STATE_EARLY:
            self.on_event("ringing", {})
        elif ci.state == pj.PJSIP_INV_STATE_CONFIRMED:
            self.answered = True
            self.audio.live = True
            self.connected_at = time.time()
            self.on_event("answered", {})
        elif ci.state == pj.PJSIP_INV_STATE_DISCONNECTED:
            self.on_event(
                "ended",
                {"reason": _ended_reason(ci.lastStatusCode, self.answered), "sip_code": ci.lastStatusCode},
            )
            self.phone._forget(self)

    def onCallMediaState(self, prm):
        ci = self.getInfo()
        for i, mi in enumerate(ci.media):
            if mi.type == pj.PJMEDIA_TYPE_AUDIO and mi.status == pj.PJSUA_CALL_MEDIA_ACTIVE and self.port is None:
                am = self.getAudioMedia(i)
                fmt = pj.MediaFormatAudio()
                fmt.type = pj.PJMEDIA_TYPE_AUDIO
                fmt.clockRate = SAMPLE_RATE
                fmt.channelCount = 1
                fmt.bitsPerSample = 16
                fmt.frameTimeUsec = 20000
                self.port = _BridgePort(self.audio)
                self.port.createPort(f"bridge-{id(self)}", fmt)
                am.startTransmit(self.port)
                self.port.startTransmit(am)
                logger.info("SIP media bridged")


class SipPhone:
    """Owns the pjsua2 endpoint and its thread."""

    def __init__(self, cfg: SipConfig):
        self.cfg = cfg
        self._cmds: "queue.Queue[Callable[[], None]]" = queue.Queue()
        self._thread = threading.Thread(target=self._run, name="pj", daemon=True)
        self._ready = threading.Event()
        self._stop = threading.Event()
        self._calls: set[SipCall] = set()
        self._start_error: Exception | None = None

    # ── lifecycle ──────────────────────────────────────────────────────────
    def start(self) -> None:
        self._thread.start()
        self._ready.wait(15)
        if self._start_error:
            raise self._start_error
        if not self._ready.is_set():
            raise RuntimeError("SIP endpoint did not start")

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(5)

    def _run(self) -> None:
        try:
            self.ep = pj.Endpoint()
            self.ep.libCreate()
            ep_cfg = pj.EpConfig()
            ep_cfg.logConfig.level = self.cfg.log_level
            ep_cfg.logConfig.consoleLevel = self.cfg.log_level
            ep_cfg.uaConfig.threadCnt = 0
            ep_cfg.uaConfig.mainThreadOnly = True
            if self.cfg.stun_server:
                ep_cfg.uaConfig.stunServer.append(self.cfg.stun_server)
            ep_cfg.medConfig.noVad = True
            ep_cfg.medConfig.ecTailLen = 0  # far end is a phone line, no local speaker
            self.ep.libInit(ep_cfg)
            tc = pj.TransportConfig()
            tc.port = self.cfg.local_port
            self.ep.transportCreate(pj.PJSIP_TRANSPORT_UDP, tc)
            self.ep.libStart()
            self.ep.audDevManager().setNullDev()
            # Indian PSTN termination speaks G.711; keep everything else off so
            # the SDP answer never picks a codec we'd have to transcode.
            for c in self.ep.codecEnum2():
                prio = 255 if c.codecId.startswith("PCMA") else 254 if c.codecId.startswith("PCMU") else 0
                self.ep.codecSetPriority(c.codecId, prio)

            acfg = pj.AccountConfig()
            acfg.idUri = f"sip:{self.cfg.user}@{self.cfg.domain}"
            # No REGISTER: outbound-only. Registering would add a second
            # contact on the Viva account and could steal inbound calls from
            # whatever currently answers the DID (Vapi / the softphone).
            acfg.regConfig.registrarUri = ""
            acfg.sipConfig.proxies.append(f"sip:{self.cfg.domain};lr")
            acfg.sipConfig.authCreds.append(pj.AuthCredInfo("digest", "*", self.cfg.user, 0, self.cfg.password))
            acfg.natConfig.sdpNatRewriteUse = 1
            acfg.natConfig.contactRewriteUse = 1
            acfg.natConfig.viaRewriteUse = 1
            self.acc = pj.Account()
            self.acc.create(acfg)
        except Exception as exc:  # surfaced to start()
            self._start_error = exc
            self._ready.set()
            return

        self._ready.set()
        logger.info(f"SIP endpoint ready (account {self.cfg.user}@{self.cfg.domain})")
        while not self._stop.is_set():
            # Only what's queued right now — a command may re-queue itself
            # (deferred release), and must not spin this loop.
            for _ in range(self._cmds.qsize()):
                try:
                    self._cmds.get_nowait()()
                except queue.Empty:
                    break
                except Exception as exc:
                    logger.exception(f"pj command failed: {exc}")
            self.ep.libHandleEvents(10)
        try:
            self.ep.hangupAllCalls()
            for _ in range(50):
                self.ep.libHandleEvents(10)
            # Free call objects while pjsua still exists — freeing them after
            # libDestroy trips a pjsua assertion (max_calls is 0 by then).
            self._calls.clear()
            import gc
            gc.collect()
            self.ep.libDestroy()
        except Exception:
            pass

    def _on_pj(self, fn: Callable[[], None]) -> None:
        self._cmds.put(fn)

    def _forget(self, call: SipCall) -> None:
        # pjsua2 objects must be destroyed on the pj thread. Drop our reference
        # here (we are on the pj thread) a few seconds after disconnect, once
        # PJSIP has finished with the call; callers only ever hold a CallHandle.
        release_at = time.time() + 5
        def _release():
            if time.time() < release_at:
                self._cmds.put(_release)
                return
            self._calls.discard(call)
        self._cmds.put(_release)

    # ── public API (asyncio side) ──────────────────────────────────────────
    def register_current_thread(self, name: str = "asyncio") -> None:
        """Let this (non-pj) thread touch pjlib safely if it ever has to."""
        if not self.ep.libIsThreadRegistered():
            self.ep.libRegisterThread(name)

    async def dial(self, number: str, audio: CallAudio, on_event: Callable[[str, dict], None]) -> "CallHandle":
        """Start an outbound call. `number` must be in Viva's format: 91XXXXXXXXXX."""
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()

        def _do():
            try:
                call = SipCall(self, self.acc, audio, on_event)
                self._calls.add(call)
                call.makeCall(f"sip:{number}@{self.cfg.domain}", pj.CallOpParam(True))
                loop.call_soon_threadsafe(fut.set_result, CallHandle(call))
            except Exception as exc:
                loop.call_soon_threadsafe(fut.set_exception, exc)

        self._on_pj(_do)
        return await fut

    def hangup(self, handle: "CallHandle") -> None:
        def _do():
            call = handle._call
            try:
                if call.isActive():
                    call.hangup(pj.CallOpParam(True))
            except Exception as exc:
                logger.warning(f"hangup failed (call probably already ended): {exc}")

        self._on_pj(_do)


class CallHandle:
    """What the asyncio side holds instead of the pjsua2 object itself."""

    def __init__(self, call: SipCall):
        self._call = call


def to_viva_number(raw: str) -> str | None:
    """Normalise whatever the CRM stored ("+91 98765 43210", "098765...", "9876543210")
    into Viva's required dial format: country code + number, no "+" or "00"."""
    digits = "".join(ch for ch in raw if ch.isdigit())
    if digits.startswith("00"):
        digits = digits[2:]
    if len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) == 10:
        digits = "91" + digits
    if len(digits) == 12 and digits.startswith("91"):
        return digits
    return None
