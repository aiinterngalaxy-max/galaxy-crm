# voice-server

Self-hosted Vapi fallback. See `../DEPLOYMENT.md` for the full setup guide
(VPS, TLS, env vars, testing steps). This directory is the code only.

```
main.py        FastAPI server: /health, /call, /status/{id}, /twiml, /call-status, /ws
bot.py         Pipecat pipeline: Twilio <-> Deepgram (STT) -> Groq (LLM) -> Cartesia (TTS)
call_store.py  In-memory call status + reports finished calls to the CRM webhook
prompts.py     Karishma's system prompt
```

Local dev:

```bash
cp .env.example .env   # fill in every value
pip install -r requirements.txt
python main.py
```

Twilio needs a public HTTPS URL to reach `/twiml`, `/call-status` and `/ws`
even for local testing — use `ngrok http 8765` and set `PUBLIC_BASE_URL` to
the ngrok URL while iterating.
