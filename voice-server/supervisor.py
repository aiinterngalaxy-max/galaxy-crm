"""Runs the voice agent natively on the PC (low latency, full PC access) and falls back to the Docker container.

Order of preference:  native  ->  Docker  ->  native again.
Only one of the two may hold the Viva SIP registration, so the other is always stopped first.

A runner counts as failed when its process exits, or the heartbeat file (refreshed every 2 min by
main.py after a successful Firestore write) goes stale. After 3 failures within 10 minutes native
is parked for 15 minutes and Docker takes over.
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"
HEART = DATA / "voice-agent-alive"
LOG = DATA / "supervisor.log"
CONTAINER = "galaxy-voice-agent"
STALE_S = 400
GRACE_S = 120           # a runner gets this long after start to write its first heartbeat
FAILS_MAX, FAILS_WINDOW_S, PARK_S = 3, 600, 900


def log(msg: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    print(line, flush=True)
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def docker(*args: str, timeout: int = 60) -> bool:
    try:
        r = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)
        return r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def docker_running() -> bool:
    try:
        r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER], capture_output=True, text=True, timeout=20)
        return r.stdout.strip() == "true"
    except (OSError, subprocess.TimeoutExpired):
        return False


def native_env() -> dict[str, str]:
    env = dict(os.environ)
    for line in (HERE / ".env").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env.setdefault(k.strip(), v.strip().strip('"'))
    env.update(
        DATA_DIR=str(DATA),
        HEALTH_FILE=str(HEART),
        HQ_URL="http://127.0.0.1:8095",
        FIREBASE_SERVICE_ACCOUNT_FILE=env.get("FIREBASE_SA_FILE", ""),
        TZ="Asia/Kolkata",
        PYTHONUNBUFFERED="1",
        PYTHONWARNINGS="ignore::DeprecationWarning",
        NLTK_DATA=str(HERE / ".nltk_data"),
    )
    return env


def start_native() -> subprocess.Popen:
    py = HERE / ".venv-native" / "Scripts" / "python.exe"
    out = open(DATA / "native.log", "a", encoding="utf-8")
    return subprocess.Popen([str(py), "main.py"], cwd=HERE, env=native_env(), stdout=out, stderr=subprocess.STDOUT,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def heartbeat_age() -> float:
    try:
        return time.time() - HEART.stat().st_mtime
    except OSError:
        return 1e9


def run_native() -> str:
    """Run until it fails. Returns the reason."""
    docker("update", "--restart=no", CONTAINER)
    docker("stop", CONTAINER, timeout=60)
    try:
        HEART.unlink()
    except OSError:
        pass
    proc = start_native()
    started = time.time()
    log(f"native started pid={proc.pid}")
    ticks = 0
    while True:
        time.sleep(15)
        ticks += 1
        if ticks % 4 == 0 and docker_running():   # Docker Desktop restarts can revive the container and steal the registration
            log("docker container was running while native is active: stopping it")
            docker("stop", CONTAINER, timeout=60)
        if proc.poll() is not None:
            return f"native exited code={proc.returncode}"
        if time.time() - started > GRACE_S and heartbeat_age() > STALE_S:
            proc.kill()
            return "native heartbeat stale"


def run_docker(duration_s: int) -> str:
    """Docker fallback. Runs for duration_s (then native gets another chance) or until it fails."""
    if not docker("start", CONTAINER, timeout=90):
        return "docker start failed"
    log("docker fallback started")
    started = time.time()
    while time.time() - started < duration_s:
        time.sleep(15)
        health = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}} {{.State.Health.Status}}", CONTAINER],
                                capture_output=True, text=True, timeout=30)
        if health.returncode != 0 or not health.stdout.startswith("true"):
            return "docker not running"
        if "unhealthy" in health.stdout:
            return "docker unhealthy"
    docker("stop", CONTAINER, timeout=60)
    return "docker parked, retrying native"


def main() -> None:
    DATA.mkdir(exist_ok=True)
    fails: list[float] = []
    while True:
        reason = run_native()
        log(f"FAILED: {reason}")
        now = time.time()
        fails = [t for t in fails if now - t < FAILS_WINDOW_S] + [now]
        if len(fails) < FAILS_MAX:
            time.sleep(5)
            continue
        log(f"native failed {len(fails)}x in {FAILS_WINDOW_S}s: Docker fallback for {PARK_S}s")
        fails.clear()
        try:
            log(f"docker result: {run_docker(PARK_S)}")
        except Exception as exc:
            log(f"docker fallback error: {exc}")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
