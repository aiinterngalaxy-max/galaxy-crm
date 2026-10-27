"""Connectivity watchdog: logs the exact second each route (internet, DNS, HQ) goes down or comes back.

Needed because a ~1 min network loss on 7 Oct 2026 cut a call and left no trace of which hop failed.
"""

from __future__ import annotations

import asyncio
import os
import socket
import time
from urllib.parse import urlparse

from loguru import logger

INTERVAL_S = 5
HQ_URL = os.getenv("HQ_URL", "http://127.0.0.1:8095")


def _tcp(host: str, port: int, timeout: float = 2.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _dns(name: str) -> bool:
    try:
        socket.getaddrinfo(name, 443)
        return True
    except OSError:
        return False


def _probe() -> dict[str, bool]:
    hq = urlparse(HQ_URL)
    return {
        "internet(1.1.1.1:443)": _tcp("1.1.1.1", 443),
        "dns(speech.platform.bing.com)": _dns("speech.platform.bing.com"),
        "dns(api.groq.com)": _dns("api.groq.com"),
        f"hq({hq.hostname}:{hq.port or 80})": _tcp(hq.hostname or "127.0.0.1", hq.port or 80),
    }


async def watch() -> None:
    state: dict[str, bool] = {}
    down_since: dict[str, float] = {}
    while True:
        try:
            now = await asyncio.to_thread(_probe)
        except Exception as exc:   # the watchdog itself must never die
            logger.warning(f"netwatch probe error: {exc}")
            now = {}
        for name, ok in now.items():
            if name in state and state[name] != ok:
                if ok:
                    logger.warning(f"NETWATCH {name} BACK after {time.time() - down_since.pop(name, time.time()):.0f}s")
                else:
                    down_since[name] = time.time()
                    logger.error(f"NETWATCH {name} DOWN")
            state[name] = ok
        await asyncio.sleep(INTERVAL_S)
