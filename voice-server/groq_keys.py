"""Spread Groq requests across several API keys.

Groq's free tier allows 8,000 tokens/minute per key per model. One Karishma
turn sends ~2-3k tokens (script + conversation so far), so a single key runs
dry after about three turns of a live call and she'd go silent on a 429.
This transport rotates keys per request and, on a 429, parks that key for the
Retry-After period and replays the request on the next one.

Keys come from GROQ_API_KEYS (comma-separated) or fall back to GROQ_API_KEY.
"""

from __future__ import annotations

import itertools
import json
import os
import re
import time

import httpx
from loguru import logger

# Tried in order when every key is rate-limited on the requested model (chat completions only).
FALLBACK_MODELS = [m.strip() for m in os.getenv("GROQ_FALLBACK_MODELS", "openai/gpt-oss-20b,qwen/qwen3.8-27b").split(",") if m.strip()]


# ---- request size guard ---------------------------------------------------------------------------------------------
# Groq's free tier refuses any single chat request above 8,000 tokens with HTTP 413 ("Request too large ... Limit 8000,
# Requested 8068"). That is not a 429: waiting or changing key does not help, and every model on these accounts has the
# same limit. The twin's prompt and tool list alone were about 5,400 tokens (measured 8 Oct 2026), so a call hit the wall
# after a few minutes, and because a call's context only ever grows, EVERY later turn failed too: the twin said "Sorry, I
# lost that one" five times in a row on 8 Oct 2026 while the transcript of what Krish said was correct.
# So the request is fitted here, at the last point before it leaves: the newest turns stay complete, older turns are
# condensed into a short digest. If Groq still says 413, its own count is used to shrink further and the request is resent.
REQUEST_BUDGET = int(os.getenv("GROQ_REQUEST_BUDGET", "7800"))   # ESTIMATED prompt tokens + max_completion_tokens; the estimate runs about 10% high (7,313 est. = 6,650 real)
DIGEST_CHARS = int(os.getenv("GROQ_DIGEST_CHARS", "1400"))
_LIMIT_RX = re.compile(r"Limit (\d+), Requested (\d+)")


def _text(content) -> str:
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return "" if content is None else str(content)


def est_tokens(text: str) -> int:
    """Pessimistic on purpose. Measured: 17,769 chars of English prompt = 4,550 tokens (3.9 chars a token); Devanagari
    costs several times more per character."""
    plain = sum(1 for ch in text if ord(ch) < 128)
    return int(plain / 3.6 + (len(text) - plain) / 1.5) + 1


def _msg_tokens(m: dict) -> int:
    n = est_tokens(_text(m.get("content"))) + 6
    if m.get("tool_calls"):
        n += est_tokens(json.dumps(m["tool_calls"], ensure_ascii=False))
    return n


def _digest(dropped: list[dict]) -> str:
    lines = []
    for m in dropped:
        role, t = m.get("role"), " ".join(_text(m.get("content")).split())
        if role == "user" and t:
            lines.append("Note: " + t[:160] if t.startswith("[") else "Caller: " + t[:240])
        elif role == "assistant":
            for c in m.get("tool_calls") or []:
                f = c.get("function") or {}
                lines.append(f"You called {f.get('name')}: {str(f.get('arguments'))[:140]}")
            if t:
                lines.append("You: " + t[:160])
        elif role == "tool" and t:
            lines.append("Result: " + t[:110])
    out = "\n".join(lines)
    return "...\n" + out[-DIGEST_CHARS:] if len(out) > DIGEST_CHARS else out


# Call notes (Krish's idea, 8 Oct 2026: "get the pointers from what I say, then put that to Groq"). twin_call keeps running notes
# of the older part of the live call, written by a summariser on local qwen, and hands them over here. When a request is above
# the soft budget, everything before `first_kept` is replaced by those notes, so the model gets pointers plus his newest turns
# word for word, instead of old turns chopped at 240 characters (he usually makes his point at the end). His newest words are
# never summarised before the model answers: in the 09:00 call all of his speech was 474 tokens against 5,389 of fixed prompt.
SOFT_BUDGET = int(os.getenv("GROQ_SOFT_BUDGET", "6600"))
_call_notes: dict | None = None


def set_call_notes(text: str | None, first_kept: str = "") -> None:
    global _call_notes
    _call_notes = {"text": text, "first_kept": first_kept} if text and first_kept else None


def fit_chat_body(body: dict, budget: int, notes: dict | None = None, soft: int | None = None) -> tuple[dict, str | None]:
    """Return (body, note). note is None when the request already fits and was not touched."""
    msgs = body.get("messages")
    if not isinstance(msgs, list) or not msgs or not all(isinstance(m, dict) for m in msgs):
        return body, None
    reserve = int(body.get("max_completion_tokens") or body.get("max_tokens") or 500)
    tools_t = int(len(json.dumps(body["tools"])) / 5.5) if body.get("tools") else 0   # measured: 5,687 chars of tool JSON = 860 tokens
    before = sum(map(_msg_tokens, msgs)) + tools_t + reserve
    if before <= (min(budget, soft) if notes and soft else budget):
        return body, None
    k = 0
    while k < len(msgs) and msgs[k].get("role") in ("system", "developer"):
        k += 1
    head, rest = [dict(m) for m in msgs[:k]], [dict(m) for m in msgs[k:]]
    if not rest:
        return body, None
    # the older part of the call is already written up as notes: use them in place of those turns
    pre, noted = "", 0
    if notes:
        i = max((j for j, m in enumerate(rest) if m.get("role") == "user" and _text(m.get("content")) == notes["first_kept"]), default=0)
        if i > 0:
            pre, noted, rest = notes["text"], i, rest[i:]
    if before <= budget and not pre:   # under the hard limit and no notes that match this request: leave it alone
        return body, None
    room = budget - reserve - tools_t - sum(map(_msg_tokens, head)) - (est_tokens(pre) + 60 if pre else 0)

    def done(kept, dropped, what):
        parts = []
        if pre:
            parts.append("NOTES OF THIS CALL SO FAR (the older part, as pointers; the messages after this prompt are the newest turns, "
                         "complete). Rely on them and stay consistent; do not read them out:\n" + pre)
        if dropped:
            parts.append(("ALSO EARLIER, shortened:\n" if pre else "EARLIER IN THIS CALL (older turns, shortened to fit; the messages after "
                          "this prompt are the newest turns, complete). Stay consistent with it; do not read it out:\n") + _digest(dropped))
        h = head
        if parts:
            if h and isinstance(h[-1].get("content"), str):
                h = h[:-1] + [{**h[-1], "content": h[-1]["content"] + "\n\n" + "\n\n".join(parts)}]
            else:
                h = h + [{"role": "system", "content": "\n\n".join(parts)}]
        after = sum(map(_msg_tokens, h + kept)) + tools_t + reserve
        return {**body, "messages": h + kept}, f"{before} -> {after} est. tokens (budget {budget}); {what}"

    said = f"{noted} older messages replaced by the call notes" if pre else ""
    if sum(map(_msg_tokens, rest)) <= room:
        return done(rest, [], said)

    # 1. old tool results first: only the newest one is still needed in full
    last_tool = max((i for i, m in enumerate(rest) if m.get("role") == "tool"), default=-1)
    for i, m in enumerate(rest):
        if m.get("role") == "tool" and i != last_tool:
            t = _text(m.get("content"))
            if len(t) > 300:
                m["content"] = t[:300] + " ...[shortened]"
    if sum(map(_msg_tokens, rest)) <= room:
        return done(rest, [], "; ".join(x for x in (said, "old tool results shortened") if x))

    # 2. newest turns complete, everything older condensed
    room -= est_tokens("x" * DIGEST_CHARS) + 60
    used, cut = 0, len(rest)
    for i in range(len(rest) - 1, -1, -1):
        t = _msg_tokens(rest[i])
        if used + t > room and cut < len(rest):
            break
        used, cut = used + t, i
    # begin on one of the caller's own turns, never in the middle of a tool exchange (an orphan tool result is a 400)
    nxt = next((i for i in range(cut, len(rest)) if rest[i].get("role") == "user"), None)
    if nxt is None:
        nxt = max((i for i, m in enumerate(rest) if m.get("role") == "user"), default=None)
    if nxt is not None:
        cut = nxt
    else:   # no caller turn at all: at least do not start on a tool result
        while cut < len(rest) - 1 and rest[cut].get("role") == "tool":
            cut += 1
    kept = rest[cut:]
    # 3. one enormous turn or tool result can still be too much: shorten the biggest text until it fits
    for _ in range(40):
        if sum(map(_msg_tokens, kept)) <= room:
            break
        big = max(kept, key=lambda m: len(_text(m.get("content"))))
        t = _text(big.get("content"))
        if len(t) < 400:
            break
        h4 = len(t) // 4
        big["content"] = t[:h4] + " ...[shortened]... " + t[-h4:]
    return done(kept, rest[:cut], "; ".join(x for x in (said, f"{cut} older messages condensed, newest {len(kept)} kept") if x))


def load_keys() -> list[str]:
    keys = [k.strip() for k in os.getenv("GROQ_API_KEYS", "").split(",") if k.strip()]
    if not keys and os.getenv("GROQ_API_KEY"):
        keys = [os.environ["GROQ_API_KEY"]]
    if not keys:
        raise RuntimeError("Set GROQ_API_KEYS (comma-separated) or GROQ_API_KEY")
    return keys


class RotatingKeyTransport(httpx.AsyncBaseTransport):
    def __init__(self, keys: list[str]):
        self._keys = keys
        self._next = itertools.cycle(range(len(keys)))
        self._parked_until = [0.0] * len(keys)
        self._inner = httpx.AsyncHTTPTransport(retries=1)
        self._model_parked: dict[str, list[float]] = {}
        self._fit_scale = 1.0   # lowered when Groq's own token count turns out higher than the estimate

    def _pick(self) -> int:
        now = time.monotonic()
        for _ in range(len(self._keys)):
            i = next(self._next)
            if self._parked_until[i] <= now:
                return i
        # Everything parked: use whichever frees up first.
        return min(range(len(self._keys)), key=lambda i: self._parked_until[i])

    async def _try_keys(self, request: httpx.Request, parked: list[float], label: str) -> httpx.Response:
        response = None
        for _ in range(len(self._keys)):
            now = time.monotonic()
            order = [i for i in range(len(self._keys)) if parked[i] <= now]
            if not order:
                break
            i = order[next(self._next) % len(order)]
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
            if response.status_code != 429:
                return response
            try:
                wait = float(response.headers.get("retry-after", "20"))
            except ValueError:
                wait = 20.0
            parked[i] = time.monotonic() + min(max(wait, 1.0), 120.0)
            await response.aclose()
            logger.warning(f"Groq key #{i + 1} rate-limited on {label}, parked {wait:.0f}s — retrying on the next key")
        return response

    def _fit(self, request: httpx.Request) -> httpx.Request:
        try:
            body = json.loads(request.content)
        except Exception:
            return request
        fitted, note = fit_chat_body(body, int(REQUEST_BUDGET * self._fit_scale), _call_notes, int(SOFT_BUDGET * self._fit_scale))
        if note is None:
            return request
        logger.info(f"Groq request fitted to the size limit: {note}")
        raw = json.dumps(fitted).encode()
        headers = {k: v for k, v in request.headers.items() if k.lower() != "content-length"}
        headers["content-length"] = str(len(raw))
        return httpx.Request(request.method, request.url, headers=headers, content=raw, extensions=request.extensions)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()  # buffer the body (multipart audio too) so it can be replayed
        is_chat = str(request.url.path).endswith("/chat/completions")
        original = request
        if is_chat:
            request = self._fit(original)
        response = await self._send(request, is_chat)
        for _ in range(2):   # the estimate was too low for this text: take Groq's own count, shrink and resend
            if not is_chat or response is None or response.status_code != 413:
                break
            raw = await response.aread()
            await response.aclose()
            m = _LIMIT_RX.search(raw.decode("utf-8", "replace"))
            ratio = int(m.group(1)) / max(int(m.group(2)), 1) if m else 0.85
            self._fit_scale = max(0.4, self._fit_scale * min(ratio, 1.0) * 0.93)
            logger.warning(f"Groq 413 request too large ({m.group(0) if m else 'no count'}); budget scale now {self._fit_scale:.2f}, resending smaller")
            request = self._fit(original)
            response = await self._send(request, is_chat)
        return response

    async def _send(self, request: httpx.Request, is_chat: bool) -> httpx.Response:
        response = None
        # all keys already parked for this model: do not burn seconds on ten more 429s, go straight to the fallback model
        skip_primary = bool(FALLBACK_MODELS) and is_chat and min(self._parked_until) > time.monotonic()
        for _ in range(0 if skip_primary else len(self._keys)):
            i = self._pick()
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
            if response.status_code != 429:
                return response
            try:
                wait = float(response.headers.get("retry-after", "20"))
            except ValueError:
                wait = 20.0
            self._parked_until[i] = time.monotonic() + min(max(wait, 1.0), 120.0)
            await response.aclose()
            logger.warning(f"Groq key #{i + 1} rate-limited, parked {wait:.0f}s — retrying on the next key")
        # Every key is rate-limited for this model. Groq meters per MODEL, so the same keys still have quota on other models:
        # on 7 Oct 2026 the twin said "Sorry, I lost that one" twice and Krish hung up while gpt-oss-120b was drained on all 10 keys.
        if (response is not None or skip_primary) and is_chat and FALLBACK_MODELS:
            try:
                body = json.loads(request.content)
            except Exception:
                body = None
            if body is None:
                if response is None:
                    i = self._pick()
                    request.headers["Authorization"] = f"Bearer {self._keys[i]}"
                    return await self._inner.handle_async_request(request)
                return response
            for model in FALLBACK_MODELS:
                if model == body.get("model"):
                    continue
                b2 = {k: v for k, v in body.items() if k not in ("reasoning_effort", "reasoning_format", "include_reasoning")}
                b2["model"] = model
                raw = json.dumps(b2).encode()
                headers = {k: v for k, v in request.headers.items() if k.lower() not in ("content-length", "authorization")}
                headers["content-length"] = str(len(raw))
                req2 = httpx.Request(request.method, request.url, headers=headers, content=raw)
                parked = self._model_parked.setdefault(model, [0.0] * len(self._keys))
                r2 = await self._try_keys(req2, parked, model)
                if r2 is not None and r2.status_code < 400:
                    logger.warning(f"Groq: primary model rate-limited on all keys; answered with fallback model {model} (status {r2.status_code})")
                    return r2
                if r2 is not None:
                    await r2.aclose()
        if response is None:   # skipped the primary and every fallback was limited too: one last try on the primary
            i = self._pick()
            request.headers["Authorization"] = f"Bearer {self._keys[i]}"
            response = await self._inner.handle_async_request(request)
        return response

    async def aclose(self) -> None:
        await self._inner.aclose()


_client: httpx.AsyncClient | None = None


def groq_http_client() -> httpx.AsyncClient:
    """One shared client for all Groq traffic (LLM, STT, report, coverage check)."""
    global _client
    if _client is None:
        _client = httpx.AsyncClient(
            transport=RotatingKeyTransport(load_keys()),
            timeout=httpx.Timeout(30.0, connect=5.0),
        )
    return _client
