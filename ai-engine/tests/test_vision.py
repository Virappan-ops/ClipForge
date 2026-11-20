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
from app.providers.ollama import OllamaProvider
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
def test_dispatch_blocks_local_vision_and_fallback(proxy, monkeypatch, provider):
    monkeypatch.setenv("LABEL_PROVIDER", provider)
    calls = []

    async def invalid(*args):
        calls.append(1)
        return json.dumps({**LABEL, "notes": "word " * 16})

    monkeypatch.setattr(GeminiProvider, "generate", invalid)
    monkeypatch.setattr(OllamaProvider, "label_frames", lambda *a: pytest.fail("Local dispatch"))

    async def check(api, router):
        status = await terminal(api, await submit(api, body(2)))
        assert status["state"] == "failed" and "shared GPU lock" in status["error"]
        if provider == "gemini":
            assert "after one retry" in status["error"]
        assert len(calls) == (2 if provider == "gemini" else 0)
        assert not router.vision_cache
        with pytest.raises(ProviderError, match="shared GPU lock"):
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
