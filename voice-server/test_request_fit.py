"""Unit test for the request size guard. Run where groq_keys.py imports (inside the voice container):
   python test_fit.py <dir with groq_keys.py> <twin_call.py dir for the regex test>"""
import asyncio
import json
import re
import sys

sys.path.insert(0, sys.argv[1])
import httpx
import groq_keys as g

fails = []


def check(name, ok, extra=""):
    print(("PASS " if ok else "FAIL ") + name + (" | " + str(extra) if extra else ""))
    if not ok:
        fails.append(name)


SYSTEM = "You are the twin. " + "rule " * 2600          # ~13k chars
TOOLS = [{"type": "function", "function": {"name": f"tool{i}", "description": "d" * 200, "parameters": {"type": "object", "properties": {}}}} for i in range(18)]


def convo(n):
    m = [{"role": "system", "content": SYSTEM}]
    for i in range(n):
        m.append({"role": "user", "content": f"Krish turn {i}: " + "I want the funnel ready and the budget is five thousand rupees. " * 6})
        if i % 3 == 1:
            cid = f"call_{i}"
            m.append({"role": "assistant", "content": None, "tool_calls": [{"id": cid, "type": "function", "function": {"name": "chief_task", "arguments": json.dumps({"task": f"task {i} " + "detail " * 30})}}]})
            m.append({"role": "tool", "tool_call_id": cid, "content": "NOT SENT YET. " + "result text " * 200})
        m.append({"role": "assistant", "content": f"Twin reply {i}. " + "Okay. I will do that. " * 5})
    m.append({"role": "user", "content": "LAST WORDS: you can send the task to the CMO."})
    return m


def valid(msgs):
    """No orphan tool results, system first, last message intact."""
    open_ids = set()
    for i, m in enumerate(msgs):
        if m["role"] == "system" and i > 0 and msgs[i - 1]["role"] != "system":
            return "system message in the middle"
        if m["role"] == "assistant":
            open_ids |= {c["id"] for c in m.get("tool_calls") or []}
        if m["role"] == "tool" and m["tool_call_id"] not in open_ids:
            return f"orphan tool result at {i}"
    return ""


# 1. small request untouched
b = {"model": "m", "messages": convo(1), "tools": TOOLS, "max_completion_tokens": 500}
out, note = g.fit_chat_body(b, 7400)
check("small request untouched", note is None and out is b)

# 2. long calls always fit, stay valid, keep the newest words and a digest of the old ones
for n in (8, 20, 60, 200):
    b = {"model": "m", "messages": convo(n), "tools": TOOLS, "max_completion_tokens": 500}
    out, note = g.fit_chat_body(b, 7400)
    ms = out["messages"]
    est = sum(map(g._msg_tokens, ms)) + int(len(json.dumps(TOOLS)) / 5.5) + 500
    check(f"{n} turns fits the budget", est <= 7400, note)
    check(f"{n} turns valid message order", valid(ms) == "", valid(ms))
    check(f"{n} turns keeps the last words", ms[-1]["content"].startswith("LAST WORDS"))
    check(f"{n} turns first kept turn is the caller", ms[1]["role"] == "user", ms[1]["role"])
    check(f"{n} turns digest present", "EARLIER IN THIS CALL" in ms[0]["content"] and "Caller: Krish turn" in ms[0]["content"])
    check(f"{n} turns original not mutated", len(b["messages"]) > len(ms) and "EARLIER" not in b["messages"][0]["content"])

# 3. one giant tool result right at the end (cabin_enter) with no later user turn
m = convo(3)
m.append({"role": "assistant", "content": None, "tool_calls": [{"id": "big", "type": "function", "function": {"name": "cabin_enter", "arguments": "{}"}}]})
m.append({"role": "tool", "tool_call_id": "big", "content": "chief line. " * 3000})
out, note = g.fit_chat_body({"model": "m", "messages": m, "tools": TOOLS, "max_completion_tokens": 500}, 7400)
ms = out["messages"]
est = sum(map(g._msg_tokens, ms)) + int(len(json.dumps(TOOLS)) / 5.5) + 500
check("giant tool result fits", est <= 7400, note)
check("giant tool result valid order", valid(ms) == "", valid(ms))
check("giant tool result keeps the question before it", any(x["role"] == "user" and x["content"].startswith("LAST WORDS") for x in ms))

# 4. Hindi counts heavier than English
check("Devanagari estimated heavier", g.est_tokens("नमस्ते " * 100) > g.est_tokens("namaste " * 100))


# 5. transport: an oversize request is fitted before sending; a 413 makes it shrink and resend
class Fake(httpx.AsyncBaseTransport):
    def __init__(self, first_413):
        self.sizes, self.first_413 = [], first_413

    async def handle_async_request(self, request):
        body = json.loads(request.content)
        self.sizes.append(len(request.content))
        assert int(request.headers["content-length"]) == len(request.content)
        if self.first_413 and len(self.sizes) == 1:
            return httpx.Response(413, json={"error": {"message": "Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 9000, please reduce"}})
        return httpx.Response(200, json={"n": len(body["messages"])})


async def transport_test(first_413):
    t = g.RotatingKeyTransport(["k1", "k2"])
    t._inner = Fake(first_413)
    async with httpx.AsyncClient(transport=t) as c:
        raw = {"model": "m", "messages": convo(60), "tools": TOOLS, "max_completion_tokens": 500}
        r = await c.post("https://api.groq.com/openai/v1/chat/completions", json=raw)
        return r, t, len(json.dumps(raw))


r, t, rawlen = asyncio.run(transport_test(False))
check("transport sends a fitted body", r.status_code == 200 and t._inner.sizes[0] < rawlen * 0.5, (t._inner.sizes, rawlen))
r, t, rawlen = asyncio.run(transport_test(True))
check("transport recovers from 413", r.status_code == 200 and len(t._inner.sizes) == 2 and t._inner.sizes[1] < t._inner.sizes[0], t._inner.sizes)
check("transport learns a smaller scale", t._fit_scale < 0.9, t._fit_scale)

# 6. read-back confirmation words (regexes read from twin_call.py without importing pipecat)
src = open(sys.argv[2] + "/twin_call.py", encoding="utf-8").read()
ns = {"re": re}
exec(src[src.index("YES = re.compile"):src.index("DRYRUN_WRITES")], ns)
ok = lambda s: bool(len(s.split()) <= ns["YES_MAX_WORDS"] and ns["YES"].search(s) and not ns["NO"].search(s))
for s, want in [("You're on. Yeah, you can send a task and also direct to open the discrimination policy.", True),
                ("You can send the task.", True), ("You can send the task to the CMO.", True), ("Yes, please send it.", True),
                ("Haan bhej do", True), ("Go ahead", True), ("Yeah", True),
                ("Not... Not 25,000. I'm just going to add 5,000 rupees first. That is what I said. Not 25,000.", False),
                ("Yeah but make it five thousand", False), ("No, let's talk to other chiefs in the Galaxy cabin.", False),
                ("Wait, change the number", False), ("End of.", False), ("maybe next week", False)]:
    check(f"confirm {s[:48]!r} -> {want}", ok(s) == want)

print("\nRESULT:", "ALL PASS" if not fails else f"{len(fails)} FAILED: {fails}")
sys.exit(1 if fails else 0)
