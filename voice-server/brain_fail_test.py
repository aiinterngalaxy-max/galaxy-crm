"""Failure paths of the Haiku brain: (1) CLI cannot start -> Groq answers; (2) Krish interrupts mid-reply -> next turn still correct.
Run:  .venv-native\\Scripts\\python.exe brain_fail_test.py
"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
os.environ.setdefault("TWIN_DRYRUN", "1")
from dotenv import load_dotenv                           # noqa: E402
load_dotenv(HERE / ".env")
import claude_cli_brain as cb                            # noqa: E402
import twin_call as tc                                   # noqa: E402
from groq_keys import load_keys                          # noqa: E402
from pipecat.services.groq.llm import GroqLLMService    # noqa: E402


from pipecat.adapters.schemas.tools_schema import ToolsSchema   # noqa: E402
from pipecat.processors.aggregators.llm_context import LLMContext  # noqa: E402


class Ctx(LLMContext):
    """Real Pipecat context (the Groq fallback needs the full API); .m is its message list."""

    def __init__(self):
        super().__init__(tools=ToolsSchema(standard_tools=tc.TOOLS))

    @property
    def m(self):
        return self._messages


def make():
    system = json.load(open(HERE / "data" / "twin_context.json", encoding="utf-8"))["system"]
    return cb.ClaudeCliLLMService(api_key=load_keys()[0], brain_tools=tc.TOOLS,
                                  settings=GroqLLMService.Settings(model="openai/gpt-oss-120b", system_instruction=system,
                                                                   max_completion_tokens=300, reasoning_effort="low"))


async def collect(svc, ctx, stop_after_chars=None):
    text = ""
    stream = await svc.get_chat_completions(ctx)
    try:
        async for ch in stream:
            if ch.choices and ch.choices[0].delta and ch.choices[0].delta.content:
                text += ch.choices[0].delta.content
                if stop_after_chars and len(text) >= stop_after_chars:
                    break
    finally:
        if hasattr(stream, "aclose"):
            await stream.aclose()
    return text


async def main():
    print("=== 1. CLI cannot start -> Groq fallback")
    good = cb.CLAUDE_EXE
    cb.CLAUDE_EXE = r"C:\does\not\exist\claude.exe"
    svc = make()
    ctx = Ctx()
    ctx.m.append({"role": "user", "content": "Say hello in five words."})
    t = time.monotonic()
    out = await collect(svc, ctx)
    print(f"   reply from Groq fallback: {out.strip()!r} ({round(time.monotonic() - t, 1)} s), fallback turns {svc._groq_turns}")
    await svc._close()
    cb.CLAUDE_EXE = good

    print("=== 2. interruption mid-reply, then a new question")
    svc = make()
    await svc.warm()
    ctx = Ctx()
    ctx.m.append({"role": "user", "content": "Explain in detail, in at least six sentences, how you would plan a week of Instagram reels for Galaxy."})
    part = await collect(svc, ctx, stop_after_chars=60)
    print(f"   heard before interrupt: {part.strip()!r}")
    ctx.m.append({"role": "assistant", "content": part})
    ctx.m.append({"role": "user", "content": "Stop. What is two plus two?"})
    t = time.monotonic()
    out = await collect(svc, ctx)
    print(f"   after interrupt: {out.strip()!r} ({round(time.monotonic() - t, 1)} s)")
    print("   ledger:", json.dumps({k: v for k, v in svc.ledger().items() if k in ('turns', 'groq_fallback_turns', 'first_word_s_median', 'first_word_s_max')}))
    await svc._close()


asyncio.run(main())
