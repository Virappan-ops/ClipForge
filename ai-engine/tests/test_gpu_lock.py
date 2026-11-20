import asyncio

import httpx
import pytest
from redis.exceptions import ConnectionError

from app.gpu_lock import GpuLock
from app.providers.base import ProviderError
from app.providers.ollama import OllamaProvider
from app.providers.router import Router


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
def test_vision_direct_and_fallback_both_claim_before_http(mock_gpu, monkeypatch, selection):
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "fixture")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    def reply(request):
        assert request.url.path == "/api/chat" and mock_gpu
        return httpx.Response(200, json={"done": True, "message": {"content": "{}"}})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            router = Router(client, GpuLock(None))
            assert await router.dispatch(selection, "label_frames", ([b"x"], "", {"type": "object"})) == {}
            assert not mock_gpu

    asyncio.run(check())
