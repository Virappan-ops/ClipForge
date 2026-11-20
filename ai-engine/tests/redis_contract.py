"""Opt-in contract test. Starts its own redis-server; never accepts a Redis URL."""

import asyncio
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import Mock

import redis
import redis.asyncio as aioredis

from app.gpu_lock import KEY, GpuLock
from app.providers.base import ProviderError

ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def server(directory, port, password):
    binary = os.environ["GPU_TEST_REDIS_SERVER"]
    config = Path(directory) / "redis-test.conf"
    config.write_text(f"bind 127.0.0.1\nport {port}\nrequirepass {password}\nsave \"\"\n")
    process = subprocess.Popen([binary, config.name], cwd=directory, stdout=subprocess.DEVNULL)
    url = f"redis://:{password}@127.0.0.1:{port}/0"
    try:
        with redis.Redis.from_url(url, socket_connect_timeout=.2, socket_timeout=.5) as client:
            for _ in range(50):
                if process.poll() is not None:
                    raise RuntimeError("Throwaway Redis exited")
                try:
                    if client.ping():
                        break
                except (redis.ConnectionError, redis.TimeoutError):
                    time.sleep(.1)
            else:
                raise RuntimeError("Throwaway Redis did not start")
        yield url
    finally:
        process.terminate()
        process.wait(timeout=10)


async def exercise(url):
    async with aioredis.Redis.from_url(url, decode_responses=True) as client:
        lock = GpuLock(client)
        epoch = (await client.info("server"))["run_id"]
        assert await lock.command("claim", "old", "a") == "recovery_required"
        await client.hset(KEY, mapping={"epoch": epoch, "state": "idle"})
        assert await lock.command("claim", "old", "a") == "ok"
        assert await lock.command("renew", "old", "a") == "ok"
        # Exercise the Node wrapper while Python holds the record, then vice versa.
        code = """
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {createGpuClient, withGpuLock} from './backend/src/jobs/gpuLock.js';
const c = createGpuClient(process.env.REDIS_URL);
await c.connect();
try {
  await assert.rejects(withGpuLock(c, 'node', assert.fail), /busy/);
  console.log('busy');
  const input = createInterface({input: process.stdin});
  const lines = input[Symbol.asyncIterator]();
  await lines.next();
  await withGpuLock(c, 'node', async () => {
    console.log('held');
    await lines.next();
  });
  input.close();
  process.stdin.unref();
} finally { c.disconnect(); }
"""
        node = await asyncio.create_subprocess_exec(
            shutil.which("node"), "--input-type=module", "-e", code, cwd=ROOT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            env={**os.environ, "REDIS_URL": url})
        try:
            assert (await node.stdout.readline()).strip() == b"busy"
            # Advance only the throwaway record's server deadline.
            await client.hset(KEY, "deadline", "1")
            assert await lock.command("release", "old", "a") == "recovery_required"
            assert await lock.command("claim", "other", "b") == "recovery_required"
            # Simulated offline operator reset; first executor here is a test stub.
            await client.hdel(KEY, "job", "token", "deadline")
            await client.hset(KEY, "state", "idle")
            node.stdin.write(b"claim\n")
            await node.stdin.drain()
            assert (await node.stdout.readline()).strip() == b"held"
            assert await lock.command("release", "old", "a") == "denied"
            assert await lock.command("renew", "old", "a") == "denied"
            assert await lock.command("claim", "second", "b") == "busy"
            node.stdin.write(b"exit\n")
            await node.stdin.drain()
            assert await node.wait() == 0
        finally:
            if node.returncode is None:
                node.kill()
                await node.wait()
        assert await lock.command("status") == "idle"
        # Persist even an idle record: a new Redis epoch must still fail closed.
        await client.save()
        return epoch


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    assert port > 1024 and port != 6379
    return port


async def main():
    password = secrets.token_hex(24)
    port = free_port()
    with tempfile.TemporaryDirectory() as directory:
        with server(directory, port, password) as url:
            print(f"Throwaway Redis 127.0.0.1:{port}", flush=True)
            async with asyncio.timeout(30):
                epoch = await exercise(url)
        with server(directory, port, password) as url:
            async with aioredis.Redis.from_url(url, decode_responses=True) as client:
                assert (await client.info("server"))["run_id"] != epoch
                assert await client.hget(KEY, "epoch") == epoch
                work = Mock()
                try:
                    await GpuLock(client).run("after-restart", work)
                except ProviderError as exc:
                    assert "recovery_required" in str(exc)
                else:
                    raise AssertionError("Restart admitted GPU work")
                work.assert_not_called()
    print("PASS: missing state, heartbeat, two-client exclusion, expiry, stale token, confirmed release, restart")


if __name__ == "__main__":
    asyncio.run(main())
