"""Offline test of the Haiku brain (claude_cli_brain.py): scripted Krish, real system prompt, real tool list, real CLI session.
Run:  .venv-native\\Scripts\\python.exe brain_test.py            (no phone, no HQ, no Groq needed unless Haiku fails)
Prints each reply, tool call, first-word latency and the call ledger. Tool results are canned; nothing is sent anywhere.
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

import twin_call as tc                                   # noqa: E402
from claude_cli_brain import ClaudeCliLLMService         # noqa: E402
from groq_keys import load_keys                          # noqa: E402
from pipecat.services.groq.llm import GroqLLMService    # noqa: E402


class Ctx:
    def __init__(self):
        self.m = []

    def get_messages(self):
        return self.m


HELD = {"ok": False, "error": "NOT SENT YET. Phone lines garble speech, so first read the task back to Krish in one or two short "
                              "sentences, in your own clear words, with the key details. Then ask 'Shall I send it?' and WAIT."}
SENT = {"ok": True, "result": "Tasked the EarthSay CFO."}


async def say(svc, ctx, text, tool_result=None):
    ctx.m.append({"role": "user", "content": tc.fix_transcript(text)})
    return await run(svc, ctx, tool_result)


async def run(svc, ctx, tool_result=None, depth=0):
    t0 = time.monotonic()
    first = None
    text = ""
    call = None
    stream = await svc.get_chat_completions(ctx)
    async for ch in stream:
        if not ch.choices:
            continue
        d = ch.choices[0].delta
        if d and d.content:
            if first is None:
                first = time.monotonic() - t0
            text += d.content
        if d and d.tool_calls:
            tcall = d.tool_calls[0]
            call = (tcall.id, tcall.function.name, tcall.function.arguments)
    total = time.monotonic() - t0
    print(f"   twin: {text.strip()!r}")
    print(f"   first word {first and round(first, 2)} s, total {round(total, 2)} s")
    if call:
        print(f"   TOOL -> {call[1]} {call[2]}")
        ctx.m.append({"role": "assistant", "content": None, "tool_calls": [{"id": call[0], "type": "function", "function": {"name": call[1], "arguments": call[2]}}]})
        res = tool_result if (tool_result and depth == 0) else {"ok": True, "result": "(canned result)"}
        ctx.m.append({"role": "tool", "tool_call_id": call[0], "content": json.dumps(res)})
        if depth < 2:
            return await run(svc, ctx, None, depth + 1)
    else:
        ctx.m.append({"role": "assistant", "content": text})
    return text


async def main():
    system = json.load(open(HERE / "data" / "twin_context.json", encoding="utf-8"))["system"]
    svc = ClaudeCliLLMService(api_key=load_keys()[0], brain_tools=tc.TOOLS,
                              settings=GroqLLMService.Settings(model="openai/gpt-oss-120b", system_instruction=system, temperature=0.5,
                                                               max_completion_tokens=500, reasoning_effort="low"))
    t = time.monotonic()
    await svc.warm()
    print(f"warm-up {round(time.monotonic() - t, 1)} s")
    ctx = Ctx()
    script = [
        ("Hello, are you there?", None),
        ("Tell the earth say CFO that a 6 stone per day contract is signed for November.", HELD),
        ("Yeah, you can send it.", SENT),
        ("What was the amount I said for the first instalment of the ads?", None),
        ("Add a to-do for Zaavan to call Mr Pradhan tomorrow morning.", None),
        ("It is Z A A V A N.", None),
    ]
    for u, tool_res in script:
        print(f"\nKrish: {u}")
        await say(svc, ctx, u, tool_res)
    print("\nLEDGER", json.dumps(svc.ledger(), indent=1))
    await svc._close()


asyncio.run(main())
