import asyncio

import httpx
import pytest
from redis.exceptions import ConnectionError

from app.gpu_lock import KEY, SCRIPT, GpuLock
from app.gpu_recovery import recover_gpu_lock
from app.providers.base import ProviderError
from app.providers.ollama import OllamaProvider
from app.providers.router import Router


class _FakePipeline:
    def __init__(self, fake_redis):
        self.redis = fake_redis
        self.ops = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def watch(self, key):
        self.watched_epoch = self.redis.run_id
        self.watched_row = dict(self.redis.row)

    def hgetall(self, key):
        return dict(self.redis.row)

    def info(self, section):
        return {"run_id": self.redis.run_id}

    def multi(self):
        self.ops.clear()

    def delete(self, key):
        self.ops.append(("delete", key))

    def hset(self, key, mapping):
        self.ops.append(("hset", dict(mapping)))

    def execute(self):
        if self.redis.conflict:
            from redis.exceptions import WatchError

            raise WatchError("concurrent write")
        for op, payload in self.ops:
            if op == "delete":
                self.redis.row.clear()
                self.redis.pttl_val = -2
            elif op == "hset":
                self.redis.row.update(payload)
                self.redis.pttl_val = -1


class _FakeSyncRedis:
    def __init__(self, *, row, run_id, pttl=-1, conflict=False):
        self.row = dict(row)
        self.run_id = run_id
        self.pttl_val = pttl
        self.conflict = conflict
        self.connection_pool = type("Pool", (), {"connection_kwargs": {"db": 0}})()

    def hgetall(self, key):
        return dict(self.row)

    def pttl(self, key):
        return self.pttl_val

    def info(self, section):
        return {"run_id": self.run_id, "used_memory": 1024}

    def eval(self, script, numkeys, key, op, token, job):
        assert script == SCRIPT and key == KEY
        if self.row.get("epoch") != self.run_id or self.pttl_val != -1:
            return "recovery_required"
        if self.row.get("state") == "idle":
            return "idle" if op == "status" else "ok"
        return "busy" if op in ("status", "claim") else "recovery_required"

    def save(self):
        self.saved_row = dict(self.row)
        return True

    def pipeline(self):
        return _FakePipeline(self)


def test_offline_gpu_recovery_requires_quiescence_and_recovers_epoch_mismatch():
    old_epoch = "51d9327c387d6a7be533ebe902b593a8f3375171"
    new_epoch = "79e8f301cba841b644f05a2a8f52da092f445e34"
    stale_idle = _FakeSyncRedis(row={"epoch": old_epoch, "state": "idle"}, run_id=new_epoch)

    with pytest.raises(RuntimeError, match="confirm-executors-stopped"):
        recover_gpu_lock(stale_idle)
    assert stale_idle.row["epoch"] == old_epoch

    with pytest.raises(RuntimeError, match="Active GPU executor processes"):
        recover_gpu_lock(
            stale_idle,
            confirm_executors_stopped=True,
            ollama_probe=lambda: (True, [], None),
            executor_probe=lambda: ["pid=123 (ffmpeg.exe)"],
        )

    with pytest.raises(RuntimeError, match="loaded models"):
        recover_gpu_lock(
            stale_idle,
            confirm_executors_stopped=True,
            ollama_probe=lambda: (True, ["qwen2.5vl:3b"], None),
            executor_probe=list,
        )

    held = _FakeSyncRedis(row={"epoch": old_epoch, "state": "held", "token": "tok-1"}, run_id=new_epoch)
    with pytest.raises(RuntimeError, match="expected-token"):
        recover_gpu_lock(
            held,
            confirm_executors_stopped=True,
            ollama_probe=lambda: (True, [], None),
            executor_probe=list,
        )

    conflict = _FakeSyncRedis(row={"epoch": old_epoch, "state": "idle"}, run_id=new_epoch, conflict=True)
    with pytest.raises(RuntimeError, match="Concurrent modification"):
        recover_gpu_lock(
            conflict,
            confirm_executors_stopped=True,
            ollama_probe=lambda: (True, [], None),
            executor_probe=list,
        )

    res = recover_gpu_lock(
        stale_idle,
        confirm_executors_stopped=True,
        expected_epoch=old_epoch,
        ollama_probe=lambda: (True, [], None),
        executor_probe=list,
    )
    assert stale_idle.saved_row == {"epoch": new_epoch, "state": "idle"}
    assert res["recovered"] is True
    assert res["current"]["status"] == "idle"
    assert stale_idle.row == {"epoch": new_epoch, "state": "idle"}


def test_lost_heartbeat_suppresses_result_and_excludes_second_dispatch(monkeypatch, mock_gpu):
    lock = GpuLock(None)
    command = lock.command
    calls = []

    async def lose_renewal(op, token="", job=""):
        if op == "renew":
            raise ProviderError("heartbeat unavailable")
        return await command(op, token, job)

    async def work():
        calls.append(1)
        await asyncio.Event().wait()

    async def check():
        with pytest.raises(ProviderError, match="heartbeat"):
            await lock.run("first", work)
        with pytest.raises(ProviderError, match="busy"):
            await lock.run("second", work)
        assert calls == [1] and mock_gpu

    monkeypatch.setattr(lock, "command", lose_renewal)
    monkeypatch.setattr("app.gpu_lock.HEARTBEAT", .001)
    asyncio.run(check())


def test_lost_claim_reply_never_dispatches():
    class Broken:
        async def eval(self, *args):
            raise ConnectionError("lost reply")

    async def check():
        with pytest.raises(ProviderError, match="unavailable"):
            await GpuLock(Broken()).run("a", lambda: pytest.fail("dispatched"))

    asyncio.run(check())


def test_unconfirmed_release_suppresses_completed_result(mock_gpu, monkeypatch):
    lock = GpuLock(None)
    original = lock.command
    calls = []

    async def command(op, token="", job=""):
        if op == "release":
            raise ProviderError("Lost release reply")
        return await original(op, token, job)

    async def completed():
        calls.append(1)
        return "finished"

    async def check():
        with pytest.raises(ProviderError, match="Lost release"):
            await lock.run("test", completed)
        with pytest.raises(ProviderError, match="busy"):
            await lock.run("second", completed)
        assert calls == [1]

    monkeypatch.setattr(lock, "command", command)
    asyncio.run(check())


@pytest.mark.parametrize("failure", ["timeout", "incomplete"])
def test_uncertain_ollama_execution_retains_record(mock_gpu, failure):
    def reply(request):
        if failure == "timeout":
            raise httpx.ReadTimeout("unknown completion")
        return httpx.Response(200, json={"message": {"content": "{}"}})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            provider = OllamaProvider(client, "http://test", "vision", None, GpuLock(None))
            with pytest.raises((ProviderError, httpx.ReadTimeout)):
                await provider.generate("label_frames", "", [b"frame"], {})
            assert mock_gpu
            with pytest.raises(ProviderError, match="busy"):
                await provider.generate("label_frames", "", [b"frame"], {})

    asyncio.run(check())


@pytest.mark.parametrize("selection", ["ollama", "gemini"])
def test_local_vision_claims_and_unconfigured_cloud_never_falls_back(mock_gpu, monkeypatch, selection):
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "fixture")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    def reply(request):
        assert request.url.path == "/api/chat" and mock_gpu
        return httpx.Response(200, json={"done": True, "message": {"content": "{}"}})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            router = Router(client, GpuLock(None))
            if selection == "gemini":
                with pytest.raises(ProviderError, match="unconfigured"):
                    await router.dispatch(selection, "label_frames", ([b"x"], "", {"type": "object"}))
            else:
                assert await router.dispatch(selection, "label_frames", ([b"x"], "", {"type": "object"})) == {}
            assert not mock_gpu

    asyncio.run(check())


def test_recovery_snapshot_failure_is_reported_and_retry_persists_idle(monkeypatch):
    client = _FakeSyncRedis(row={"epoch": "old", "state": "idle"}, run_id="new")
    save = client.save

    def fail():
        raise ConnectionError("snapshot unavailable")

    monkeypatch.setattr(client, "save", fail)
    with pytest.raises(ConnectionError, match="snapshot unavailable"):
        recover_gpu_lock(client, confirm_executors_stopped=True, expected_epoch="old",
                         ollama_probe=lambda: (True, [], None), executor_probe=list)
    monkeypatch.setattr(client, "save", save)
    result = recover_gpu_lock(client, confirm_executors_stopped=True)
    assert result["reason"] == "already_idle"
    assert client.saved_row == {"epoch": "new", "state": "idle"}


def test_recovery_refuses_large_snapshot_before_mutating_ownership(monkeypatch):
    client = _FakeSyncRedis(row={"epoch": "old", "state": "held", "token": "owner"}, run_id="new")
    monkeypatch.setattr(client, "info", lambda section: {"used_memory": 65 * 1024 * 1024})
    with pytest.raises(RuntimeError, match="64 MiB"):
        recover_gpu_lock(client, confirm_executors_stopped=True, expected_token="owner")
    assert client.row == {"epoch": "old", "state": "held", "token": "owner"}
