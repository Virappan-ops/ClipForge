import asyncio
import json

import httpx
import pytest

from app.gpu_lock import GpuLock
from app.providers.base import ProviderError
from app.providers.gemini import GeminiProvider
from app.providers.ollama import OllamaProvider
from app.providers.router import Router
from app.schemas import WriteJob


def test_label_validates_schema_and_retries_once():
    responses = iter(['{"score":"wrong"}', '{"score":3}'])
    def reply(request):
        body = json.loads(request.content)
        assert request.url.path.endswith("/vision:generateContent")
        assert body["contents"][0]["parts"][1]["inlineData"]["data"] == "YWJj"
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": next(responses)}]}}]})
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            provider = GeminiProvider(client, "fixture", "vision")
            assert await provider.label_frames([b"abc"], "label", {"type": "object",
                "properties": {"score": {"type": "integer"}}, "required": ["score"]}) == {"score": 3}
    asyncio.run(scenario())


@pytest.mark.parametrize("local", [None, "text"])
def test_gemini_timeout_fallback(monkeypatch, local, mock_gpu):
    monkeypatch.setenv("GEMINI_MODEL", "remote")
    monkeypatch.setenv("GEMINI_API_KEY", "test")
    monkeypatch.setenv("WRITE_PROVIDER", "gemini")
    monkeypatch.setenv("OLLAMA_TEXT_MODEL", local or "")
    calls = []
    def reply(request):
        calls.append(request.url.path)
        if request.url.path.endswith(":generateContent"):
            data = json.loads(request.content)
            assert data["generationConfig"]["responseMimeType"] == "application/json"
            assert request.headers["x-goog-api-key"] == "test"
            raise httpx.ReadTimeout("test")
        assert mock_gpu
        return httpx.Response(200, json={"done": True, "message": {"content": '{"caption":"sample"}'}})
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            router = Router(client, GpuLock(None))
            job = WriteJob(type="write", videoId="v", params={"task": "caption", "context": {},
                "style": "plain", "cache": {"videoHash": "a"*64, "timestamp": 0, "promptVersion": "1"}})
            if local:
                assert await router.execute(job) == {"caption": "sample"}
                assert await router.execute(job) == {"caption": "sample"}
                assert len(calls) == 2
            else:
                with pytest.raises(ProviderError, match="unconfigured"):
                    await router.execute(job)
                assert len(calls) == 1
    asyncio.run(scenario())


def test_invalid_rank_output_stops_after_two_attempts(mock_gpu):
    calls = []
    def reply(request):
        calls.append(1)
        assert mock_gpu
        return httpx.Response(200, json={"done": True, "message": {"content": "invalid"}})
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            with pytest.raises(ProviderError, match="one retry"):
                await OllamaProvider(client, "http://local", None, "text", GpuLock(None)).rank([], "rank")
    asyncio.run(scenario())
    assert len(calls) == 2
