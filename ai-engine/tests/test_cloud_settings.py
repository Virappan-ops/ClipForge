import asyncio
import json
import os
import subprocess
from types import SimpleNamespace

import httpx
import pytest

from app.core.settings import listen_address
from app.gpu_lock import GpuLock
from app.gpu_recovery import find_active_executors
from app.gta_intelligence.vision import ADAPTER, SCHEMA
from app.providers.router import Router
from app.scoring import RANK_ROWS


def test_cloud_service_url_does_not_implicitly_bind_publicly(monkeypatch):
    monkeypatch.setenv("AI_ENGINE_URL", "http://ai-engine:8000")
    monkeypatch.delenv("AI_ENGINE_BIND_HOST", raising=False)
    assert listen_address() == ("127.0.0.1", 8000)
    monkeypatch.setenv("AI_ENGINE_BIND_HOST", "0.0.0.0")
    assert listen_address() == ("0.0.0.0", 8000)
    monkeypatch.setenv("AI_ENGINE_BIND_HOST", "untrusted.example")
    with pytest.raises(ValueError):
        listen_address()


def test_local_bind_and_url_validation_remain_explicit(monkeypatch):
    monkeypatch.delenv("AI_ENGINE_BIND_HOST", raising=False)
    monkeypatch.setenv("AI_ENGINE_URL", "http://localhost:8000")
    assert listen_address() == ("localhost", 8000)
    monkeypatch.setenv("AI_ENGINE_URL", "http://user:secret@ai-engine:8000")
    with pytest.raises(ValueError):
        listen_address()


def test_gemini_vision_and_rank_work_without_ollama_or_gpu(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GEMINI_MODEL", "test-model")

    async def forbidden(*args, **kwargs):
        raise AssertionError("Cloud execution attempted the local GPU")

    monkeypatch.setattr(GpuLock, "command", forbidden)
    replies = iter([
        {"event": "none", "intensity": 0, "confidence": 1.0, "visible": [],
         "caption_idea": "Synthetic frame", "notes": "No gameplay event"},
        [{"id": "candidate-1", "hook": 0.5, "flow": 0.5, "payoff": 0.5, "reason": "Synthetic"}],
    ])

    def reply(request):
        assert request.url.host == "generativelanguage.googleapis.com"
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": json.dumps(next(replies))}]}}]})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            router = Router(client, GpuLock(None))
            label = await router.dispatch("gemini", "label_frames", ([b"fixture"], "Classify", SCHEMA, ADAPTER))
            assert label["event"] == "none"
            ranked = await router.gemini.validated("rank", "Rank candidate-1", [], RANK_ROWS.json_schema(), RANK_ROWS)
            assert ranked[0]["id"] == "candidate-1"

    asyncio.run(run())


@pytest.mark.skipif(os.name != 'nt', reason='Windows process inventory contract')
def test_failed_executor_inspection_is_not_proof_of_quiescence(monkeypatch):
    monkeypatch.setattr(subprocess, 'run', lambda *args, **kwargs: SimpleNamespace(returncode=1, stdout=''))
    with pytest.raises(RuntimeError, match='quiescence cannot be confirmed'):
        find_active_executors()
