# Shared AI slot pool — use it by default for list-shaped work

Added 2026-09-06. This repo does not own the pool; it is a pointer so nobody re-solves it here.

## The rule

**If the work is a LIST of same-shaped items, send it to the shared pool, not to Claude.** Drafting
8 follow-ups, scoring 12 leads, classifying 40 rows, writing 3 variants for each of 6 items — pool
work. The tell: if you would otherwise write "and now the next one" seven times, it is a pool job.

Nine provider slots (2 Claude accounts, 6 independent Groq accounts, 1 local qwen) run
concurrently, one worker pinned per credential. Measured: 9 briefs across 9 slots in 9.48s against
23.76s sequential.

Why it matters in money, measured: one headless Claude turn costs about **$0.34**, because each
re-creates ~44,000 tokens of cached context before doing any work. The same brief on a Groq slot
costs **$0.00**, and the six accounts carry 6,000 requests a day between them. Keep Claude for
judgement, verification, anything client-facing, and anything that must read the repo.

## Call it — from anywhere, no Python needed (added 2026-09-20)

`galaxy-pool` is a command on PATH on this PC. Run it from this repo's directory as-is:

```
galaxy-pool status                                          # 9 slots + job counts
galaxy-pool tokens                                          # remaining per account
galaxy-pool run -s "shared instruction" -b "brief 1" -b "brief 2" -b "brief 3"
galaxy-pool run -s "..." -f briefs.txt                      # blank-line-separated briefs
galaxy-pool run -s "..." -f briefs.json --json -o out.json  # for scripts
```

Why this was added: the pool sat idle 13 days with 5,990 free requests/day unused, because the only
entry point was a Python `sys.path.insert` into another repo — unusable from a docs-only repo and
invisible to a Claude session that never opens this file. Now it is one command, and the global
`galaxy-pool` skill + `~/.claude/CLAUDE.md` tell every Claude session to reach for it. On a second
PC: clone the CEO repo to the same relative path and copy `~/bin/galaxy-pool*` from PC1.

Python callers (when you are already in Python) still work:

```python
import sys
sys.path.insert(0, r"C:\Users\Welcome\OneDrive\Desktop\Claude repo\Galaxy Home Automation CEO\galaxy-bot-server")
import store          # loads the shared .env — keys live there, never copy them into this repo
import pool

out = pool.run_pool(briefs=[...], system_prompt="shared instruction", want="fast")
for r in out["results"]:
    print(r["seq"], r["slot"], r["status"], r["verified"], r["result"])
```

Or from Telegram: `/pool a || b || c`, `/pool status`, `/tokens`.

## Three rules that are not optional

1. **Every brief must be self-contained.** A pool model cannot read your files, open a sheet or see
   the conversation. Read the real data in your own code and paste the actual figures in — the
   model supplies wording, never a number. Given a gap it will invent one, confidently.
2. **Groq/qwen output is UNVERIFIED** (`verified=False`). Label it, and have Claude check anything
   that matters before it goes anywhere.
3. **Nothing is auto-sent.** Drafts stay drafts until a human approves them.

## Full docs

`Galaxy Home Automation CEO/docs/USING_THE_POOL.md` — canonical, including how to add a Groq key
safely (Groq meters per organisation, not per key, so a key from an account already in the pool
adds zero capacity and breaks per-slot cooloff). Design and proof: that repo's
`docs/INTER_MODEL_HARNESS.md` §10.
