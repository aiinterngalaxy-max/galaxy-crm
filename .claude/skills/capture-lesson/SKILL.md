---
name: capture-lesson
description: Record a hard-won solution, diagnosis, or decision rationale into LESSONS.md before it evaporates with the session. Use at the end of any session where something non-obvious was solved — a bug whose cause wasn't the first guess, a tool that failed and needed a workaround, a decision with reasoning worth keeping, or a false assumption that got corrected.
---

# Capture Lesson — make hard reasoning survive the session

Every session ends and takes its reasoning with it. This skill writes the reasoning into
`LESSONS.md` (project root) so the next session — possibly run by a weaker model — starts
where this one finished instead of re-deriving or re-breaking it.

## When to fire (any of these happened this session)

- A fix worked only after the first plausible fix failed (the *diagnosis* is the lesson).
- A tool/API behaved differently than documented and you found a workaround.
- An assumption everyone held turned out false (the `callClaude()`-actually-calls-Groq class).
- A decision was made with reasoning that will be questioned later ("why is it built this
  way?").
- You wasted >15 minutes on something a two-line note would have prevented.

**Not worth capturing:** routine edits, things already in CLAUDE.md or an existing lesson,
anything trivially re-derivable. LESSONS.md earns its keep by staying short enough to read
at session start — noise is a tax on every future session.

## How to write the entry

1. **Check for an existing entry first.** If one covers the same ground, sharpen it
   (append the new case, update the rule) instead of adding a near-duplicate.
2. Append to `LESSONS.md` under the matching category heading (add a category only if none
   fits), using this exact format:

```markdown
### <imperative one-line rule> (<YYYY-MM-DD>)
- **Symptom:** what it looked like from the outside.
- **False trail:** what a reasonable model tries first, and why it fails. (Omit if none.)
- **Actual cause / reasoning:** the mechanism, in 1–3 sentences.
- **Do instead:** the exact action/command/check that works.
- **Applies to:** file(s)/tool(s)/situation so future sessions know when to reach for this.
```

3. **The heading must be the rule, not the story** — "Measure slides with
   offsetTop+offsetHeight, not scrollHeight" beats "Weird overflow issue on July 8."
4. Write it so a model with NO memory of this session can apply it: name concrete files,
   selectors, commands. No "as we saw earlier."
5. If the lesson changes how a standing procedure should work, ALSO update the procedure
   (CLAUDE.md rule, or the relevant skill's SKILL.md) — LESSONS.md is the journal; the
   manual and skills are the law. Say in the entry that the procedure was updated.

## Hygiene (do this while you're in the file)

- If LESSONS.md exceeds ~150 lines, propose consolidation: merge overlapping entries,
  promote universally-applicable ones into CLAUDE.md §3, delete ones that stopped being
  true. Don't silently delete — list what you'd remove and why.
- Entries about facts that can go stale (provider pricing, external tools) get a
  "verify before relying" note with the observation date.

## Done checklist

- [ ] Entry appended in the standard format, heading = the rule
- [ ] No duplicate — existing entry updated instead where applicable
- [ ] Self-contained (a fresh session could apply it without this conversation)
- [ ] Standing procedure (CLAUDE.md / skill) updated if the lesson supersedes it
