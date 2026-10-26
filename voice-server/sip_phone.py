"""SIP phone: outbound calls through the Viva SIP account, 100% asyncio.

Why not PJSIP any more: pjsua2 runs call audio on its own C thread and calls
into Python 50 times a second per direction. Under load those callbacks queued
behind the event loop (employee audio arriving late — they had to repeat
themselves), and on a live call the media thread and the SIP thread
deadlocked, freezing the call mid-sentence without ever seeing the hang-up.
This module does the same job on the event loop itself: no threads, no locks.

Scope (all a G.711 call needs, both directions):
  SIP  outbound: INVITE (+ digest auth, retransmits), CANCEL, ACK, BYE both ways,
       answers in-dialog re-INVITE / UPDATE / OPTIONS / INFO with 200.
       inbound: REGISTER (+ refresh and NAT keep-alive) so Viva can route the
       DID to us; answers or rejects incoming INVITEs, handles CANCEL.
  RTP  PCMA/PCMU 8 kHz, 20 ms frames, paced sender, symmetric (we send from
       the port we receive on, so PortaSIP latches through NAT/Docker).

Audio comes out of / goes into a CallAudio as 16-bit mono PCM, same as before.
"""

from __future__ import annotations

import asyncio
import audioop  # stdlib on 3.12 (G.711 codecs)
import hashlib
import os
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
# Remove every other device's registration on the Viva account (approved by Krish, 2 Oct 2026).
# EVICT_OTHER_BINDINGS=off leaves them alone.
EVICT_OTHER_BINDINGS = os.getenv("EVICT_OTHER_BINDINGS", "on").lower() != "off"


@dataclass
class SipConfig:
    user: str
    password: str
    domain: str
    local_port: int = 5062
    port: int = 5060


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
        # Record on the same 20 ms clock as rec_tx (one entry per sent frame). Packets only arrive when the
        # far end sends them — nothing during silence, gaps from loss/jitter — so appending blindly made the
        # far-end track shorter than ours and slid every reply out of place ("voice breaking"). Pad the gap
        # with silence instead; a burst after a gap just queues up behind it.
        behind = len(self.rec_tx) - len(self.rec_rx)
        if behind > 0:
            self.rec_rx.extend([SILENCE] * behind)
        if len(self.rec_rx) - len(self.rec_tx) <= 50:  # >1 s ahead can only be a flood; drop rather than drift
            self.rec_rx.append(pcm)
        if self.live:
            self.rx_queue.put_nowait(pcm)

    def mixed_recording(self) -> bytes:
        """Both sides mixed into one mono track (for the CRM's Play recording).

        Tracks are padded to the same length (never truncated), the far end is denoised, and each side is
        scaled down before adding so a loud moment can't clip into crackle. CPU-heavy: call via to_thread."""
        n = max(len(self.rec_rx), len(self.rec_tx))
        rx = b"".join(self.rec_rx) + SILENCE * (n - len(self.rec_rx))
        tx = b"".join(self.rec_tx) + SILENCE * (n - len(self.rec_tx))
        if not n:
            return b""
        from audio_clean import denoise_pcm

        rx = denoise_pcm(rx, SAMPLE_RATE)
        return audioop.add(audioop.mul(rx, 2, 0.9), audioop.mul(tx, 2, 0.8), 2)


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
        self.reject_detail = ""

    # ── SDP ────────────────────────────────────────────────────────────────
    def _sdp(self, answer: bool = False) -> bytes:
        ip = self.phone.public_ip or self.phone.local_ip
        sid = int(time.time())
        # An SDP answer must pick from the offer: list only the codec chosen from it.
        pts = [self.pt] if answer else [PT_PCMA, PT_PCMU]
        rtpmap = {PT_PCMA: "a=rtpmap:8 PCMA/8000\r\n", PT_PCMU: "a=rtpmap:0 PCMU/8000\r\n"}
        return (
            f"v=0\r\no=- {sid} {sid} IN IP4 {ip}\r\ns=galaxy\r\nc=IN IP4 {ip}\r\nt=0 0\r\n"
            f"m=audio {self.rtp_port} RTP/AVP {' '.join(map(str, pts))} 101\r\n"
            + "".join(rtpmap[p] for p in pts)
            + "a=rtpmap:101 telephone-event/8000\r\na=fmtp:101 0-15\r\na=ptime:20\r\na=sendrecv\r\n"
        ).encode()

    def _apply_answer_sdp(self, body: bytes, start: bool = True) -> None:
        if not body:
            return
        sdp = body.decode(errors="replace")
        c = re.search(r"^c=IN IP4 (\S+)", sdp, re.M)
        m = re.search(r"^m=audio (\d+) RTP/AVP ([\d ]+)", sdp, re.M)
        if c and m:
            self.remote_media = (c.group(1), int(m.group(1)))
            pts = [int(p) for p in m.group(2).split()]
            self.pt = next((p for p in pts if p in (PT_PCMA, PT_PCMU)), PT_PCMA)
            if start:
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
        # ANY packet from the far end proves the call is alive, including comfort noise (PT 13) and DTMF, which Viva
        # sends while the caller is silent. Counting only speech packets let the 20 s watchdog hang up on callers who
        # were just listening ("calls getting cut", 30 Sep 2026).
        self.last_rx = time.monotonic()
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
        return f"<sip:{self.cfg.user}@{self.cfg.domain}>;tag={self.local_tag}"

    def _to(self) -> str:
        return f"<{self.target}>" + (f";tag={self.remote_tag}" if self.remote_tag else "")

    def on_ack(self) -> None:  # only an inbound call waits for an ACK
        pass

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
            detail = " | ".join(x for x in (resp.start, resp.get("reason"), resp.get("warning")) if x)
            logger.warning(f"Call rejected by Viva: {detail}")
            self.reject_detail = detail
            self._finish(resp.status)
            return

    async def _media_watchdog(self) -> None:
        """No packets at all from the far end for 45 s = dead call (network drop, lost BYE). End it rather than
        leave it, and the CRM status, stuck "in progress". Was 20 s and counted only speech packets, which cut
        calls whenever the caller listened quietly for 20 s; carriers with VAD may send nothing during silence,
        so time spent while WE are talking does not count either (30 Sep 2026)."""
        self.last_rx = time.monotonic()
        while self.state == "confirmed":
            await asyncio.sleep(2)
            if self.audio.tx_buffer:   # the bot is speaking: the caller is listening, silence from them is expected
                self.last_rx = time.monotonic()
            if time.monotonic() - self.last_rx > 45:
                logger.warning("No packets from the far end for 45 s - ending the call")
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
        elif req.method in ("INVITE", "UPDATE"):
            self.phone.respond(req, 200, body=self._sdp(), contact=self._contact())
        elif req.method == "ACK":
            self.on_ack()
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
        self.on_event("ended", {"reason": _ended_reason(code, self.answered), "sip_code": code,
                                "sip_detail": self.reject_detail})


def _uri_user(value: str) -> str:
    """"<sip:+919876543210@1.2.3.4>;tag=x" → "+919876543210"."""
    uri = re.sub(r"^(sips?|tel):", "", _uri(value)) if value else ""
    return uri.split("@", 1)[0].split(";", 1)[0]


class InboundCall(SipCall):
    """Someone dialled the DID and Viva routed it to our registration. Here we
    are the answering side: the dialog's From/To come from their INVITE (with
    our tag on To), and our in-dialog requests (BYE) go to their Contact."""

    def __init__(self, phone: "SipPhone", invite: SipMessage):
        raw = _uri_user(invite.get("from"))
        if sum(ch.isdigit() for ch in raw) < 10:  # anonymous / trunk id: try the asserted identity
            raw = _uri_user(invite.get("p-asserted-identity")) or raw
        super().__init__(phone, raw, None, lambda _k, _i: None)  # audio/on_event are set on answer
        self.invite = invite
        self.caller_raw = raw
        self.caller = to_viva_number(raw) or raw
        self.call_id = invite.get("call-id")
        self.remote_tag = _tag(invite.get("from"))
        self.remote_target = _uri(invite.get("contact")) or _uri(invite.get("from"))
        self.route_set = invite.get_all("record-route")  # UAS keeps Record-Route order
        self._local_hdr = re.sub(r";\s*tag=[^;]*", "", invite.get("to")) + f";tag={self.local_tag}"
        self._remote_hdr = invite.get("from")
        self.state = "early"
        self._acked = asyncio.Event()
        self._last_response: tuple[int, bytes] = (100, b"")

    def _from(self) -> str:
        return self._local_hdr

    def _to(self) -> str:
        return self._remote_hdr

    def on_ack(self) -> None:
        self._acked.set()

    def _respond_invite(self, code: int, body: bytes = b"") -> None:
        self._last_response = (code, body)
        self.phone.respond(self.invite, code, body=body, contact=self._contact(), to_tag=self.local_tag)

    def ring(self) -> None:
        if self.state == "early":
            self._respond_invite(180)

    async def answer(self, audio: CallAudio, on_event: Callable[[str, dict], None]) -> bool:
        """Send 200 OK with our SDP and wait for the ACK. False if the caller is gone."""
        if self.state != "early":
            return False
        self.audio, self.on_event = audio, on_event
        await self._open_rtp()
        self._apply_answer_sdp(self.invite.body, start=False)
        if not self.remote_media:
            logger.warning("Incoming call has no usable audio offer — rejecting")
            await self.reject(488)
            return False
        body = self._sdp(answer=True)
        self.state = "confirmed"
        self.answered = True
        audio.live = True
        self._start_media()
        interval, deadline = T1, time.monotonic() + 32
        while not self._acked.is_set():
            if self.state != "confirmed":
                return False
            if time.monotonic() > deadline:
                logger.warning("No ACK for our 200 OK — dropping the incoming call")
                await self.hangup()
                return False
            self._respond_invite(200, body)
            try:
                await asyncio.wait_for(self._acked.wait(), interval)
            except asyncio.TimeoutError:
                interval = min(interval * 2, 4.0)
        logger.info(f"Incoming call from {self.caller} answered")
        self.on_event("answered", {})
        asyncio.create_task(self._media_watchdog())
        return True

    async def reject(self, code: int = 486) -> None:
        if self.state != "early":
            return
        self.state = "ending"
        for i in range(4):  # a non-2xx final is retransmitted until ACKed too
            self._respond_invite(code)
            try:
                await asyncio.wait_for(self._acked.wait(), T1 * 2**i)
                break
            except asyncio.TimeoutError:
                pass
        self._finish(code)

    async def hangup(self) -> None:
        if self.state == "early":
            await self.reject(480)
        else:
            await super().hangup()

    def on_request(self, req: SipMessage) -> None:
        if req.method == "INVITE" and req.cseq[0] == self.invite.cseq[0]:
            # Retransmitted INVITE: our last response got lost — repeat it.
            code, body = self._last_response
            self.phone.respond(self.invite, code, body=body, contact=self._contact(), to_tag=self.local_tag)
        elif req.method == "CANCEL":
            self.phone.respond(req, 200, to_tag=self.local_tag)
            if self.state == "early":
                logger.info(f"Caller {self.caller} hung up before we answered")
                self.state = "ending"
                self._respond_invite(487)
                self._finish(487)
        else:
            super().on_request(req)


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
        # Incoming calls: set by the owner; gets each new InboundCall (still
        # ringing) and must answer() or reject() it.
        self.on_incoming: Callable[[InboundCall], None] | None = None
        self.registered = False
        self._reg_call_id = f"{uuid.uuid4().hex}@galaxy"
        self._reg_tag = uuid.uuid4().hex[:10]
        self._reg_cseq = random.randint(1, 5000)
        self._reg_refused = False
        self._other_bindings: list[str] = []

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

    REASONS = {
        100: "Trying", 180: "Ringing", 200: "OK", 480: "Temporarily Unavailable", 481: "Call/Transaction Does Not Exist",
        486: "Busy Here", 487: "Request Terminated", 488: "Not Acceptable Here", 500: "Server Internal Error", 603: "Decline",
    }

    def respond(self, req: SipMessage, code: int, body: bytes = b"", contact: str = "", to_tag: str = "") -> None:
        lines = [f"SIP/2.0 {code} {self.REASONS.get(code, 'OK')}"]
        lines += [f"Via: {v}" for v in req.get_all("via")]
        if req.method == "INVITE":  # dialog-forming responses echo Record-Route
            lines += [f"Record-Route: {r}" for r in req.get_all("record-route")]
        to = req.get("to")
        if code > 100 and ";tag=" not in to:
            to += f";tag={to_tag or uuid.uuid4().hex[:8]}"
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
        elif msg.method == "INVITE":
            self._incoming(msg)
        elif msg.method == "OPTIONS":
            self.respond(msg, 200)
        elif msg.method != "ACK":
            self.respond(msg, 481)

    def _incoming(self, invite: SipMessage) -> None:
        self.respond(invite, 100)
        call = InboundCall(self, invite)
        self.dialogs[call.call_id] = call
        logger.info(f"Incoming call from {call.caller_raw or 'unknown'}")
        if not self.on_incoming:
            asyncio.create_task(call.reject(480))
            return
        try:
            self.on_incoming(call)
        except Exception as exc:
            logger.exception(f"incoming-call handler failed: {exc}")
            asyncio.create_task(call.reject(500))

    # ── registration (so Viva can route the DID's incoming calls here) ─────
    async def _request(self, msg: bytes, branch: str, timeout: float = 16.0) -> SipMessage | None:
        """Non-INVITE client transaction: send, retransmit, return the final response."""
        q: asyncio.Queue[SipMessage] = asyncio.Queue()
        self.transactions[branch] = q
        try:
            interval, deadline = T1, time.monotonic() + timeout
            self.send(msg)
            while (remaining := deadline - time.monotonic()) > 0:
                try:
                    resp = await asyncio.wait_for(q.get(), min(interval, remaining))
                except asyncio.TimeoutError:
                    self.send(msg)
                    interval = min(interval * 2, 4.0)
                    continue
                if resp.status >= 200:
                    return resp
            return None
        finally:
            self.transactions.pop(branch, None)

    def _reg_contact(self) -> str:
        return f"<sip:{self.cfg.user}@{self.public_ip or self.local_ip}:{self.public_port or self.local_port}>"

    async def _register(self, expires: int, remove: str = "") -> int:
        """One REGISTER (with digest auth). Returns the granted expiry in seconds, 0 on failure.
        remove="sip:...": instead drop that (another device's) binding from the account; 1 on success."""
        aor = f"<sip:{self.cfg.user}@{self.cfg.domain}>"
        auth: list[str] = []
        if remove:
            expires = 0
        for _ in range(4):
            self._reg_cseq += 1
            branch = "z9hG4bK" + uuid.uuid4().hex[:16]
            contact = f"<{remove}>;expires=0" if remove else self._reg_contact()
            lines = [
                f"REGISTER sip:{self.cfg.domain} SIP/2.0",
                f"Via: SIP/2.0/UDP {self.local_ip}:{self.local_port};rport;branch={branch}",
                "Max-Forwards: 70",
                f"From: {aor};tag={self._reg_tag}",
                f"To: {aor}",
                f"Call-ID: {self._reg_call_id}",
                f"CSeq: {self._reg_cseq} REGISTER",
                f"Contact: {contact}",
                f"Expires: {expires}",
                "Allow: INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO",
                "User-Agent: GalaxyVoiceAgent/2",
                *auth,
                "Content-Length: 0",
            ]
            resp = await self._request(("\r\n".join(lines) + "\r\n\r\n").encode(), branch)
            if resp is None:
                logger.warning("REGISTER: no response from Viva")
                return 0
            self.learn_public_address(resp)
            if resp.status in (401, 407):
                hdr = "proxy-authenticate" if resp.status == 407 else "www-authenticate"
                name = "Proxy-Authorization" if resp.status == 407 else "Authorization"
                challenge = resp.get(hdr)
                auth = [f"{name}: {_digest(self.cfg.user, self.cfg.password, 'REGISTER', f'sip:{self.cfg.domain}', challenge)}"]
                continue
            if 200 <= resp.status < 300:
                if remove:
                    ours = _uri(self._reg_contact())
                    self._other_bindings = [_uri(c) for c in resp.get_all("contact") if _uri(c) != ours]
                    return 0 if remove in self._other_bindings else 1
                if contact != self._reg_contact():
                    continue  # learnt our public address just now: register that instead
                # The 200 lists EVERY binding on the account (Vapi's and a LAN
                # softphone's showed up too) — read the expiry of ours, not the
                # first one: reading Vapi's made us refresh far too late and our
                # registration lapsed.
                ours = _uri(contact)
                granted = None
                for c in resp.get_all("contact"):
                    if _uri(c) == ours:
                        m = re.search(r"expires=(\d+)", c)
                        granted = int(m.group(1)) if m else None
                if granted is None:
                    m = re.search(r"(\d+)", resp.get("expires"))
                    granted = int(m.group(1)) if m else expires
                others = [_uri(c) for c in resp.get_all("contact") if _uri(c) != ours]
                if others and others != self._other_bindings:
                    logger.warning(f"Other devices are registered on this SIP account too: {others}")
                self._other_bindings = others
                return min(granted, expires)
            logger.warning(f"REGISTER rejected: {resp.start} {resp.get('reason') or resp.get('warning')}")
            self._reg_refused = resp.status in (401, 403, 407)
            return 0
        return 0

    async def run_registration(self, expires: int = 300) -> None:
        """Keep the account registered (refresh at 80% of the expiry) and the
        NAT pinhole open (a CRLF keep-alive every 20 s) so incoming INVITEs reach us."""

        async def keepalive():
            while True:
                await asyncio.sleep(20)
                if self.registered and self.transport and self.server:
                    self.transport.sendto(b"\r\n\r\n", self.server)

        ka = asyncio.create_task(keepalive())
        try:
            while True:
                try:
                    granted = await self._register(expires)
                except Exception as exc:
                    logger.warning(f"REGISTER failed: {exc}")
                    granted = 0
                if granted and not self.registered:
                    logger.info(f"Registered with Viva for incoming calls as {self._reg_contact()} ({granted} s)")
                elif not granted and self.registered:
                    logger.warning("Lost the Viva registration — incoming calls won't reach us until it's back")
                self.registered = bool(granted)
                # Viva forks an incoming call to EVERY binding on the account and the first to
                # answer wins. The old Vapi SIP trunk and a LAN softphone were still registered,
                # so they took employees' calls ("person not found") before we could. Drop them;
                # they re-register on their own refresh, so check back often while they persist.
                evicted = bool(granted and self._other_bindings and EVICT_OTHER_BINDINGS)
                if evicted:
                    for uri in list(self._other_bindings):
                        try:
                            ok = await self._register(0, remove=uri)
                        except Exception as exc:
                            ok = 0
                            logger.warning(f"couldn't remove binding {uri}: {exc}")
                        if ok:
                            logger.info(f"Removed another device's registration {uri} — incoming calls reach only us")
                        else:
                            logger.warning(f"Viva did not remove binding {uri}")
                # A refused password: retry slowly, repeated failures can lock the account.
                await asyncio.sleep(30 if evicted else max(20, granted * 0.8) if granted
                                    else 600 if self._reg_refused else 60)
                self._reg_refused = False
        finally:
            ka.cancel()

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
