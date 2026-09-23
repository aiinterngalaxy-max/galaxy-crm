# voice-server — Galaxy voice agent

Karishma's Hindi/English daily site-report calls, self-hosted. Setup, operation
and architecture: [`../DEPLOYMENT.md`](../DEPLOYMENT.md).

```
main.py              orchestrator: Firestore queue → dial → talk → save (or --test-call)
sip_phone.py         PJSIP (pjsua2) outbound calls through the Viva SIP account
sip_transport.py     Pipecat transport over a SIP call's 8 kHz audio
bot.py               pipeline: Silero VAD → Groq Whisper → Groq LLM → Edge TTS
edge_tts_service.py  free hi-IN/en-IN neural voice (Pipecat TTS service)
prompts.py           greeting, Karishma's script, report schema
report.py            transcript → English report (clientReports) + MP3 encode
crm.py               Firestore: queue listener, live status, results, heartbeat; Cloudinary upload
```
