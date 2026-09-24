# Galaxy voice agent (self-hosted AI calling)

Karishma, our own Hindi + English calling agent — the replacement for Vapi.
She calls field employees from the **Viva number (080 7155 5975)**, takes the
daily site report, and saves the transcript, an English report (per client)
and the call recording on the employee in the CRM.

```
CRM Employees page "Call Now"  ─┐
Vercel cron 6 PM daily-calls   ─┴→ /api/vapi/call|daily-calls
                                    → Firestore voiceCalls/{id} (status: queued)
                                        ↓ (listener)
                     voice-server/ container on the office server PC
                     Viva SIP ⇄ Silero VAD → Groq Whisper → Groq LLM → Edge TTS
                                        ↓
       employees/{id}/calls  (transcript, analysis.clientReports, recordingUrl)
```

| Piece | What | Cost |
|---|---|---|
| Phone line | Viva SIP account 8071555975 @ vivap1.vivphone.com (PortaSIP) | Viva's per-minute rate |
| Speech-to-text | Groq `whisper-large-v3` (Hindi in Devanagari, English, mixed) | free tier |
| Conversation | Groq `qwen/qwen3.8-27b` (~0.3 s replies) | free tier |
| Report | Groq `openai/gpt-oss-120b` → English JSON, same shape as Vapi's "Work report" | free tier |
| Voice | Microsoft Edge neural `hi-IN-SwaraNeural` via `edge-tts` | free |
| Recording | MP3 → Cloudinary (same account/preset the CRM uses) | free tier |

No Twilio, VPS, domain or port forwarding: the container only makes outbound
connections. PortaSIP latches the call audio to wherever our packets come from,
so it works from behind the office NAT and inside Docker.

## Where it runs

On the office server PC, as the `galaxy-voice-agent` Docker container
(`restart: unless-stopped`; Docker Desktop has AutoStart on, so it comes back
after a reboot). Its status shows in the CRM: **Employees → AI calling**
(green = online; it heartbeats every 2 minutes).

The PC's WSL memory-cap task (`wsl-dynamic-cap.ps1`) occasionally restarts WSL,
which restarts the container within ~30 s. A call in progress at that exact
moment drops; queued calls are kept and dialed when it's back (calls queued
more than 2 hours earlier are skipped, so nobody gets a 6 PM check-in at night).

## Config (already done on the server PC)

- `voice-server/.env` — from `.env.example`: Viva SIP user/password (Viva
  welcome letter, 21 Sep 2026), `GROQ_API_KEY`, `FIREBASE_SA_FILE`. Git-ignored.
- `C:\Users\Welcome\.galaxy-voice\firebase.json` — Firebase Admin service
  account key (mounted read-only). Kept outside the repo/OneDrive.

## Operating it

```bash
cd voice-server
docker compose up -d --build      # start / redeploy after code changes
docker compose logs -f            # watch calls live
docker compose restart            # restart
docker compose down               # stop (CRM shows "offline"; Call Now refuses cleanly)
```

Test a call without touching the CRM (saves transcript, report and separate
Karishma / callee MP3s in `voice-server/data/`):

```bash
docker run --rm --env-file .env -v "$(pwd)/data:/data" galaxy-voice-agent \
  python main.py --test-call 9198XXXXXXXX --name Rahul
```

Calling our own Viva number (918071555975) is a handy smoke test — it's
answered by the Vapi assistant, so two bots talk.

## Switching between our agent and Vapi

Employees page → **AI calling** → `Galaxy agent` / `Vapi`. Stored in
Firestore `settings/voiceAgent.provider`; default is the Galaxy agent. Both
Call Now and the 6 PM daily calls follow it. Inbound calls to the Viva number
still go to Vapi until the switch-over below (feat/inbound-no-vapi).

## Swapping parts

- Voice: `TTS_PROVIDER=sarvam` + `SARVAM_API_KEY` (paid Indian voices), or
  another `EDGE_TTS_VOICE` (`hi-IN-MadhurNeural` = male).
- Models: `GROQ_MODEL`, `GROQ_STT_MODEL`, `GROQ_REPORT_MODEL`.
- Script: `voice-server/prompts.py`.

## Known limits

- One call at a time (keeps within the Viva account's channels); the 6 PM
  batch is dialed back-to-back.
- Edge TTS is the endpoint Edge's Read Aloud uses — free and long-stable, but
  not a contracted API. If it ever breaks, switch `TTS_PROVIDER`.

## Incoming calls without Vapi (feat/inbound-no-vapi, 2026-09-25)

Krish decided to remove Vapi entirely. The Galaxy agent now answers incoming calls itself when
`INBOUND_ENABLED=1` (default 0 = behaves exactly as before, outbound only):

- `sip_phone.py` REGISTERs account `SIP_USER` (refresh + CRLF keep-alive), answers INVITEs, 486 when busy.
- `main.py` routes by caller: `TWIN_CALLER` (Krish, default 9082648901) -> `twin_call.py` (his voice twin:
  passphrase `TWIN_PASSPHRASE`, 3 tries; brain = Galaxy HQ via `HQ_URL` + `HQ_SERVICE_KEY`); a known employee
  -> Karishma's report conversation saved like an outbound call (`source: inbound`); anyone else -> a short
  message + `unmatchedCalls`. One call at a time; queued outbound jobs wait for a live incoming call.
- Env to add to voice-server/.env at switch-over: `INBOUND_ENABLED=1`, `HQ_URL=http://host.docker.internal:8095`,
  `HQ_SERVICE_KEY=<galaxy-hq/core/.env>`; optional `TWIN_CALLER`, `TWIN_VOICE` (default en-US-AvaMultilingualNeural),
  `TWIN_MODEL` (default openai/gpt-oss-120b).

Switch-over order (field-team calls must never break): rebuild with INBOUND_ENABLED=1 -> Krish calls ->
if Viva still sends it to Vapi, Viva re-routes the DID to our registration -> test Krish + one employee ->
then delete Vapi (api/vapi call/daily fallbacks, the Vapi choice on EmployeesPage, VAPI_* env, subscription).
