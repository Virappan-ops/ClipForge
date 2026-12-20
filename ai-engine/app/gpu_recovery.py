"""Explicit offline recovery utility for shared GPU lock (clipforge:gpu:0)."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import httpx
import redis
from redis.exceptions import WatchError

from .core.settings import redis_url
from .gpu_lock import KEY, SCRIPT

# SAVE blocks Redis; refuse this offline convenience operation on larger datasets.
SNAPSHOT_MEMORY_BUDGET = 64 * 1024 * 1024


def ollama_url() -> str:
    return (os.getenv("OLLAMA_URL") or "http://localhost:11434").rstrip("/")


def inspect_ollama_ps(url: str | None = None, *, timeout: float = 3.0) -> tuple[bool, list[str], str | None]:
    target = (url or ollama_url()).rstrip("/") + "/api/ps"
    try:
        response = httpx.get(target, timeout=timeout, trust_env=False)
        response.raise_for_status()
        payload = response.json()
        models = [str(item.get("name", "unknown")) for item in payload.get("models", [])]
        return True, models, None
    except (httpx.HTTPError, ValueError) as exc:
        return False, [], str(exc)


def _is_gpu_executor(name: str, cmd: str) -> bool:
    name_lower = name.lower()
    cmd_lower = cmd.lower()
    if "gpu_recovery" in cmd_lower:
        return False
    return (
        "ffmpeg" in name_lower
        or "worker.js" in cmd_lower
        or "faster_whisper" in cmd_lower
        or "uvicorn" in cmd_lower
        or ("python" in name_lower and " -m app" in cmd_lower)
    )


def find_active_executors() -> list[str]:
    """Detect local AI engine, worker, or ffmpeg GPU processes without shell expansion."""
    matches: list[str] = []
    if os.name == "nt":
        try:
            proc = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress",
                ],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
                shell=False,
            )
            if proc.returncode != 0 or not proc.stdout.strip():
                raise RuntimeError("Executor inspection failed; quiescence cannot be confirmed")
            if proc.returncode == 0 and proc.stdout.strip():
                import json

                rows = json.loads(proc.stdout)
                if isinstance(rows, dict):
                    rows = [rows]
                if not isinstance(rows, list) or not rows or any(not isinstance(row, dict) for row in rows):
                    raise RuntimeError("Invalid executor inventory; quiescence cannot be confirmed")
                current_pid = os.getpid()
                for row in rows:
                    pid = row.get("ProcessId")
                    if pid == current_pid:
                        continue
                    name = str(row.get("Name") or "")
                    cmd = str(row.get("CommandLine") or "")
                    if _is_gpu_executor(name, cmd):
                        matches.append(f"pid={pid} ({name}): {cmd[:140]}")
        except (OSError, ValueError, subprocess.SubprocessError):
            raise RuntimeError("Executor inspection failed; quiescence cannot be confirmed") from None
        return matches

    proc_dir = Path("/proc")
    if proc_dir.is_dir():
        current_pid = str(os.getpid())
        for entry in proc_dir.iterdir():
            if not entry.name.isdigit() or entry.name == current_pid:
                continue
            try:
                raw = (entry / "cmdline").read_bytes()
                cmd = raw.replace(b"\x00", b" ").decode("utf-8", errors="replace").strip()
            except FileNotFoundError:
                continue
            except OSError:
                raise RuntimeError("Executor inspection denied; quiescence cannot be confirmed") from None
            if _is_gpu_executor(Path(cmd.split()[0]).name if cmd else "", cmd):
                matches.append(f"pid={entry.name}: {cmd[:140]}")
    else:
        raise RuntimeError("Executor inspection unavailable; quiescence cannot be confirmed")
    return matches


def inspect_lock(client: redis.Redis) -> dict[str, Any]:
    db = client.connection_pool.connection_kwargs.get("db", 0)
    if int(db) != 0:
        raise ValueError("GPU coordination requires Redis DB 0")
    row = client.hgetall(KEY)
    pttl = client.pttl(KEY)
    run_id = client.info("server").get("run_id")
    lua_status = client.eval(SCRIPT, 1, KEY, "status", "", "")
    return {
        "key": KEY,
        "row": row,
        "pttl": pttl,
        "redisRunId": run_id,
        "status": lua_status,
    }


def recover_gpu_lock(
    client: redis.Redis,
    *,
    confirm_executors_stopped: bool = False,
    expected_epoch: str | None = None,
    expected_token: str | None = None,
    allow_held: bool = False,
    allow_ollama_down: bool = False,
    ollama_probe=inspect_ollama_ps,
    executor_probe=find_active_executors,
) -> dict[str, Any]:
    """Safely re-anchor clipforge:gpu:0 to the current Redis run_id after quiescence verification."""
    if confirm_executors_stopped:
        used = client.info("memory").get("used_memory")
        if not isinstance(used, int) or used < 0 or used > SNAPSHOT_MEMORY_BUDGET:
            raise RuntimeError("Recovery snapshot exceeds the 64 MiB memory budget or memory usage is unknown; arrange bounded offline persistence before recovery")
    snapshot = inspect_lock(client)
    row = snapshot["row"]
    run_id = snapshot["redisRunId"]
    if not run_id:
        raise RuntimeError("Redis server run_id unavailable; refusing recovery")

    if snapshot["status"] == "idle":
        if confirm_executors_stopped:
            client.save()
        return {"recovered": False, "reason": "already_idle", **snapshot}

    if not confirm_executors_stopped:
        raise RuntimeError(
            "Refusing automatic GPU lock reset: pass --confirm-executors-stopped only after "
            "verifying all AI Engine/worker/ffmpeg processes have stopped."
        )

    if expected_epoch is not None and row.get("epoch") != expected_epoch:
        raise RuntimeError(
            f"Epoch mismatch: expected {expected_epoch!r}, observed {row.get('epoch')!r}"
        )

    stored_state = row.get("state")
    stored_token = row.get("token")
    if (stored_state == "held" or stored_token) and not allow_held and (
        expected_token is None or stored_token != expected_token
    ):
        raise RuntimeError(
            "Lock record has held ownership/token state; supply --expected-token matching "
            "the dead holder or --allow-held after verifying executor termination."
        )

    active_executors = executor_probe()
    if active_executors:
        raise RuntimeError(
            "Active GPU executor processes detected; refusing recovery: " + "; ".join(active_executors)
        )

    ollama_ok, loaded_models, ollama_error = ollama_probe()
    if not ollama_ok and not allow_ollama_down:
        raise RuntimeError(
            f"Cannot verify Ollama /api/ps ({ollama_error}); refusing recovery without --allow-ollama-down."
        )
    if loaded_models:
        raise RuntimeError(
            f"Ollama still has loaded models {loaded_models}; unload or stop inference before recovery."
        )

    with client.pipeline() as pipe:
        try:
            pipe.watch(KEY)
            current_row = pipe.hgetall(KEY)
            current_run_id = pipe.info("server").get("run_id")
            if current_row != row or current_run_id != run_id:
                raise RuntimeError("GPU lock state or Redis run_id changed concurrently; aborting recovery")
            pipe.multi()
            pipe.delete(KEY)
            pipe.hset(KEY, mapping={"epoch": run_id, "state": "idle"})
            pipe.execute()
        except WatchError as exc:
            raise RuntimeError("Concurrent modification to GPU lock detected; aborting recovery") from exc

    # Recovery must survive loss of unsnapshotted writes on RDB-only deployments.
    # SAVE is intentionally synchronous and restricted to this offline operation.
    client.save()
    after = inspect_lock(client)
    if after["status"] != "idle":
        raise RuntimeError(f"Recovery completed but status is {after['status']!r}")
    return {"recovered": True, "previous": snapshot, "current": after}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inspect or safely recover ClipForge shared GPU lock.")
    parser.add_argument("--redis-url", default=None, help="Redis URL (defaults to REDIS_URL env, DB 0).")
    parser.add_argument("--recover", action="store_true", help="Reset clipforge:gpu:0 to idle for current Redis epoch.")
    parser.add_argument("--confirm-executors-stopped", action="store_true",
                        help="Attest that all previous AI Engine/worker/render GPU processes have stopped.")
    parser.add_argument("--expected-epoch", default=None, help="Require stored epoch to match before recovery.")
    parser.add_argument("--expected-token", default=None, help="Require stored token match if lock was held.")
    parser.add_argument("--allow-held", action="store_true", help="Allow recovering a held record once executors stopped.")
    parser.add_argument("--allow-ollama-down", action="store_true", help="Allow recovery if Ollama /api/ps is unreachable.")
    args = parser.parse_args(argv)

    url = args.redis_url or redis_url()
    client = redis.Redis.from_url(url, decode_responses=True, socket_timeout=3, socket_connect_timeout=3)
    try:
        if not args.recover:
            info = inspect_lock(client)
            ollama_ok, loaded_models, ollama_error = inspect_ollama_ps()
            executors = find_active_executors()
            print({
                **info,
                "ollamaReachable": ollama_ok,
                "ollamaLoadedModels": loaded_models,
                "ollamaError": ollama_error,
                "activeExecutors": executors,
            })
            return 0
        outcome = recover_gpu_lock(
            client,
            confirm_executors_stopped=args.confirm_executors_stopped,
            expected_epoch=args.expected_epoch,
            expected_token=args.expected_token,
            allow_held=args.allow_held,
            allow_ollama_down=args.allow_ollama_down,
        )
        print(outcome)
        return 0
    except (OSError, ValueError, RuntimeError, redis.RedisError) as exc:
        print(f"GPU lock recovery blocked: {exc}", file=sys.stderr)
        return 1
    finally:
        client.close()


if __name__ == "__main__":
    raise SystemExit(main())
