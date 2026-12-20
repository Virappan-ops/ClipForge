import asyncio
import json

import cv2
import httpx
import numpy as np
import pytest
from pydantic import ValidationError

from app.gta_intelligence import vision
from app.main import create_app
from app.providers.base import ProviderError
from app.providers.gemini import GeminiProvider
from app.schemas import CandidateWindow

LABEL = {"event": "funny_npc", "intensity": 2, "confidence": 0.3, "visible": ["minimap"],
         "caption_idea": "Unexpected turn", "notes": "Synthetic test"}


@pytest.fixture
def proxy(tmp_path, monkeypatch):
    monkeypatch.setenv("MEDIA_ROOT", str(tmp_path))
    monkeypatch.setenv("LABEL_PROVIDER", "gemini")
    path = tmp_path / "proxy.mp4"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 1, (32, 32))
    assert writer.isOpened()
    try:
        for i in range(321):
            writer.write(np.full((32, 32, 3), i % 256, np.uint8))
    finally:
        writer.release()
    return path


def body(end):
    return {"videoId": "synthetic", "type": "vision_labels", "paths": ["proxy.mp4"],
            "params": {"windows": [{"start": 0, "end": end}, {"start": 0, "end": 2}]}}


async def submit(api, request):
    created = await api.post("/v1/jobs", json=request)
    assert created.status_code == 202
    return "/v1/jobs/" + created.json()["jobId"]


async def terminal(api, url):
    async with asyncio.timeout(15):
        while True:
            status = (await api.get(url)).json()
            if status["state"] not in {"running", "queued"}:
                return status
            await asyncio.sleep(.005)


async def scenario(check):
    app = create_app(httpx.MockTransport(lambda _: pytest.fail("Unexpected HTTP request")))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as api:
        await check(api, app.state.router)


def test_160_unique_frames_accepted_161_rejected_before_decode(proxy, monkeypatch):
    decoded, calls = [], []

    def read(path, index):
        assert path == proxy and len(decoded) == len(calls)
        decoded.append(index)
        return b"jpeg"

    async def generate(self, operation, prompt, frames, schema):
        calls.append(operation)
        assert frames == [b"jpeg"] and "police_chase" in prompt
        return json.dumps(LABEL)

    monkeypatch.setattr(vision, "read_jpeg", read)
    monkeypatch.setattr(GeminiProvider, "generate", generate)

    async def check(api, router):
        failed = await terminal(api, await submit(api, body(321)))
        assert failed["state"] == "failed" and "max_frames_per_job=160" in failed["error"]
        assert decoded == calls == []
        first = await terminal(api, await submit(api, body(320)))
        assert first["state"] == "completed" and first["designation"] == "AI SUGGESTED"
        rows = first["result"]["labels"]
        assert [r["frameIndex"] for r in rows] == decoded == list(range(0, 320, 2))
        assert all(r["confidenceLabel"] == "LOW-CONFIDENCE" for r in rows)
        assert first == await terminal(api, await submit(api, body(320)))
        assert len(calls) == len(decoded) == len(router.vision_cache) == 160

    asyncio.run(scenario(check))


def test_fractional_window_and_real_synthetic_frame_decode(proxy):
    windows = [CandidateWindow(start=.25, end=3), CandidateWindow(start=4.2, end=4.9)]
    assert vision.plan_frames(proxy, windows, 160) == [(1, 1.)]
    assert vision.read_jpeg(proxy, 1).startswith(b"\xff\xd8")


@pytest.mark.parametrize("field,value", [
    ("event", "invented"), ("intensity", 11), ("confidence", "0.5"),
    ("confidence", -0.1), ("visible", ["unlisted"]), ("extra", True),
    ("caption_idea", "word " * 9), ("notes", "word " * 16),
])
def test_strict_label(field, value):
    with pytest.raises(ValidationError):
        vision.ADAPTER.validate_json(json.dumps({**LABEL, field: value}), strict=True)


@pytest.mark.parametrize("provider", ["ollama", "gemini"])
def test_dispatch_blocks_local_vision_and_fallback(proxy, monkeypatch, provider, mock_gpu):
    monkeypatch.setenv("LABEL_PROVIDER", provider)
    calls = []

    async def invalid(*args):
        calls.append(1)
        return json.dumps({**LABEL, "notes": "word " * 16})

    monkeypatch.setattr(GeminiProvider, "generate", invalid)
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "mock-vision")
    mock_gpu.append("another owner")

    async def check(api, router):
        status = await terminal(api, await submit(api, body(2)))
        expected = "Invalid JSON output" if provider == "gemini" else "Shared GPU lock: busy"
        assert status["state"] == "failed" and expected in status["error"]
        assert len(calls) == (2 if provider == "gemini" else 0)
        assert not router.vision_cache
        with pytest.raises(ProviderError, match="Shared GPU lock"):
            await router.ollama.generate("label_frames", "", [b"frame"], {})

    asyncio.run(scenario(check))


def test_late_provider_response_after_cancel(proxy, monkeypatch):
    async def check(api, router):
        entered, released, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def delayed(*args):
            entered.set()
            try:
                await released.wait()
            except asyncio.CancelledError:
                await released.wait()
            finished.set()
            return json.dumps(LABEL)

        monkeypatch.setattr(router.gemini, "generate", delayed)
        url = await submit(api, body(4))
        await asyncio.wait_for(entered.wait(), 5)
        assert (await api.post(url + "/cancel")).json()["state"] == "cancelled"
        released.set()
        await asyncio.wait_for(finished.wait(), 5)
        assert (await api.get(url)).json() == {"state": "cancelled", "progress": 0}
        assert not router.vision_cache

    asyncio.run(scenario(check))


def test_ollama_only_vision_bounds_frames_reuses_session_and_allows_partial(proxy, monkeypatch):
    monkeypatch.setenv("LABEL_PROVIDER", "gemini")
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "qwen2.5vl:3b")
    ops, requests = [], []

    async def fake_command(self, op, token="", job=""):
        ops.append(op)
        return "ok"

    monkeypatch.setattr(vision.GpuLock if hasattr(vision, "GpuLock") else __import__("app.gpu_lock", fromlist=["GpuLock"]).GpuLock, "command", fake_command)
    monkeypatch.setattr(GeminiProvider, "generate", lambda *a: pytest.fail("Cloud Gemini must not be called"))

    call_idx = 0

    def reply(request):
        nonlocal call_idx
        assert request.url.path == "/api/chat"
        body = json.loads(request.content)
        requests.append(body)
        if body["messages"] == []:
            return httpx.Response(200, json={"done": True})
        call_idx += 1
        # Frame index 2 (2nd frame) returns invalid JSON twice so allowPartial keeps valid frames.
        if call_idx in (2, 3):
            return httpx.Response(200, json={"done": True, "message": {"content": "not json"}})
        return httpx.Response(200, json={"done": True, "message": {"content": json.dumps(LABEL)}})

    async def check():
        app = create_app(httpx.MockTransport(reply))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as api:
            req = {
                "videoId": "synthetic",
                "type": "vision_labels",
                "paths": ["proxy.mp4"],
                "params": {
                    "windows": [{"start": 0, "end": 20}],
                    "maxFrames": 4,
                    "allowPartial": True,
                    "useOllamaOnly": True,
                },
            }
            status = await terminal(api, await submit(api, req))
            assert status["state"] == "completed", status
            res = status["result"]
            assert res["requestedFrames"] == 4
            assert len(res["labels"]) == 3
            assert len(res["failedFrames"]) == 1
            assert ops == ["claim", "release"]
            assert requests[0]["options"] == {"num_ctx": 2048, "num_predict": 256, "temperature": 0, "repeat_penalty": 1.15}
            assert requests[0]["keep_alive"] == "60s"
            assert requests[-1]["keep_alive"] == 0
            assert vision.SCHEMA["properties"]["visible"]["maxItems"] == 5
            assert vision.SCHEMA["properties"]["caption_idea"]["maxLength"] == 64
            assert vision.SCHEMA["properties"]["notes"]["maxLength"] == 110

    asyncio.run(check())


def test_frame_label_deduplicates_valid_indicators_and_rejects_overlong_list():
    ok = vision.ADAPTER.validate_json(
        json.dumps({**LABEL, "visible": ["minimap", "minimap", "facecam"]}),
        strict=True,
    )
    assert ok.visible == ["minimap", "facecam"]
    with pytest.raises(ValidationError):
        vision.ADAPTER.validate_json(json.dumps({**LABEL, "visible": ["minimap"] * 6}), strict=True)

def test_explicit_cloud_vision_never_uses_ollama(proxy, monkeypatch):
    async def check(api, router):
        async def fail(*args):
            pytest.fail("Ollama/session dispatch for explicit cloud analysis")

        async def generate(operation, prompt, frames, schema):
            assert operation == "label_frames" and len(frames) == 1
            return json.dumps(LABEL)

        monkeypatch.setattr(router.ollama, "session", fail)
        monkeypatch.setattr(router, "dispatch", fail)
        monkeypatch.setattr(router.gemini, "generate", generate)
        request = body(2)
        request["params"]["provider"] = "gemini"
        result = await terminal(api, await submit(api, request))
        assert result["state"] == "completed"
        assert result["result"]["labels"][0]["label"] == LABEL

    asyncio.run(scenario(check))
