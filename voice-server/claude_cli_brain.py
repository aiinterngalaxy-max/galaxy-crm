"""Haiku brain for the phone twin, driven through the unmodified `claude` CLI (13 Oct 2026).

Why: the Groq free tier refuses requests above 8,000 tokens per minute, so the twin only ever saw the last ~10 exchanges and gave
dumb answers. One warm Claude Code session per call (Haiku, effort low) has the whole call in memory and follows instructions
better. Same route as the Telegram bridge and galaxy-pool: the CLI binary on this PC, the owner's own account.

Shape: a drop-in for RotatingGroqLLMService. Pipecat only needs `get_chat_completions(context)` to return an async stream of
OpenAI-style chunks, so every guard in twin_call.py (read-back gate, goodbye check, repeat-call limit) keeps working untouched.

Tools: the CLI session runs with no tools of its own. The model asks for one by writing a single line
    <<CALL tool_name {"arg": "value"}>>
which this module turns into a normal function call; Pipecat runs twin_call.tool() and sends the result back as the next turn.

Fallback: any failure before the first spoken word hands the same context to Groq, so the call never says "I lost that".
Ledger: tokens, API-equivalent cost and first-word latency per turn go to data/claude_brain_ledger.jsonl at hang-up.
Switch: TWIN_BRAIN=claude-cli (default stays groq).
"""
import asyncio
import json
import os
import re
import shutil
import tempfile
import time
import uuid
from pathlib import Path

from dotenv import dotenv_values
from loguru import logger
from openai.types.chat import ChatCompletionChunk

from bot import RotatingGroqLLMService

CLAUDE_EXE = os.getenv("TWIN_CLAUDE_EXE") or r"E:\devtools\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
ENV_FILES = [p for p in os.getenv(
    "TWIN_CLAUDE_ENV_FILES",
    r"C:\Users\Welcome\OneDrive\Desktop\Claude repo\Galaxy Home Automation CEO\galaxy-bot-server\.env;"
    r"C:\Users\Welcome\OneDrive\Desktop\Claude repo\Galaxy Home Automation CEO\galaxy-claude-bridge\.env").split(";") if p]
ACCOUNTS = [a.strip() for a in os.getenv("TWIN_CLAUDE_ACCOUNTS", "3,2,1").split(",") if a.strip()]   # 3 = Galaxy LLP first
ACCOUNT_NAMES = {"1": "shahkrish2003", "2": "galaxy.homeauto", "3": "Galaxy LLP"}
MODEL = os.getenv("TWIN_CLAUDE_MODEL", "haiku")
EFFORT = os.getenv("TWIN_CLAUDE_EFFORT", "low")
FIRST_WORD_TIMEOUT = float(os.getenv("TWIN_CLAUDE_FIRST_WORD_S", "14"))
TURN_TIMEOUT = float(os.getenv("TWIN_CLAUDE_TURN_S", "60"))
COOLOFF_S = float(os.getenv("TWIN_CLAUDE_COOLOFF_S", "1200"))
LEDGER = Path(__file__).parent / "data" / "claude_brain_ledger.jsonl"

PROTOCOL = """\

HOW THIS PHONE LINE WORKS (read carefully, these rules beat everything above)
- You are the brain of the voice twin on a LIVE phone call. Everything you write is SPOKEN aloud. One to three short sentences, plain
  words, no lists, no markdown, no emojis. Read out chief questions one at a time unless he asks for all.
- What you receive as Krish's words is a phone speech-to-text transcript (8 kHz line, Indian English, sometimes Hindi) and is often
  slightly wrong. Repair it silently using what you know (names, businesses, places, numbers, the call so far). If a word that matters
  (a person, product, amount, number, place, date) is unclear: do NOT guess. If it is a short name or code (up to 5 letters) ask him to
  spell it. Otherwise say what you think you heard and ask "did you say X?". Never invent an amount, a number or a name he did not say.
- Never write Krish's side of the conversation. Ask one question, then stop and wait for him.
- To use a tool, write exactly one line and nothing else in that reply:
  <<CALL tool_name {"arg": "value"}>>
  The system itself says a short "one second" line, so say nothing before the line. After it you receive a message starting with
  "TOOL RESULT (tool_name):". Then answer him in speech. If a tool tells you something was NOT sent, follow its instruction.
- Messages that start with "[" are notes from the system, not Krish speaking. Follow them, and tell him in your own words.
- Tools you may call:
{tools}
"""

_MARK = "<<CALL"
_ANSWER_FOR_HIM = re.compile(r"\?\s*(?:yes|yeah|yep|okay|ok|sure|no)\b[,.!]", re.I)


def _read_tokens() -> dict:
    vals = {}
    for p in ENV_FILES:
        try:
            vals.update({k: v for k, v in dotenv_values(p).items() if v})
        except Exception:
            pass
    out = {}
    for a in ACCOUNTS:
        v = vals.get("CLAUDE_CODE_OAUTH_TOKEN" if a == "1" else f"CLAUDE_CODE_OAUTH_TOKEN_{a}")
        if v:
            out[a] = v
    return out


def _tools_text(tools) -> str:
    lines = []
    for t in tools or []:
        props = getattr(t, "properties", None) or {}
        args = ", ".join(f"{k}: {(v.get('description') or v.get('type') or '')[:70]}" if isinstance(v, dict) else k for k, v in props.items())
        lines.append(f"  - {t.name}({args}): {(t.description or '')[:160]}")
    return "\n".join(lines) or "  (none)"


class _Session:
    """One warm `claude -p` process: stream-json in, stream-json out, one conversation."""

    def __init__(self, account: str, token: str, system_text: str):
        self.account = account
        self.label = ACCOUNT_NAMES.get(account, account)
        self._token = token
        self._system = system_text
        self.proc = None
        self._dir = Path(tempfile.mkdtemp(prefix="twinbrain_"))
        self._drain = None
        self.turns = []     # [{first_word_s, total_s, in, out, cache_read, cache_write, cost}]

    async def start(self):
        sys_file = self._dir / "system.txt"
        sys_file.write_text(self._system, encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if not k.startswith("CLAUDE_CODE_OAUTH") and k != "ANTHROPIC_API_KEY"}
        env["CLAUDE_CODE_OAUTH_TOKEN"] = self._token
        env["CLAUDE_CONFIG_DIR"] = str(self._dir / "cfg")
        cmd = [CLAUDE_EXE, "-p", "--model", MODEL, "--effort", EFFORT, "--input-format", "stream-json", "--output-format", "stream-json",
               "--verbose", "--include-partial-messages", "--no-session-persistence", "--tools", "", "--setting-sources", "",
               "--exclude-dynamic-system-prompt-sections", "--disable-slash-commands", "--strict-mcp-config",
               "--system-prompt-file", str(sys_file)]
        self.proc = await asyncio.create_subprocess_exec(*cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                         stderr=asyncio.subprocess.DEVNULL, cwd=str(self._dir), env=env, limit=16 * 1024 * 1024)

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def settle(self):
        """Wait out a turn that was abandoned (Krish interrupted) so its events do not leak into the next one."""
        if self._drain is not None:
            try:
                await asyncio.wait_for(self._drain, 20)
            except Exception:
                pass
            self._drain = None

    async def turn(self, text: str):
        """Async generator: yields ('text', str) pieces, then ('result', event). Abandoning it drains in the background."""
        await self.settle()
        t0 = time.monotonic()
        msg = json.dumps({"type": "user", "message": {"role": "user", "content": text}}, ensure_ascii=False)
        self.proc.stdin.write((msg + "\n").encode("utf-8"))
        await self.proc.stdin.drain()
        first = None
        finished = False
        try:
            while True:
                limit = FIRST_WORD_TIMEOUT if first is None else TURN_TIMEOUT
                line = await asyncio.wait_for(self.proc.stdout.readline(), limit)
                if not line:
                    raise EOFError("claude process ended")
                try:
                    ev = json.loads(line)
                except Exception:
                    continue
                kind = ev.get("type")
                if kind == "stream_event":
                    e = ev.get("event") or {}
                    d = e.get("delta") or {}
                    if e.get("type") == "content_block_delta" and d.get("type") == "text_delta" and d.get("text"):
                        if first is None:
                            first = time.monotonic() - t0
                        yield ("text", d["text"])
                elif kind == "result":
                    finished = True
                    u = ev.get("usage") or {}
                    self.turns.append({"first_word_s": round(first or -1, 2), "total_s": round(time.monotonic() - t0, 2),
                                       "in": u.get("input_tokens", 0), "out": u.get("output_tokens", 0),
                                       "cache_read": u.get("cache_read_input_tokens", 0), "cache_write": u.get("cache_creation_input_tokens", 0),
                                       "cost_usd": ev.get("total_cost_usd"), "error": bool(ev.get("is_error"))})
                    yield ("result", ev)
                    return
        finally:
            if not finished and self.alive:   # abandoned mid-turn: ask the CLI to stop, then drain to its result in the background
                try:
                    ctl = {"type": "control_request", "request_id": uuid.uuid4().hex[:8], "request": {"subtype": "interrupt"}}
                    self.proc.stdin.write((json.dumps(ctl) + "\n").encode())
                except Exception:
                    pass
                self._drain = asyncio.create_task(self._drain_to_result())

    async def _drain_to_result(self):
        try:
            while True:
                line = await asyncio.wait_for(self.proc.stdout.readline(), 20)
                if not line:
                    return
                try:
                    if json.loads(line).get("type") == "result":
                        return
                except Exception:
                    continue
        except Exception:
            return

    async def close(self):
        if self.proc is not None and self.alive:
            try:
                self.proc.stdin.close()
            except Exception:
                pass
            try:
                self.proc.terminate()
                await asyncio.wait_for(self.proc.wait(), 5)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        shutil.rmtree(self._dir, ignore_errors=True)


class _Filter:
    """Streams reply text to the voice while catching one `<<CALL name {...}>>` line and the 'answers for Krish' slip."""

    def __init__(self):
        self.pending = ""
        self.call_buf = None
        self.call = None
        self.dropped = False
        self.spoken = ""

    def feed(self, piece: str) -> str:
        if self.dropped:
            return ""
        if self.call_buf is not None:
            self.call_buf += piece
            return ""
        self.pending += piece
        i = self.pending.find(_MARK)
        if i >= 0:
            out, self.call_buf = self.pending[:i], self.pending[i:]
            self.pending = ""
            return self._guard(out)
        # hold back anything that could be the start of the marker, and 12 chars after a '?' to catch "? Yes, please send it."
        keep = 0
        for n in range(min(len(_MARK) - 1, len(self.pending)), 0, -1):
            if _MARK.startswith(self.pending[-n:]):
                keep = n
                break
        q = self.pending.rfind("?")
        if q >= 0 and len(self.pending) - q <= 12:
            keep = max(keep, len(self.pending) - q)
        out = self.pending[:len(self.pending) - keep] if keep else self.pending
        self.pending = self.pending[len(self.pending) - keep:] if keep else ""
        return self._guard(out)

    def _guard(self, out: str) -> str:
        if not out:
            return ""
        joined = self.spoken + out
        m = _ANSWER_FOR_HIM.search(joined[max(0, len(self.spoken) - 2):])
        if m:
            cut = max(0, len(self.spoken) - 2) + m.start() + 1
            self.dropped = True
            out = joined[len(self.spoken):cut]
            logger.warning("Brain: dropped a reply that answered for Krish after its own question")
        self.spoken += out
        return out

    def finish(self) -> str:
        tail = ""
        if self.call_buf is None and not self.dropped:
            tail = self._guard(self.pending)
        self.pending = ""
        if self.call_buf is not None:
            m = re.search(r"<<CALL\s+([A-Za-z_][\w]*)\s*(\{.*\})?\s*>>", self.call_buf, re.S)
            if m:
                self.call = (m.group(1), m.group(2) or "{}")
        return tail


class ClaudeCliLLMService(RotatingGroqLLMService):
    """Drop-in for RotatingGroqLLMService whose answers come from a warm Haiku CLI session; Groq is the automatic fallback."""

    def __init__(self, *, brain_tools=None, **kw):
        super().__init__(**kw)
        self._brain_tools = list(brain_tools or [])
        self._sess = None
        self._starting = None
        self._bad = {}          # account -> monotonic time until which it is skipped
        self._sent = 0          # user/tool messages already given to the session
        self._names = {}        # tool_call_id -> tool name
        self._call_id = uuid.uuid4().hex[:10]
        self._groq_turns = 0
        self._closed = False

    # ---- session management
    def _system_text(self) -> str:
        base = ""
        try:
            base = self._settings.system_instruction or ""
        except Exception:
            pass
        return base + PROTOCOL.replace("{tools}", _tools_text(self._brain_tools))

    async def _start_session(self):
        tokens = _read_tokens()
        last = None
        for a in ACCOUNTS:
            if a not in tokens or self._bad.get(a, 0) > time.monotonic():
                continue
            s = _Session(a, tokens[a], self._system_text())
            try:
                await s.start()
                got = ""
                async for kind, val in s.turn("[system] Line is ready. Reply with the single word: ready"):
                    if kind == "text":
                        got += val
                    elif kind == "result" and val.get("is_error"):
                        raise RuntimeError(str(val.get("result"))[:120])
                if not got.strip():
                    raise RuntimeError("empty warm-up reply")
                logger.info(f"Brain: Haiku session ready on account {s.label} (warm-up {s.turns[-1]['total_s']} s)")
                self._sess = s
                return s
            except Exception as exc:
                last = exc
                self._bad[a] = time.monotonic() + COOLOFF_S
                logger.warning(f"Brain: account {a} ({ACCOUNT_NAMES.get(a)}) failed to start: {exc}")
                await s.close()
        raise RuntimeError(f"no Claude account could start a session: {last}")

    async def warm(self):
        """Call from the moment the call is answered, so the session is ready by the time the passphrase has been said."""
        if self._sess is None and self._starting is None and not self._closed:
            self._starting = asyncio.create_task(self._start_session())
            try:
                await self._starting
            except Exception as exc:
                logger.warning(f"Brain: warm-up failed, Groq will answer: {exc}")

    async def _ensure(self):
        if self._sess is not None and self._sess.alive:
            return self._sess
        if self._starting is None or self._starting.done():
            self._sess = None
            self._starting = asyncio.create_task(self._start_session())
        return await self._starting

    # ---- context -> text for the session
    def _fresh_text(self, context) -> str:
        msgs = [m for m in context.get_messages() if isinstance(m, dict) and m.get("role") in ("user", "tool")]
        fresh = msgs[self._sent:]
        self._sent = len(msgs)
        parts = []
        for m in fresh:
            c = m.get("content")
            if isinstance(c, list):
                c = " ".join(p.get("text", "") for p in c if isinstance(p, dict))
            c = str(c or "").strip()
            if m["role"] == "tool":
                parts.append(f"TOOL RESULT ({self._names.get(m.get('tool_call_id'), 'tool')}): {c}")
            elif c:
                parts.append(c)
        return "\n".join(parts) or "[system] continue"

    def _chunk(self, content=None, tool=None, finish=None, usage=None):
        d = {"id": "cli-" + self._call_id, "object": "chat.completion.chunk", "created": int(time.time()), "model": f"claude-{MODEL}-cli"}
        if usage is not None:
            d["choices"] = []
            d["usage"] = usage
        else:
            delta = {}
            if content is not None:
                delta["content"] = content
            if tool is not None:
                delta["tool_calls"] = [{"index": 0, "id": tool[0], "type": "function", "function": {"name": tool[1], "arguments": tool[2]}}]
            d["choices"] = [{"index": 0, "delta": delta, "finish_reason": finish}]
        return ChatCompletionChunk.model_validate(d)

    # ---- the one method Pipecat calls
    async def get_chat_completions(self, context):
        if self._closed:
            return await super().get_chat_completions(context)
        return self._stream(context)

    async def _stream(self, context):
        text = self._fresh_text(context)
        spoke = False
        gen = None
        try:
            sess = await self._ensure()
            flt = _Filter()
            result = None
            gen = sess.turn(text)
            async for kind, val in gen:
                if kind == "text":
                    out = flt.feed(val)
                    if out:
                        spoke = True
                        yield self._chunk(content=out)
                else:
                    result = val
            tail = flt.finish()
            if tail:
                spoke = True
                yield self._chunk(content=tail)
            if result is not None and result.get("is_error") and not spoke and flt.call is None:
                raise RuntimeError(str(result.get("result"))[:160])
            u = (result or {}).get("usage") or {}
            if flt.call is not None:
                name, args = flt.call
                cid = "call_" + uuid.uuid4().hex[:12]
                self._names[cid] = name
                yield self._chunk(tool=(cid, name, args), finish=None)
                yield self._chunk(content=None, finish="tool_calls")
            else:
                yield self._chunk(content=None, finish="stop")
            pt = u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
            yield self._chunk(usage={"prompt_tokens": pt, "completion_tokens": u.get("output_tokens", 0),
                                     "total_tokens": pt + u.get("output_tokens", 0)})
        except (asyncio.CancelledError, GeneratorExit):
            raise
        except Exception as exc:
            if spoke:
                logger.warning(f"Brain: Haiku stream broke after speaking ({exc}); ending that reply")
                yield self._chunk(content=None, finish="stop")
                return
            self._groq_turns += 1
            logger.warning(f"Brain: Haiku failed before speaking ({exc}); this turn goes to Groq")
            if self._sess is not None and not self._sess.alive:
                self._sess = None
            stream = await super().get_chat_completions(context)
            async for ch in stream:
                yield ch
        finally:
            if gen is not None:
                try:
                    await gen.aclose()   # an interrupted turn stops the CLI and drains it before the next one
                except Exception:
                    pass

    # ---- ledger
    def ledger(self) -> dict:
        s = self._sess
        turns = s.turns if s else []
        n = len(turns)
        fw = sorted(t["first_word_s"] for t in turns if t["first_word_s"] >= 0)
        return {"call": self._call_id, "account": s.label if s else None, "model": MODEL, "effort": EFFORT, "turns": n,
                "groq_fallback_turns": self._groq_turns,
                "tokens_in": sum(t["in"] for t in turns), "tokens_cache_read": sum(t["cache_read"] for t in turns),
                "tokens_cache_write": sum(t["cache_write"] for t in turns), "tokens_out": sum(t["out"] for t in turns),
                "api_equivalent_usd": round(max((t["cost_usd"] or 0) for t in turns), 4) if turns else 0,
                "first_word_s_median": fw[len(fw) // 2] if fw else None, "first_word_s_max": fw[-1] if fw else None,
                "at": time.strftime("%Y-%m-%d %H:%M:%S")}

    async def _close(self):
        if self._closed:
            return
        self._closed = True
        try:
            led = self.ledger()
            LEDGER.parent.mkdir(parents=True, exist_ok=True)
            with LEDGER.open("a", encoding="utf-8") as f:
                f.write(json.dumps(led, ensure_ascii=False) + "\n")
            logger.info(f"Brain ledger: {json.dumps(led, ensure_ascii=False)}")
        except Exception as exc:
            logger.warning(f"Brain: could not write ledger: {exc}")
        if self._sess is not None:
            await self._sess.close()

    async def stop(self, frame):
        await self._close()
        await super().stop(frame)

    async def cancel(self, frame):
        await self._close()
        await super().cancel(frame)
