"""Clean up a call recording so it is easy to listen to.

The far end of a phone call arrives as 8 kHz G.711: line hiss, hum and the other
person's room noise ride along with the voice. This does a light spectral
subtraction (estimate the noise floor per frequency from the quietest parts of
the call, then turn down what is only noise) plus a high-pass to drop rumble.
Deliberately gentle — the voice must never sound underwater; anything that goes
wrong returns the original audio untouched.
"""
from __future__ import annotations

import os

import numpy as np

FRAME = 256   # 32 ms at 8 kHz
HOP = 64      # 75 % overlap: smooth, no clicks at frame joins
HIGHPASS_HZ = 120
GAIN_FLOOR = 0.12  # never cut more than ~18 dB: keeps speech natural
OVER_SUBTRACT = 1.6


def denoise_pcm(pcm: bytes, sample_rate: int = 8000) -> bytes:
    """16-bit mono PCM in, 16-bit mono PCM out (same length)."""
    if os.getenv("RECORDING_DENOISE", "on").lower() == "off" or len(pcm) < FRAME * 4:
        return pcm
    try:
        x = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        n = len(x)
        pad = FRAME
        xp = np.concatenate([np.zeros(pad, np.float32), x, np.zeros(pad + FRAME, np.float32)])
        win = np.hanning(FRAME + 1)[:-1].astype(np.float32)
        starts = np.arange(0, len(xp) - FRAME, HOP)
        idx = starts[:, None] + np.arange(FRAME)[None, :]
        spec = np.fft.rfft(xp[idx] * win, axis=1)
        mag = np.abs(spec)

        # Noise floor per frequency bin: a low percentile over the whole call, i.e. what is there
        # even when nobody is talking. Real speech is far above it and is left alone.
        noise = np.percentile(mag, 15, axis=0)
        noise = np.convolve(noise, np.ones(5) / 5, mode="same")
        noise = noise[None, :] * OVER_SUBTRACT

        gain = np.clip(1.0 - noise / np.maximum(mag, 1e-9), GAIN_FLOOR, 1.0)
        # Smooth over time (and a little over frequency) so the leftover noise does not "twinkle".
        k_t = np.ones(5) / 5
        gain = np.apply_along_axis(lambda g: np.convolve(g, k_t, mode="same"), 0, gain)
        k_f = np.ones(3) / 3
        gain = np.apply_along_axis(lambda g: np.convolve(g, k_f, mode="same"), 1, gain)

        freqs = np.fft.rfftfreq(FRAME, 1.0 / sample_rate)
        gain[:, freqs < HIGHPASS_HZ] = 0.0

        frames = np.fft.irfft(spec * gain, n=FRAME, axis=1) * win
        out = np.zeros(len(xp), np.float32)
        norm = np.zeros(len(xp), np.float32)
        w2 = win * win
        for i, s in enumerate(starts):  # overlap-add
            out[s:s + FRAME] += frames[i]
            norm[s:s + FRAME] += w2
        out = out / np.maximum(norm, 1e-6)
        y = out[pad:pad + n]
        return (np.clip(y, -1.0, 1.0) * 32767).astype(np.int16).tobytes()
    except Exception:
        return pcm
