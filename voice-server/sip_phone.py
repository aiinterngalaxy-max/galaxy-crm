"""SIP phone: outbound calls through the Viva SIP account, 100% asyncio.

Why not PJSIP any more: pjsua2 runs call audio on its own C thread and calls
into Python 50 times a second per direction. Under load those callbacks queued
behind the event loop (employee audio arriving late — they had to repeat
themselves), and on a live call the media thread and the SIP thread
deadlocked, freezing the call mid-sentence without ever seeing the hang-up.
This module does the same job on the event loop itself: no threads, no locks.

Scope (all an outbound G.711 call needs):
  SIP  INVITE (+ digest auth, retransmits), CANCEL, ACK, BYE both ways,
       answers in-dialog re-INVITE / UPDATE / OPTIONS / INFO with 200.
  Inbound (2026-09-25, replaces Vapi for incoming calls; OFF unless SipConfig.register):
       REGISTER (+ digest, refresh, CRLF keep-alive for the NAT pinhole),
       answers an out-of-dialog INVITE (100/180/200, retransmit 200 until ACK),
       rejects with 486 when busy, handles the caller's CANCEL.
  RTP  PCMA/PCMU 8 kHz, 20 ms frames, paced sender, symmetric (we send from
       the port we receive on, so PortaSIP latches through NAT/Docker).

Audio comes out of / goes into a CallAudio as 16-bit mono PCM, same as before.
"""

from __future__ import annotations

import asyncio
import audioop  # stdlib on 3.12 (G.711 codecs)
import hashlib
import random
import re
import socket
import struct
import time
import uuid
from dataclasses import dataclass, field
from typing import Callable

from loguru import logger

SAMPLE_RATE = 8000
FRAME_BYTES = 320  # 20 ms of 16-bit mono at 8 kHz
SILENCE = bytes(FRAME_BYTES)
T1 = 0.5  # SIP retransmit base


@dataclass
class SipConfig:
    user: str
    password: str
    domain: str
    local_port: int = 5062
    port: int = 5060
    register: bool = False        # True = receive incoming calls on this account
    register_expires: int = 300


@dataclass
class CallAudio:
    """Audio plumbing for one call (all on the event loop)."""

    loop: asyncio.AbstractEventLoop
    rx_queue: asyncio.Queue  # bytes frames from the far end
    tx_buffer: bytearray = field(default_factory=bytearray)
    # Recording: one entry per 20 ms tick in each direction.
    rec_rx: list[bytes] = field(default_factory=list)
    rec_tx: list[bytes] = field(default_factory=list)
    # False while ringing: early media (ringback) is recorded but not handed
    # to the pipeline, so the AI never "hears" the ringtone.
    live: bool = False

    def push_tx(self, pcm: bytes) -> None:
        self.tx_buffer.extend(pcm)

    def clear_tx(self) -> None:
        self.tx_buffer.clear()

    def tx_buffered_ms(self) -> float:
        return len(self.tx_buffer) / (SAMPLE_RATE * 2) * 1000

    def next_tx_frame(self) -> bytes:
        if len(self.tx_buffer) >= FRAME_BYTES:
            chunk = bytes(self.tx_buffer[:FRAME_BYTES])
            del self.tx_buffer[:FRAME_BYTES]
        elif self.tx_buffer:
            chunk = bytes(self.tx_buffer) + bytes(FRAME_BYTES - len(self.tx_buffer))
            self.tx_buffer.clear()
        else:
            chunk = SILENCE
        self.rec_tx.append(chunk)
        return chunk

    def receive_frame(self, pcm: bytes) -> None:
        if len(pcm) != FRAME_BYTES:
            pcm = (pcm + SILENCE)[:FRAME_BYTES]
        self.rec_rx.append(pcm)
        if self.live:
            self.rx_queue.put_nowait(pcm)

    def mixed_recording(self) -> bytes:
        """Both sides mixed into one mono track (for the CRM's Play recording)."""
        n = min(len(self.rec_rx), len(self.rec_tx))
        return audioop.add(b"".join(self.rec_rx[:n]), b"".join(self.rec_tx[:n]), 2)


def _ended_reason(code: int, answered: bool) -> str:
    """Map an unanswered call's final SIP status to the CRM's endedReason strings."""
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


# ── SIP message helpers ────────────────────────────────────────────────────

_COMPACT = {"v": "via", "f": "from", "t": "to", "i": "call-id", "m": "contact", "l": "content-length", "c": "content-type"}


class SipMessage:
    def __init__(self, raw: bytes):
        head, _, body = raw.partition(b"\r\n\r\n")
        lines = head.decode(errors="replace").split("\r\n")
        self.start = lines[0]
        self.headers: list[tuple[str, str]] = []
        for line in lines[1:]:
            if line[:1] in (" ", "\t") and self.headers:  # folded header
                k, v = self.headers[-1]
                self.headers[-1] = (k, v + " " + line.strip())
                continue
            k, _, v = line.partition(":")
            k = k.strip().lower()
            self.headers.append((_COMPACT.get(k, k), v.strip()))
        self.body = body
        self.is_response = self.start.startswith("SIP/2.0")
        self.status = int(self.start.split(" ", 2)[1]) if self.is_response else 0
        self.method = None if self.is_response else self.start.split(" ", 1)[0]

    def get(self, name: str) -> str:
        for k, v in self.headers:
            if k == name:
                return v
        return ""

    def get_all(self, name: str) -> list[str]:
        out: list[str] = []
        for k, v in self.headers:
            if k == name:
                # Via / Record-Route may carry several values comma-separated.
                out.extend(p.strip() for p in re.split(r",(?=\s*(?:SIP/|<))", v))
        return out

    @property
    def cseq(self) -> tuple[int, str]:
        n, _, m = self.get("cseq").partition(" ")
        return int(n or 0), m.strip()


def _tag(value: str) -> str:
    m = re.search(r";\s*tag=([^;>\s]+)", value)
    return m.group(1) if m else ""


def _uri(value: str) -> str:
    m = re.search(r"<([^>]+)>", value)
    return m.group(1) if m else value.split(";")[0].strip()


def _strip_tag(value: str) -> str:
    return re.sub(r";\s*tag=[^;>\s]+", "", value or "")


def caller_number(req: "SipMessage") -> str:
    """Digits of who is calling: P-Asserted-Identity, then Remote-Party-ID, then From."""
    for h in ("p-asserted-identity", "remote-party-id", "from"):
        v = req.get(h)
        if v:
            m = re.search(r"(?:sip|tel):\+?(\d{6,15})", v)
            if m:
                return m.group(1)
    return ""


def _digest(user: str, password: str, method: str, uri: str, challenge: str) -> str:
    params = dict(re.findall(r'(\w+)="?([^",]*)"?', challenge))
    realm, nonce = params.get("realm", ""), params.get("nonce", "")
    ha1 = hashlib.md5(f"{user}:{realm}:{password}".encode()).hexdigest()
    ha2 = hashlib.md5(f"{method}:{uri}".encode()).hexdigest()
    if "auth" in params.get("qop", "").split(","):
        nc, cnonce = "00000001", uuid.uuid4().hex[:16]
        resp = hashlib.md5(f"{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}".encode()).hexdigest()
        extra = f', qop=auth, nc={nc}, cnonce="{cnonce}"'
    else:
        resp = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
        extra = ""
    opaque = f', opaque="{params["opaque"]}"' if "opaque" in params else ""
    return (
        f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}", '
        f'response="{resp}", algorithm=MD5{extra}{opaque}'
    )


# ── RTP ────────────────────────────────────────────────────────────────────

PT_PCMU, PT_PCMA = 0, 8


class _RtpProtocol(asyncio.DatagramProtocol):
    def __init__(self, call: "SipCall"):
        self.call = call

    def datagram_received(self, data: bytes, addr):
        self.call._on_rtp(data)


# ── Call ───────────────────────────────────────────────────────────────────


class SipCall:
    def __init__(self, phone: "SipPhone", number: str, audio: CallAudio, on_event: Callable[[str, dict], None]):
        self.phone = phone
        self.audio = audio
        self.on_event = on_event
        self.cfg = phone.cfg
        self.target = f"sip:{number}@{self.cfg.domain}"
        self.call_id = f"{uuid.uuid4().hex}@galaxy"
        self.local_tag = uuid.uuid4().hex[:10]
        self.remote_tag = ""
        self.cseq = random.randint(1, 5000)
        self.invite_branch = ""
        self.invite_cseq = 0
        self.route_set: list[str] = []
        self.remote_target = ""
        self.state = "init"  # init → calling → early → confirmed → ending → ended
        self.answered = False
        self.remote_media: tuple[str, int] | None = None
        self.pt = PT_PCMA
        self.rtp_transport: asyncio.DatagramTransport | None = None
        self.rtp_port = 0
        self.seq = random.randint(0, 65535)
        self.ts = random.randint(0, 2**31)
        self.ssrc = random.randint(0, 2**32 - 1)
        self.sender: asyncio.Task | None = None
        self.last_rx = 0.0
        self.auth_tries = 0
        # inbound (we are the called party)
        self.inbound = False
        self.invite_req: SipMessage | None = None
        self.local_to = ""
        self.acked: asyncio.Event | None = None
        self.caller = ""
        self.last_final: bytes = b""

    @classmethod
    def incoming(cls, phone: "SipPhone", req: SipMessage, audio: CallAudio, on_event: Callable[[str, dict], None]) -> "SipCall":
        c = cls(phone, "", audio, on_event)
        c.inbound = True
        c.invite_req = req
        c.call_id = req.get("call-id")
        c.remote_tag = _tag(req.get("from"))
        c.target = _uri(req.get("from")) or f"sip:unknown@{phone.cfg.domain}"
        c.remote_target = _uri(req.get("contact")) or c.target
        c.route_set = list(req.get_all("record-route"))       # UAS keeps Record-Route order
        c.local_to = _strip_tag(req.get("to"))
        c.caller = caller_number(req)
        c.state = "early"
        return c

    def _reply_invite(self, code: int, reason: str, body: bytes = b"") -> bytes:
        req = self.invite_req
        lines = [f"SIP/2.0 {code} {reason}"] + [f"Via: {v}" for v in req.get_all("via")]
        lines += [f"Record-Route: {r}" for r in req.get_all("record-route")]
        to = req.get("to") if code == 100 else f"{self.local_to};tag={self.local_tag}"
        lines += [f"From: {req.get('from')}", f"To: {to}", f"Call-ID: {self.call_id}", f"CSeq: {req.get('cseq')}"]
        if 180 <= code < 300:
            lines.append(f"Contact: {self._contact()}")
        if code == 200:
            lines.append("Allow: INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO")
        lines.append("User-Agent: GalaxyVoiceAgent/2")
        if body:
            lines.append("Content-Type: application/sdp")
        lines.append(f"Content-Length: {len(body)}")
        msg = ("\r\n".join(lines) + "\r\n\r\n").encode() + body
        self.phone.send(msg)
        if code >= 200:
            self.last_final = msg
        return msg

    async def answer(self, ring_seconds: float = 0.6) -> None:
        """Pick up an incoming call: 180, then 200 + SDP until the caller ACKs."""
        await self._open_rtp()
        self._apply_answer_sdp(self.invite_req.body)      # the caller's offer: where to send RTP, which codec
        self._reply_invite(180, "Ringing")
        self.on_event("ringing", {})
        await asyncio.sleep(ring_seconds)
        if self.state == "ended":
            return
        self.phone.pending_in.pop(self.call_id, None)
        self.phone.dialogs[self.call_id] = self
        self.acked = asyncio.Event()
        msg = self._reply_invite(200, "OK", self._sdp())
        interval, deadline = T1, time.monotonic() + 32
        while not self.acked.is_set() and self.state != "ended" and time.monotonic() < deadline:
            try:
                await asyncio.wait_for(self.acked.wait(), interval)
            except asyncio.TimeoutError:
                self.phone.send(msg)
                interval = min(interval * 2, 4.0)
        if not self.acked.is_set():
            if self.state != "ended":
                logger.warning("Incoming call: no ACK for our 200 OK — ending")
                self._finish(408)
            return
        self.state = "confirmed"
        self.answered = True
        self.audio.live = True
        logger.info(f"Incoming call answered (caller {self.caller or '?'})")
        self.on_event("answered", {})
        asyncio.create_task(self._media_watchdog())

    def reject(self, code: int = 486, reason: str = "Busy Here") -> None:
        self._reply_invite(code, reason)
        self.phone.pending_in.pop(self.call_id, None)
        self.state = "ended"

    # ── SDP ────────────────────────────────────────────────────────────────
    def _sdp(self) -> bytes:
        ip = self.phone.public_ip or self.phone.local_ip
        sid = int(time.time())
        return (
            f"v=0\r\no=- {sid} {sid} IN IP4 {ip}\r\ns=galaxy\r\nc=IN IP4 {ip}\r\nt=0 0\r\n"
            f"m=audio {self.rtp_port} RTP/AVP 8 0 101\r\n"
            "a=rtpmap:8 PCMA/8000\r\na=rtpmap:0 PCMU/8000\r\n"
            "a=rtpmap:101 telephone-event/8000\r\na=fmtp:101 0-15\r\na=ptime:20\r\na=sendrecv\r\n"
        ).encode()

    def _apply_answer_sdp(self, body: bytes) -> None:
        if not body:
            return
        sdp = body.decode(errors="replace")
        c = re.search(r"^c=IN IP4 (\S+)", sdp, re.M)
        m = re.search(r"^m=audio (\d+) RTP/AVP ([\d ]+)", sdp, re.M)
        if c and m:
            self.remote_media = (c.group(1), int(m.group(1)))
            pts = [int(p) for p in m.group(2).split()]
            self.pt = next((p for p in pts if p in (PT_PCMA, PT_PCMU)), PT_PCMA)
            self._start_media()

    # ── media ──────────────────────────────────────────────────────────────
    async def _open_rtp(self) -> None:
        loop = asyncio.get_running_loop()
        self.rtp_transport, _ = await loop.create_datagram_endpoint(
            lambda: _RtpProtocol(self), local_addr=("0.0.0.0", 0)
        )
        self.rtp_port = self.rtp_transport.get_extra_info("sockname")[1]

    def _start_media(self) -> None:
        if self.sender is None and self.remote_media:
            logger.info(f"RTP → {self.remote_media[0]}:{self.remote_media[1]} ({'PCMA' if self.pt == PT_PCMA else 'PCMU'})")
            self.sender = asyncio.create_task(self._send_loop())

    async def _send_loop(self) -> None:
        # Paced to the wall clock (not sleep-after-send) so it never drifts.
        loop = asyncio.get_running_loop()
        start = loop.time()
        n = 0
        while self.state != "ended":
            frame = self.audio.next_tx_frame()
            payload = audioop.lin2alaw(frame, 2) if self.pt == PT_PCMA else audioop.lin2ulaw(frame, 2)
            marker = 0x80 if n == 0 else 0
            hdr = struct.pack("!BBHII", 0x80, marker | self.pt, self.seq & 0xFFFF, self.ts & 0xFFFFFFFF, self.ssrc)
            if self.rtp_transport and self.remote_media:
                self.rtp_transport.sendto(hdr + payload, self.remote_media)
            self.seq += 1
            self.ts += 160
            n += 1
            delay = start + n * 0.02 - loop.time()
            if delay < -0.2:  # fell far behind (loop was blocked) — resync, don't burst
                start = loop.time() - n * 0.02
                delay = 0
            await asyncio.sleep(max(delay, 0))

    def _on_rtp(self, data: bytes) -> None:
        if len(data) < 12:
            return
        b0, b1 = data[0], data[1]
        pt = b1 & 0x7F
        off = 12 + (b0 & 0x0F) * 4
        if b0 & 0x10 and len(data) >= off + 4:  # header extension
            off += 4 + struct.unpack("!H", data[off + 2 : off + 4])[0] * 4
        payload = data[off:]
        if b0 & 0x20 and payload:  # padding
            payload = payload[: -payload[-1]]
        if pt == PT_PCMA:
            pcm = audioop.alaw2lin(payload, 2)
        elif pt == PT_PCMU:
            pcm = audioop.ulaw2lin(payload, 2)
        else:
            return  # DTMF, comfort noise
        self.last_rx = time.monotonic()
        for i in range(0, len(pcm), FRAME_BYTES):
            self.audio.receive_frame(pcm[i : i + FRAME_BYTES])

    # ── SIP ────────────────────────────────────────────────────────────────
    def _via(self, branch: str) -> str:
        return f"SIP/2.0/UDP {self.phone.local_ip}:{self.phone.local_port};rport;branch={branch}"

    def _contact(self) -> str:
        p = self.phone
        return f"<sip:{self.cfg.user}@{p.public_ip or p.local_ip}:{p.public_port or p.local_port}>"

    def _from(self) -> str:
        if self.inbound:   # in-dialog requests we send on an incoming call: we are the To party
            return f"{self.local_to};tag={self.local_tag}"
        return f"<sip:{self.cfg.user}@{self.cfg.domain}>;tag={self.local_tag}"

    def _to(self) -> str:
        return f"<{self.target}>" + (f";tag={self.remote_tag}" if self.remote_tag else "")

    def _request(self, method: str, uri: str, branch: str, cseq: int, extra: list[str] | None = None,
                 body: bytes = b"", routes: bool = False) -> bytes:
        lines = [
            f"{method} {uri} SIP/2.0",
            f"Via: {self._via(branch)}",
            "Max-Forwards: 70",
            f"From: {self._from()}",
            f"To: {self._to()}",
            f"Call-ID: {self.call_id}",
            f"CSeq: {cseq} {method}",
            f"Contact: {self._contact()}",
            "User-Agent: GalaxyVoiceAgent/2",
        ]
        if routes:
            lines += [f"Route: {r}" for r in self.route_set]
        lines += extra or []
        if body:
            lines.append("Content-Type: application/sdp")
        lines.append(f"Content-Length: {len(body)}")
        return ("\r\n".join(lines) + "\r\n\r\n").encode() + body

    async def _transact(self, msg: bytes, branch: str, invite: bool = False, timeout: float = 32.0) -> SipMessage | None:
        """Send, retransmit until answered, return the final response (None on timeout).
        For INVITE, provisionals stop retransmission and are handled as they come."""
        q: asyncio.Queue[SipMessage] = asyncio.Queue()
        self.phone.transactions[branch] = q
        try:
            interval, deadline = T1, time.monotonic() + timeout
            self.phone.send(msg)
            retransmit = True
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                try:
                    resp = await asyncio.wait_for(q.get(), min(interval, remaining) if retransmit else remaining)
                except asyncio.TimeoutError:
                    if retransmit:
                        self.phone.send(msg)
                        interval = min(interval * 2, 4.0)
                    continue
                if resp.status >= 200:
                    return resp
                if invite:
                    retransmit = False
                    deadline = time.monotonic() + 180  # ringing can last; the caller cancels on its own timeout
                    self._on_provisional(resp)
        finally:
            self.phone.transactions.pop(branch, None)

    def _on_provisional(self, resp: SipMessage) -> None:
        if resp.status in (180, 183) and self.state == "calling":
            self.state = "early"
            self.on_event("ringing", {})
        if resp.status == 183 and resp.body:
            self._apply_answer_sdp(resp.body)

    def _ack(self, resp: SipMessage) -> None:
        cseq_n = resp.cseq[0]
        if resp.status >= 300:
            # ACK for a non-2xx final response: same transaction branch, To-tag from the response.
            to = resp.get("to")
            msg = (
                f"ACK {self.target} SIP/2.0\r\nVia: {self._via(self.invite_branch)}\r\nMax-Forwards: 70\r\n"
                f"From: {self._from()}\r\nTo: {to}\r\nCall-ID: {self.call_id}\r\nCSeq: {cseq_n} ACK\r\n"
                "Content-Length: 0\r\n\r\n"
            ).encode()
        else:
            msg = self._request("ACK", self.remote_target or self.target, "z9hG4bK" + uuid.uuid4().hex[:16],
                                cseq_n, routes=True)
        self.phone.send(msg)

    async def run(self) -> None:
        await self._open_rtp()
        self.state = "calling"
        extra: list[str] = []
        while True:
            self.cseq += 1
            self.invite_cseq = self.cseq
            self.invite_branch = "z9hG4bK" + uuid.uuid4().hex[:16]
            msg = self._request("INVITE", self.target, self.invite_branch, self.cseq,
                                extra=["Allow: INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO"] + extra,
                                body=self._sdp())
            resp = await self._transact(msg, self.invite_branch, invite=True)
            if resp is None:
                self._finish(408)
                return
            if resp.status in (401, 407) and self.auth_tries < 2:
                self.auth_tries += 1
                self._ack(resp)
                self.phone.learn_public_address(resp)
                hdr = "proxy-authenticate" if resp.status == 407 else "www-authenticate"
                name = "Proxy-Authorization" if resp.status == 407 else "Authorization"
                extra = [f"{name}: {_digest(self.cfg.user, self.cfg.password, 'INVITE', self.target, resp.get(hdr))}"]
                continue
            if 200 <= resp.status < 300:
                self.remote_tag = _tag(resp.get("to"))
                self.remote_target = _uri(resp.get("contact")) or self.target
                self.route_set = list(reversed(resp.get_all("record-route")))
                self.phone.dialogs[self.call_id] = self
                self._apply_answer_sdp(resp.body)
                self._ack(resp)
                if self.state == "ending":  # we were cancelled but the answer crossed it
                    self.state = "confirmed"
                    await self.hangup()
                    return
                self.state = "confirmed"
                self.answered = True
                self.audio.live = True
                logger.info("Call answered")
                self.on_event("answered", {})
                asyncio.create_task(self._media_watchdog())
                return
            self._ack(resp)
            self._finish(resp.status)
            return

    async def _media_watchdog(self) -> None:
        """No audio from the far end for 20 s = dead call (network drop, lost BYE).
        End it rather than leave it — and the CRM status — stuck "in progress"."""
        self.last_rx = time.monotonic()
        while self.state == "confirmed":
            await asyncio.sleep(2)
            if time.monotonic() - self.last_rx > 20:
                logger.warning("No audio from the far end for 20 s — ending the call")
                await self.hangup()
                return

    async def _cancel(self) -> None:
        msg = (
            f"CANCEL {self.target} SIP/2.0\r\nVia: {self._via(self.invite_branch)}\r\nMax-Forwards: 70\r\n"
            f"From: {self._from()}\r\nTo: <{self.target}>\r\nCall-ID: {self.call_id}\r\n"
            f"CSeq: {self.invite_cseq} CANCEL\r\nContent-Length: 0\r\n\r\n"
        ).encode()
        key = self.invite_branch + ":cancel"
        q: asyncio.Queue = asyncio.Queue()
        self.phone.transactions[key] = q
        self.phone.send(msg)
        try:
            await asyncio.wait_for(q.get(), 4)
        except asyncio.TimeoutError:
            pass
        finally:
            self.phone.transactions.pop(key, None)

    async def hangup(self) -> None:
        if self.state == "confirmed":
            self.state = "ending"
            self.cseq += 1
            branch = "z9hG4bK" + uuid.uuid4().hex[:16]
            await self._transact(self._request("BYE", self.remote_target, branch, self.cseq, routes=True), branch, timeout=8)
            self._finish(200)
        elif self.state in ("calling", "early"):
            self.state = "ending"
            await self._cancel()  # the 487 arrives on the INVITE transaction → run() finishes
            await asyncio.sleep(5)
            self._finish(487)  # in case the 487 never came

    def on_request(self, req: SipMessage) -> None:
        """In-dialog request from the far end."""
        if req.method == "BYE":
            self.phone.respond(req, 200)
            logger.info("Far end hung up")
            self._finish(200)
        elif req.method == "ACK":
            if self.acked is not None:
                self.acked.set()
        elif self.inbound and req.method == "INVITE" and self.invite_req and req.get("cseq") == self.invite_req.get("cseq"):
            if self.last_final:
                self.phone.send(self.last_final)      # retransmitted initial INVITE: repeat our 200, same tag
        elif req.method in ("INVITE", "UPDATE"):
            self.phone.respond(req, 200, body=self._sdp(), contact=self._contact())
        else:
            self.phone.respond(req, 200)

    def _finish(self, code: int) -> None:
        if self.state == "ended":
            return
        self.state = "ended"
        if self.sender:
            self.sender.cancel()
        if self.rtp_transport:
            self.rtp_transport.close()
        self.phone.dialogs.pop(self.call_id, None)
        logger.info(f"Call ended (SIP {code})")
        self.on_event("ended", {"reason": _ended_reason(code, self.answered), "sip_code": code})


class _SipProtocol(asyncio.DatagramProtocol):
    def __init__(self, phone: "SipPhone"):
        self.phone = phone

    def datagram_received(self, data: bytes, addr):
        if not data.strip():
            return  # keep-alive
        try:
            self.phone._on_sip(SipMessage(data))
        except Exception as exc:
            logger.warning(f"bad SIP message ignored: {exc}")


class CallHandle:
    """What callers hold."""

    def __init__(self, call: SipCall):
        self._call = call


class SipPhone:
    def __init__(self, cfg: SipConfig):
        self.cfg = cfg
        self.transactions: dict[str, asyncio.Queue] = {}
        self.dialogs: dict[str, SipCall] = {}
        self.transport: asyncio.DatagramTransport | None = None
        self.server: tuple[str, int] | None = None
        self.local_ip = "0.0.0.0"
        self.local_port = cfg.local_port
        self.public_ip = ""
        self.public_port = 0
        self.pending_in: dict[str, SipCall] = {}
        self.on_incoming: Callable[[SipCall], None] | None = None   # set by main.py when inbound is enabled
        self.registered = False

    async def start(self) -> None:
        loop = asyncio.get_running_loop()
        ip = socket.gethostbyname(self.cfg.domain)
        self.server = (ip, self.cfg.port)
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(self.server)
        self.local_ip = s.getsockname()[0]
        s.close()
        self.transport, _ = await loop.create_datagram_endpoint(
            lambda: _SipProtocol(self), local_addr=("0.0.0.0", self.cfg.local_port)
        )
        logger.info(f"SIP ready: {self.cfg.user}@{self.cfg.domain} ({ip}) from {self.local_ip}:{self.local_port}")

    def stop(self) -> None:
        if self.transport:
            self.transport.close()

    def send(self, msg: bytes) -> None:
        if self.transport and self.server:
            self.transport.sendto(msg, self.server)

    def learn_public_address(self, resp: SipMessage) -> None:
        via = (resp.get_all("via") or [""])[0]
        rec = re.search(r"received=([\d.]+)", via)
        rport = re.search(r"rport=(\d+)", via)
        if rec:
            self.public_ip = rec.group(1)
        if rport:
            self.public_port = int(rport.group(1))

    def respond(self, req: SipMessage, code: int, body: bytes = b"", contact: str = "") -> None:
        reason = {200: "OK", 481: "Call/Transaction Does Not Exist", 486: "Busy Here"}.get(code, "OK")
        lines = [f"SIP/2.0 {code} {reason}"]
        lines += [f"Via: {v}" for v in req.get_all("via")]
        to = req.get("to")
        if code == 200 and ";tag=" not in to:
            to += f";tag={uuid.uuid4().hex[:8]}"
        lines += [f"From: {req.get('from')}", f"To: {to}", f"Call-ID: {req.get('call-id')}", f"CSeq: {req.get('cseq')}"]
        if contact:
            lines.append(f"Contact: {contact}")
        if body:
            lines.append("Content-Type: application/sdp")
        lines.append(f"Content-Length: {len(body)}")
        self.send(("\r\n".join(lines) + "\r\n\r\n").encode() + body)

    def _on_sip(self, msg: SipMessage) -> None:
        if msg.is_response:
            via = (msg.get_all("via") or [""])[0]
            m = re.search(r"branch=([^;\s]+)", via)
            key = (m.group(1) if m else "") + (":cancel" if msg.cseq[1] == "CANCEL" else "")
            q = self.transactions.get(key)
            if q:
                q.put_nowait(msg)
            elif 200 <= msg.status < 300 and msg.cseq[1] == "INVITE":
                call = self.dialogs.get(msg.get("call-id"))
                if call:
                    call._ack(msg)  # retransmitted 200 OK: our ACK was lost, send it again
            return
        call = self.dialogs.get(msg.get("call-id"))
        if call:
            call.on_request(msg)
            return
        pending = self.pending_in.get(msg.get("call-id"))
        if pending:
            if msg.method == "CANCEL":                 # caller hung up while it was ringing
                self.respond(msg, 200)
                pending._reply_invite(487, "Request Terminated")
                self.pending_in.pop(pending.call_id, None)
                pending._finish(487)
            elif msg.method == "INVITE" and pending.last_final:
                self.send(pending.last_final)
            return
        if msg.method == "INVITE" and self.on_incoming is not None:
            audio = CallAudio(loop=asyncio.get_running_loop(), rx_queue=asyncio.Queue())
            new = SipCall.incoming(self, msg, audio, lambda *_: None)
            self.pending_in[new.call_id] = new
            new._reply_invite(100, "Trying")
            self.on_incoming(new)
        elif msg.method == "INVITE":
            self.respond(msg, 486)
        elif msg.method == "OPTIONS":
            self.respond(msg, 200)
        elif msg.method != "ACK":
            self.respond(msg, 481)

    # ── registration (inbound) ──────────────────────────────────────────────
    async def _request_once(self, msg: bytes, branch: str, timeout: float = 8.0) -> SipMessage | None:
        q: asyncio.Queue[SipMessage] = asyncio.Queue()
        self.transactions[branch] = q
        try:
            interval, deadline = T1, time.monotonic() + timeout
            self.send(msg)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                try:
                    resp = await asyncio.wait_for(q.get(), min(interval, remaining))
                except asyncio.TimeoutError:
                    self.send(msg)
                    interval = min(interval * 2, 4.0)
                    continue
                if resp.status >= 200:
                    return resp
        finally:
            self.transactions.pop(branch, None)

    async def _register(self, expires: int) -> int:
        """One REGISTER (with digest retry). Returns the granted expiry in seconds, 0 on failure."""
        uri = f"sip:{self.cfg.domain}"
        if not hasattr(self, "_reg_ids"):
            self._reg_ids = (f"{uuid.uuid4().hex}@galaxy-reg", uuid.uuid4().hex[:10], random.randint(1, 1000))
        call_id, tag, _ = self._reg_ids
        extra: list[str] = []
        for _attempt in range(3):
            cseq = self._reg_ids[2] + 1
            self._reg_ids = (call_id, tag, cseq)
            branch = "z9hG4bK" + uuid.uuid4().hex[:16]
            contact = f"<sip:{self.cfg.user}@{self.public_ip or self.local_ip}:{self.public_port or self.local_port}>"
            lines = [f"REGISTER {uri} SIP/2.0",
                     f"Via: SIP/2.0/UDP {self.local_ip}:{self.local_port};rport;branch={branch}", "Max-Forwards: 70",
                     f"From: <sip:{self.cfg.user}@{self.cfg.domain}>;tag={tag}", f"To: <sip:{self.cfg.user}@{self.cfg.domain}>",
                     f"Call-ID: {call_id}", f"CSeq: {cseq} REGISTER", f"Contact: {contact}", f"Expires: {expires}",
                     "User-Agent: GalaxyVoiceAgent/2"] + extra + ["Content-Length: 0"]
            resp = await self._request_once(("\r\n".join(lines) + "\r\n\r\n").encode(), branch)
            if resp is None:
                return 0
            self.learn_public_address(resp)
            if resp.status in (401, 407):
                hdr = "proxy-authenticate" if resp.status == 407 else "www-authenticate"
                name = "Proxy-Authorization" if resp.status == 407 else "Authorization"
                extra = [f"{name}: {_digest(self.cfg.user, self.cfg.password, 'REGISTER', uri, resp.get(hdr))}"]
                continue
            if 200 <= resp.status < 300:
                m = re.search(r"expires=(\d+)", resp.get("contact") or "") or re.search(r"(\d+)", resp.get("expires") or "")
                return int(m.group(1)) if m else expires
            logger.warning(f"REGISTER refused: {resp.status}")
            return 0
        return 0

    async def register_forever(self) -> None:
        """Stay registered so Viva can deliver incoming calls; keep the NAT pinhole open between refreshes."""
        while True:
            granted = await self._register(self.cfg.register_expires)
            if granted and not self.registered:
                logger.info(f"Registered for incoming calls ({granted}s) as {self.cfg.user}@{self.cfg.domain}")
            elif not granted:
                logger.warning("REGISTER failed — retrying in 30 s")
            self.registered = bool(granted)
            wait = max(60, int(granted * 0.8)) if granted else 30
            end = time.monotonic() + wait
            while time.monotonic() < end:
                self.send(b"\r\n\r\n")                 # CRLF keep-alive (RFC 5626) for NAT/Docker
                await asyncio.sleep(min(25, max(1, end - time.monotonic())))

    async def unregister(self) -> None:
        if self.registered:
            await self._register(0)
            self.registered = False

    def accept(self, call: SipCall, on_event: Callable[[str, dict], None]) -> CallHandle:
        """Answer a pending incoming call (main.py decides who gets answered)."""
        call.on_event = on_event

        async def _run():
            try:
                await call.answer()
            except Exception as exc:
                logger.exception(f"incoming answer failed: {exc}")
                call._finish(500)

        asyncio.create_task(_run())
        return CallHandle(call)

    # ── public API ─────────────────────────────────────────────────────────
    async def dial(self, number: str, audio: CallAudio, on_event: Callable[[str, dict], None]) -> CallHandle:
        """Start an outbound call. `number` must be in Viva's format: 91XXXXXXXXXX."""
        call = SipCall(self, number, audio, on_event)

        async def _run():
            try:
                await call.run()
            except Exception as exc:
                logger.exception(f"call setup failed: {exc}")
                call._finish(500)

        asyncio.create_task(_run())
        return CallHandle(call)

    def hangup(self, handle: CallHandle) -> None:
        asyncio.create_task(handle._call.hangup())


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
