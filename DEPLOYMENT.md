# Deploying the fallback voice-server (VPS)

This is the self-hosted backup for Vapi — same daily check-in call, same
Karishma script, different plumbing (Pipecat + Twilio + Deepgram + Groq +
Cartesia instead of Vapi's hosted platform). It's meant to sit idle and only
get switched on if Vapi stops working.

## What you're deploying

A single lightweight Python service (`voice-server/`) that:
- Places outbound PSTN calls via Twilio
- Streams the call audio through Deepgram (speech-to-text) → Groq (LLM) → Cartesia (text-to-speech)
- Reports the transcript back to the CRM's `/api/voice/webhook` endpoint

No local ML models are loaded — everything (STT/LLM/TTS) is a hosted API call, so this comfortably fits a small VPS (~512MB RAM is plenty).

## Prerequisites

1. **A VPS** with Docker + Docker Compose installed, and a public IP.
2. **A domain (or subdomain)** pointed at that VPS, e.g. `voice.yourdomain.com`, with a reverse proxy terminating TLS (Caddy is easiest — it gets you free auto-renewing HTTPS in one line). Twilio requires HTTPS/WSS, plain HTTP will not work.
3. **Accounts + API keys** for:
   - [Twilio](https://console.twilio.com) — buy a phone number capable of voice calls in the employees' country. Grab the Account SID, Auth Token, and the number.
   - [Deepgram](https://console.deepgram.com) — API key (STT).
   - [Groq](https://console.groq.com) — API key (LLM). Reuse the same key already used elsewhere in this project if one exists.
   - [Cartesia](https://play.cartesia.ai) — API key + pick a voice ID (TTS).

## Steps

### 1. Reverse proxy + TLS

Example with Caddy (`/etc/caddy/Caddyfile`):

```
voice.yourdomain.com {
    reverse_proxy localhost:8765
}
```

```bash
sudo systemctl reload caddy
```

Confirm `https://voice.yourdomain.com/health` is reachable before continuing — Twilio will silently fail to connect if TLS isn't working, and that's the hardest failure mode to debug after the fact.

### 2. Configure the service

```bash
cd voice-server
cp .env.example .env
```

Fill in every value in `.env`:
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`
- `DEEPGRAM_API_KEY`
- `GROQ_API_KEY` (and `GROQ_MODEL` if you want a different one than the default)
- `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID`
- `PUBLIC_BASE_URL=https://voice.yourdomain.com` (must match step 1, no trailing slash)
- `CALL_TRIGGER_SECRET` — generate with `openssl rand -hex 32`. This is the shared secret the CRM uses to authorize a call trigger; it must match `CALL_TRIGGER_SECRET` in the CRM's Vercel env vars (step 4).
- `CRM_WEBHOOK_SECRET` — generate with `openssl rand -hex 32`. Must match `CRM_WEBHOOK_SECRET` in Vercel too.
- `CRM_WEBHOOK_URL=https://<your-crm-domain>/api/voice/webhook`

### 3. Run it

```bash
docker compose up -d --build
docker compose logs -f
```

Check `https://voice.yourdomain.com/health` returns `{"ok": true}`.

### 4. Wire up the CRM side (Vercel env vars)

In the Vercel project (galaxy-crm), add:
- `VOICE_SERVER_URL=https://voice.yourdomain.com`
- `CALL_TRIGGER_SECRET=<same value as voice-server's .env>`
- `CRM_WEBHOOK_SECRET=<same value as voice-server's .env>`

Redeploy (or just wait for the next deploy) so the new env vars take effect. `api/voice/[action].ts` is already in the repo — no code changes needed on the CRM side to make the fallback endpoints live.

### 5. Test end-to-end

The CRM's UI ("Call Now" button) only calls `/api/vapi/call` today, not `/api/voice/call` — this fallback is wired up but not yet switched on in the frontend, on purpose. To test the voice-server directly before switching anything over:

```bash
curl -X POST https://voice.yourdomain.com/call \
  -H "Content-Type: application/json" \
  -H "x-call-secret: <CALL_TRIGGER_SECRET>" \
  -d '{"employeeId":"test123","employeeName":"Test User","phoneNumber":"+91XXXXXXXXXX"}'
```

Your phone should ring within a few seconds. Answer it and confirm:
- Karishma greets you per the script
- She responds naturally as you talk (some latency is normal — Deepgram/Groq/Cartesia round-trips are typically 500ms-1.5s)
- After you hang up, check the CRM's Firestore `employees/test123/calls` collection for a new document with the transcript

If the call never comes through: check `docker compose logs -f` first, then Twilio's console → Monitor → Logs → Calls for the specific failure reason (most common: TwiML URL unreachable, meaning step 1's TLS setup needs fixing).

### 6. Switching Vapi → this fallback (only if/when needed)

In `src/modules/projects/EmployeesPage.tsx`, change the two fetch URLs:
- `/api/vapi/call` → `/api/voice/call`
- `/api/vapi/status` → `/api/voice/status`

Everything else (call history panel, `lastCallStatus` badge, Firestore reads) keeps working unchanged, because `api/voice/webhook.ts` writes the identical record shape as `api/vapi/webhook`.

## Known gaps / things to check before relying on this in production

- **Not yet load-tested** — this was built and reviewed but not run against a real phone call in this session (no VPS/Twilio/Cartesia credentials were available here). Run the test in step 5 before trusting it for real employee calls.
- **No call recording** — `recordingUrl` is always empty. Enable Twilio call recording (`record=true` on `calls.create` in `main.py`) if you want that, and update the report step in `bot.py` to include the recording URL Twilio returns via the recording-status webhook.
- **Single process, in-memory call status** (`call_store.py`) — fine for one VPS instance; if you ever run more than one replica behind a load balancer, that store needs to move to Redis so all instances see the same call state.
- **No retry/daily-cron parity yet** — Vapi's `/api/vapi/daily-calls` cron (auto-dialing every employee once a day) has no equivalent wired up here, since this is meant to be a manual fallback, not a parallel auto-dialer. Ask for that if you want full feature parity.
