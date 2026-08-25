# LESSONS.md — hard-won solutions that must survive sessions

Read this at session start. Append via `/capture-lesson` — format and hygiene rules
live in `.claude/skills/capture-lesson/SKILL.md`.

**The other half of this file is executable.** `galaxy-os-product/tools/selfcheck.py`
turns these lessons into checks that actually run, because a lesson nobody reads
prevents nothing. When you add a lesson here, ask whether it can also become a
check there. Run it before any release:

```bash
py -3 ../galaxy-os-product/tools/selfcheck.py
```

Seeded 2026-08-25.

---

## Secrets and the build

### Never index into import.meta.env dynamically — it leaks EVERY VITE_ var (2026-08-25)
- **Symptom:** the Turso auth token, the Turso database URL and an Anthropic key were all present in the deployed production bundle, despite no code reading any of them.
- **False trail:** hunting for whichever file still imported Turso client-side. There wasn't one — the leak had nothing to do with who read what.
- **Actual cause:** `function env(key: string) { return (import.meta.env as any)[key] }` in the four social integration files. A dynamic index cannot be statically analysed, so Vite emits the **entire** `import.meta.env` object into the bundle — every `VITE_` variable in the project, used or not.
- **Do instead:** name every key explicitly in a static `const ENV = { VITE_X: import.meta.env.VITE_X, ... }` table. Vite then inlines only those. Guarded by the `dynamic-env` check in selfcheck.py.
- **Applies to:** `src/lib/content-studio/integrations/*.ts`, and any future helper that takes an env key as an argument.

### Verify a secret leak against the built bundle, never by reading code (2026-08-25)
- **Symptom:** it is genuinely hard to reason about which env vars reach the client.
- **Do instead:** build, then compare every value in `.env.local` against `dist/assets/*.js` by exact string match, and report **variable names only, never values** — printing the value leaks it again, into a transcript that syncs to OneDrive. This turned "I think Turso might be exposed" into a named, provable list in one pass.
- **Applies to:** any change touching env vars, and any pre-release security check.

### A VITE_ prefix is a publication decision, not a naming convention (2026-08-25)
- **Symptom:** recurring class of bug — the Groq key first, then Turso, Anthropic, Facebook, Instagram and YouTube.
- **Actual cause:** `VITE_` means "ship this to every visitor's browser". Firebase web keys are fine there by design; nothing else is.
- **Do instead:** if it is a secret, it has no `VITE_` prefix and it lives behind a route in `api/`. `api/ai/chat.ts` and `api/turso/query.ts` are the two reference implementations.
- **Applies to:** `.env.example`, `vite-env.d.ts`, every new integration.

---

## The api/ directory

### Never import one api/*.ts file from another (2026-08-25)
- **Symptom:** a Vercel function breaks outright rather than merely duplicating code.
- **Actual cause:** each file under `api/` is bundled as its own function.
- **Do instead:** duplicate the few lines. `api/content-studio/video-plan.ts` carries the original history note; `api/turso/query.ts` follows the same rule deliberately.
- **Applies to:** everything under `api/`.

### Serialise lastInsertRowid as a string when proxying libsql (2026-08-25)
- **Symptom:** a proxied insert appears to succeed, then every newly created id is `0`. No error anywhere.
- **False trail:** looking at the INSERT statement, the args, or the table schema.
- **Actual cause:** `lastInsertRowid` is a **BigInt**, and `JSON.stringify` throws on BigInt — so it silently never crosses the wire. Eight call sites in `queries.ts` and `integrations/index.ts` do `Number(rs.lastInsertRowid ?? 0)` immediately after an INSERT, and `Number(undefined ?? 0)` is `0`.
- **Do instead:** `String(rs.lastInsertRowid)` server-side; callers already wrap in `Number()`.
- **Applies to:** `api/turso/query.ts`, and any future proxy over a database driver.

---

## UI and printing

### The app shell clips every printout to one page (2026-08-25)
- **Symptom:** "Download BOQ PDF" produced a single page with the sidebar, header and chatbot on top of it, regardless of document length.
- **False trail:** editing `BOQPreview.tsx`'s own `@media print` block — it correctly set the page size and background, but the clipping was three levels above it.
- **Actual cause:** `Layout.tsx` nests three `h-screen overflow-hidden` containers with `<main>` as the only scroll container. Browsers paginate the document flow, not a scrolled element.
- **Do instead:** un-clip the shell ancestors in print (`.app-shell`, `.app-main`) and hide chrome with `.print-hide`. Keep the `@media print` block **last** in `index.css` so nothing above re-overrides it.
- **Applies to:** any long document that prints — BOQ, quotation, invoice.

### Hide portalled UI with the library's own API, never a generated class (2026-08-25)
- **Symptom:** toasts printed on top of a document.
- **False trail:** targeting react-hot-toast's generated container class (`.go2072408551`). It works until the library updates, then silently stops.
- **Do instead:** `<Toaster containerClassName="print-hide-toaster">`.
- **Applies to:** any third-party component rendered through a portal.

---

## Data layer

### A collection with no rule is denied for everyone, and looks like empty data (2026-08-25)
- **Symptom:** a page renders, loads, and shows nothing. Indistinguishable from having no records.
- **Do instead:** every collection touched in code needs a `match` block in `firestore.rules`, and the roles that can reach the page must be in the rule. Guarded twice: `src/lib/__tests__/firestore-rules-coverage.test.ts` and the `rules-coverage` check in selfcheck.py. Remember Vercel does **not** deploy rules — `firebase deploy --only firestore:rules` is a separate manual step.
- **Applies to:** every new collection.

### Never .catch(console.error) a user-facing read (2026-08-25)
- **Symptom:** an empty screen that is actually a permission-denied or missing-index failure.
- **Do instead:** surface it — a toast or an error state. selfcheck.py's `swallowed-reads` check currently counts 32 of these; they are pre-existing, not a release blocker, but do not add the 33rd.
- **Applies to:** every Firestore read behind a UI.

---

## Documentation drift

### Documentation that names an env var the code never reads is worse than none (2026-08-25)
- **Symptom:** `VITE_ANTHROPIC_API_KEY` was named in `.env.example`, `SETUP.md`, `GALAXY_CRM_REFERENCE.md`, `vite-env.d.ts` and the Settings UI. Nothing read it. The Settings card also advertised "Claude API — Daily Digest, Lead Scoring", two features that do not exist, against a provider that is actually Groq.
- **Do instead:** when a provider or variable changes, grep the whole repo including docs and typings. Guarded by the `doc-env-drift` and `provider-claims` checks.
- **Applies to:** any provider or configuration change.

### Do not render a status badge the client cannot verify (2026-08-25)
- **Symptom:** the Settings AI card showed a hardcoded "Not configured" badge regardless of reality.
- **Actual cause:** the key is server-side. A browser cannot see a server env var, so **any** value the badge shows is a guess.
- **Do instead:** state what is true (which features exist) and omit the status, or add a real health endpoint that probes. A watchdog once logged a hardcoded "healthy" here and a Telegram outage ran undetected for 26 days.
- **Applies to:** every status indicator in the UI.
