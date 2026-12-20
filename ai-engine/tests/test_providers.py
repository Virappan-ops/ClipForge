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


def test_gemini_configured_request_and_output_budget(monkeypatch):
    monkeypatch.setenv("GEMINI_REQUESTS_PER_MINUTE", "10")
    monkeypatch.setenv("GEMINI_MAX_OUTPUT_TOKENS", "2048")
    def reply(request):
        assert json.loads(request.content)["generationConfig"]["maxOutputTokens"] == 2048
        return httpx.Response(200, json={"candidates":[{"content":{"parts":[{"text":"{}"}]}}]})
    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            provider = GeminiProvider(client, "fixture", "model")
            assert provider.requests_per_minute == 10
            await provider.generate("label", "fixture", [], {"type":"object"})
            assert provider.next_request > asyncio.get_running_loop().time() + 5
    asyncio.run(scenario())
    for name, value in [("GEMINI_REQUESTS_PER_MINUTE", "0"), ("GEMINI_MAX_OUTPUT_TOKENS", "8193")]:
        with monkeypatch.context() as scoped:
            scoped.setenv(name, value)
            with pytest.raises(ValueError):
                GeminiProvider(None, "fixture", "model")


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
def test_gemini_timeout_never_switches_to_local(monkeypatch, local, mock_gpu):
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
            with pytest.raises(ProviderError, match="timed out"):
                await router.execute(job)
            assert len(calls) == 1
            assert not mock_gpu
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


def test_ollama_session_reuses_model_unloads_once_and_sets_options(monkeypatch):
    ops, requests = [], []

    async def fake_command(self, op, token="", job=""):
        ops.append(op)
        return "ok"

    monkeypatch.setattr(GpuLock, "command", fake_command)

    def reply(request):
        body = json.loads(request.content)
        requests.append(body)
        assert ops[-1] == "claim"
        if body["messages"] == []:
            return httpx.Response(200, json={"done": True})
        return httpx.Response(200, json={"done": True, "message": {"content": '{"caption":"ok"}'}})

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            provider = OllamaProvider(
                client,
                "http://local",
                "qwen2.5vl:3b",
                "qwen2.5:7b-instruct",
                GpuLock(None),
                num_ctx=2048,
                vision_num_predict=256,
                text_num_predict=768,
            )

            async def work():
                await provider.generate("label_frames", "f1", [b"a"], {"type": "object"})
                await provider.generate("label_frames", "f2", [b"b"], {"type": "object"})
                return "done"

            assert await provider.session("vision-batch", "vision", work) == "done"

    asyncio.run(scenario())
    assert ops == ["claim", "release"]
    assert len(requests) == 3
    assert requests[0]["keep_alive"] == "60s"
    assert requests[0]["options"] == {"num_ctx": 2048, "num_predict": 256, "temperature": 0, "repeat_penalty": 1.15}
    assert requests[1]["keep_alive"] == "60s"
    assert requests[2] == {"model": "qwen2.5vl:3b", "messages": [], "stream": False, "keep_alive": 0}


def test_ollama_session_retains_lock_on_uncertain_completion_or_oom(mock_gpu):
    def oom_reply(request):
        assert mock_gpu
        return httpx.Response(500, json={"error": "model requires more system memory"})

    async def scenario_oom():
        async with httpx.AsyncClient(transport=httpx.MockTransport(oom_reply)) as client:
            provider = OllamaProvider(client, "http://local", "vision", "text", GpuLock(None))
            with pytest.raises(ProviderError, match="requires more system memory"):
                await provider.session("oom", "text", lambda: provider.generate("rank", "p", [], {}))

    asyncio.run(scenario_oom())
    assert len(mock_gpu) == 1
    mock_gpu.clear()

    def timeout_reply(request):
        assert mock_gpu
        raise httpx.ReadTimeout("timed out")

    async def scenario_timeout():
        async with httpx.AsyncClient(transport=httpx.MockTransport(timeout_reply)) as client:
            provider = OllamaProvider(client, "http://local", "vision", "text", GpuLock(None), text_timeout=0.5)
            with pytest.raises(ProviderError, match="timed out"):
                await provider.session(
                    "timeout",
                    "text",
                    lambda: provider.validated("rank", "p", [], {"type": "object"}, provider._adapter if False else __import__("pydantic").TypeAdapter(dict)),
                )

    asyncio.run(scenario_timeout())
    assert len(mock_gpu) == 1


def test_gemini_handles_503_404_and_empty_parts_without_leaking_key():
    secret = "super-secret-api-key-fixture"

    def fail_503(request):
        return httpx.Response(503, json={"error": {"code": 503, "message": "high demand"}})

    def fail_404(request):
        return httpx.Response(404, json={"error": {"code": 404, "message": "not found"}})

    def empty_parts(request):
        return httpx.Response(200, json={"candidates": [{"finishReason": "SAFETY", "content": {"parts": [{"thought": True}]}}]})

    async def scenario():
        for fn, expected in (
            (fail_503, "Gemini HTTP 503: provider temporarily unavailable"),
            (fail_404, "Gemini HTTP 404: model unavailable"),
            (empty_parts, "Invalid JSON output after one retry"),
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(fn)) as client:
                provider = GeminiProvider(client, secret, "gemini-3.5-flash")
                with pytest.raises(ProviderError) as exc_info:
                    await provider.write("title", {"summary": "test"}, "hype")
                assert expected in str(exc_info.value)
                assert secret not in str(exc_info.value)

    asyncio.run(scenario())
