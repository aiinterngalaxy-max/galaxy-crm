"""Blind TTS bake-off on OUR phone line (8 kHz A-law). Standalone: never touches the live agent.

Run:  .venv-native\\Scripts\\python.exe tts_bakeoff.py [--out DIR]
Engines with no key in .env are skipped. Output: WAVs (phone + original), results.csv, index.html
(engines hidden as letters, key in key.txt) so Krish can listen blind.
"""

from __future__ import annotations

import argparse
import asyncio
import audioop
import base64
import csv
import os
import random
import statistics
import time
import wave
from pathlib import Path

import miniaudio
import requests
from dotenv import load_dotenv

load_dotenv(Path(__file__).with_name(".env"))

LINES = [
    ("en1", "en", "Hey Krish, you're in. What's on your mind?"),
    ("en2", "en", "Right, got it. So the Pradhan site is waiting on the LED strips, yeah?"),
    ("en3", "en", "[laughter] Ha, fair enough. Let me check that for you."),
    ("en4", "en", "Hmm, that's a bit tight. Do you want me to push it to Monday?"),
    ("en5", "en", "Okay, sent. Anything else?"),
    ("hi1", "hi", "Namaste, main Karishma bol rahi hoon Galaxy se."),
    ("hi2", "hi", "Achha, theek hai. Aaj kitni sites pe kaam hua?"),
    ("hi3", "hi", "Haan ji, samajh gayi. Koi problem toh nahi aayi?"),
    ("hi4", "hi", "Oh, sorry, aawaz thodi kat rahi hai, phir se bolenge?"),
    ("hi5", "hi", "Bahut badhiya, thank you, kal baat karte hain."),
]
TAG_RE_LAUGH = "[laughter]"


def to_phone(audio: bytes) -> bytes:
    """Any container -> 8 kHz mono s16 -> A-law round trip, exactly what sip_phone.py sends (PCMA)."""
    dec = miniaudio.decode(audio, output_format=miniaudio.SampleFormat.SIGNED16, nchannels=1, sample_rate=8000)
    pcm = dec.samples.tobytes()
    return audioop.alaw2lin(audioop.lin2alaw(pcm, 2), 2)


def write_wav(path: Path, pcm: bytes, rate: int = 8000) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)


# ---- engines: each returns (audio_bytes_any_container, ttfb_ms) -------------------------------

async def edge(text: str, lang: str, voice_override: str | None = None) -> tuple[bytes, float]:
    import edge_tts

    voice = voice_override or ("en-US-AvaMultilingualNeural" if lang == "en" else "hi-IN-SwaraNeural")
    text = text.replace(TAG_RE_LAUGH, "").strip()
    t0 = time.perf_counter()
    buf, first = bytearray(), None
    async for ch in edge_tts.Communicate(text, voice).stream():
        if ch["type"] == "audio":
            first = first or (time.perf_counter() - t0) * 1000
            buf += ch["data"]
    return bytes(buf), first or 0.0


def sarvam(text: str, lang: str) -> tuple[bytes, float]:
    speaker = os.getenv("BAKEOFF_SARVAM_SPEAKER_HI" if lang == "hi" else "BAKEOFF_SARVAM_SPEAKER_EN", "priya" if lang == "hi" else "ritu")
    t0 = time.perf_counter()
    r = requests.post(
        "https://api.sarvam.ai/text-to-speech",
        headers={"api-subscription-key": os.environ["SARVAM_API_KEY"], "Content-Type": "application/json"},
        json={"text": text.replace(TAG_RE_LAUGH, "").strip(), "target_language_code": "hi-IN" if lang == "hi" else "en-IN",
              "speaker": speaker, "model": "bulbul:v3", "speech_sample_rate": 24000},
        timeout=60,
    )
    r.raise_for_status()
    ms = (time.perf_counter() - t0) * 1000  # non-streaming: full response time, not first byte
    return base64.b64decode(r.json()["audios"][0]), ms


_CARTESIA_VOICES: dict[str, str] = {}


def _cartesia_voice(lang: str) -> str:
    env = os.getenv("BAKEOFF_CARTESIA_VOICE_HI" if lang == "hi" else "BAKEOFF_CARTESIA_VOICE_EN")
    if env:
        return env
    if lang not in _CARTESIA_VOICES:
        r = requests.get("https://api.cartesia.ai/voices", params={"language": lang, "gender": "feminine", "limit": 10},
                         headers={"X-API-Key": os.environ["CARTESIA_API_KEY"], "Cartesia-Version": "2026-03-01"}, timeout=30)
        r.raise_for_status()
        data = r.json()
        items = data.get("data", data) if isinstance(data, dict) else data
        _CARTESIA_VOICES[lang] = items[0]["id"]
    return _CARTESIA_VOICES[lang]


def cartesia(text: str, lang: str) -> tuple[bytes, float]:
    t0 = time.perf_counter()
    r = requests.post(
        "https://api.cartesia.ai/tts/bytes",
        headers={"X-API-Key": os.environ["CARTESIA_API_KEY"], "Cartesia-Version": "2026-03-01", "Content-Type": "application/json"},
        json={"model_id": os.getenv("BAKEOFF_CARTESIA_MODEL", "sonic-3"), "transcript": text, "language": lang,
              "voice": {"mode": "id", "id": _cartesia_voice(lang)},
              "output_format": {"container": "wav", "encoding": "pcm_s16le", "sample_rate": 24000}},
        timeout=60, stream=True,
    )
    r.raise_for_status()
    buf, first = bytearray(), None
    for ch in r.iter_content(4096):
        first = first or (time.perf_counter() - t0) * 1000
        buf += ch
    return bytes(buf), first or 0.0


def elevenlabs(text: str, lang: str) -> tuple[bytes, float]:
    voice = os.getenv("BAKEOFF_ELEVEN_VOICE_HI" if lang == "hi" else "BAKEOFF_ELEVEN_VOICE_EN") or os.getenv("BAKEOFF_ELEVEN_VOICE", "")
    key = os.environ["ELEVENLABS_API_KEY"]
    if not voice:
        v = requests.get("https://api.elevenlabs.io/v1/voices", headers={"xi-api-key": key}, timeout=30)
        v.raise_for_status()
        voice = v.json()["voices"][0]["voice_id"]
    model = os.getenv("BAKEOFF_ELEVEN_MODEL", "eleven_flash_v2_5")
    if model.startswith("eleven_v3") is False:
        text = text.replace(TAG_RE_LAUGH, "").strip()  # only v3 understands audio tags
    t0 = time.perf_counter()
    r = requests.post(f"https://api.elevenlabs.io/v1/text-to-speech/{voice}/stream", params={"output_format": "mp3_44100_128"},
                      headers={"xi-api-key": key}, json={"text": text, "model_id": model}, timeout=60, stream=True)
    r.raise_for_status()
    buf, first = bytearray(), None
    for ch in r.iter_content(4096):
        first = first or (time.perf_counter() - t0) * 1000
        buf += ch
    return bytes(buf), first or 0.0


ENGINES = {"edge": ("EDGE", True), "sarvam": ("SARVAM_API_KEY", False), "cartesia": ("CARTESIA_API_KEY", False),
           "elevenlabs": ("ELEVENLABS_API_KEY", False)}


async def run_engine(name: str, text: str, lang: str):
    if name == "edge":
        return await edge(text, lang)
    fn = {"sarvam": sarvam, "cartesia": cartesia, "elevenlabs": elevenlabs}[name]
    return await asyncio.to_thread(fn, text, lang)


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=r"E:\galaxy-pipelines-data\voice_bakeoff\2026-10-28")
    ap.add_argument("--runs", type=int, default=3, help="repeats per line for latency (first run is saved)")
    ap.add_argument("--only", choices=list(ENGINES), help="render just this engine and merge into the existing run")
    a = ap.parse_args()
    out = Path(a.out)
    (out / "phone").mkdir(parents=True, exist_ok=True)
    (out / "original").mkdir(exist_ok=True)

    active = [n for n, (k, always) in ENGINES.items() if always or os.getenv(k)]
    skipped = [n for n in ENGINES if n not in active]
    print("engines:", active, "| skipped (no key):", skipped)
    letters, rows = {}, []
    keyf, csvf = out / "key.txt", out / "results.csv"
    if a.only:  # add one engine to an existing run without reshuffling the letters Krish already heard
        if keyf.exists():
            letters = {l.split(" = ")[0]: l.split(" = ")[1].strip() for l in keyf.read_text(encoding="utf-8").splitlines() if " = " in l}
        if csvf.exists():
            rows = [r for r in csv.reader(open(csvf, encoding="utf-8"))][1:]
        rows = [r for r in rows if r[0] != a.only]
        letters = {l: e for l, e in letters.items() if e != a.only}
        free = [c for c in "ABCDEFGH" if c not in letters]
        todo = {random.choice(free): a.only}
        letters.update(todo)
    else:
        letters = dict(zip(random.sample("ABCDEFGH", len(active)), active))
        todo = letters
    for letter, eng in todo.items():
        for lid, lang, text in LINES:
            times = []
            for i in range(a.runs):
                try:
                    audio, ms = await run_engine(eng, text, lang)
                except Exception as e:  # keep going; the failure is a result too
                    rows.append([eng, lid, "", f"ERROR {str(e)[:100]}"])
                    break
                times.append(ms)
                if i == 0:
                    (out / "original" / f"{letter}_{lid}.bin").write_bytes(audio)
                    write_wav(out / "phone" / f"{letter}_{lid}.wav", to_phone(audio))
            if times:
                rows.append([eng, lid, round(statistics.median(times)), "ok"])
        print("done", eng)

    with open(out / "results.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["engine", "line", "median_ms_to_audio", "status"])
        w.writerows(rows)
    (out / "key.txt").write_text("\n".join(f"{k} = {v}" for k, v in sorted(letters.items())), encoding="utf-8")

    html = ["<meta charset=utf-8><title>Voice bake-off (blind)</title><style>body{font:16px sans-serif;max-width:760px;margin:2em auto}"
            "td{padding:6px 12px}</style><h2>Which sounds most like a real person on the phone?</h2>"
            "<p>These are phone-quality (8 kHz). Letters are random; judge by ear.</p>"]
    for lid, lang, text in LINES:
        html.append(f"<h3>{lid}: {text.replace(TAG_RE_LAUGH, '').strip()}</h3><table>")
        for letter in sorted(letters):
            p = f"phone/{letter}_{lid}.wav"
            if (out / p).exists():
                html.append(f"<tr><td><b>{letter}</b></td><td><audio controls src='{p}'></audio></td></tr>")
        html.append("</table>")
    (out / "index.html").write_text("\n".join(html), encoding="utf-8")
    print("wrote", out / "index.html")


if __name__ == "__main__":
    asyncio.run(main())
