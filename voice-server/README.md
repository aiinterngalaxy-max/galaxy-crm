# voice-server — Galaxy voice agent

Karishma's Hindi/English daily site-report calls, self-hosted. Setup, operation
and architecture: [`../DEPLOYMENT.md`](../DEPLOYMENT.md).

```
main.py              orchestrator: Firestore queue → dial → talk → save (or --test-call);
                     incoming calls: employee → site report, anyone else → reception message
sip_phone.py         asyncio SIP/RTP: outbound calls + REGISTER/incoming calls on the Viva account
sip_transport.py     Pipecat transport over a SIP call's 8 kHz audio
bot.py               pipeline: Silero VAD → Groq Whisper → Groq LLM → Edge TTS
edge_tts_service.py  free hi-IN/en-IN neural voice (Pipecat TTS service)
prompts.py           greeting, Karishma's script, report schema
report.py            transcript → English report (clientReports) + MP3 encode
crm.py               Firestore: queue listener, live status, results, heartbeat; Cloudinary upload
```

Incoming calls need Viva to route DID 08071555975 to the account's registration.
Env: `INBOUND_CALLS=off` disables them; `INBOUND_IGNORE_NUMBERS` (comma-separated,
default `919082648901`) lists callers Karishma never answers. `settings/voiceAgent.inboundRegistered`
shows whether Viva currently has our registration.
