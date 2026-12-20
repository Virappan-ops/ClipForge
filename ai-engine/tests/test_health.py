import asyncio

import httpx

from app.main import create_app
from app.providers.base import ProviderError


def test_health_reports_inventory_without_selecting_model(monkeypatch):
    for name in ("OLLAMA_VISION_MODEL", "OLLAMA_TEXT_MODEL", "GEMINI_API_KEY", "GEMINI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("app.health.gpu_memory", lambda: None)
    async def unavailable_lock(self, op, token="", job=""):
        raise ProviderError("Isolated test Redis unavailable")
    monkeypatch.setattr("app.gpu_lock.GpuLock.command", unavailable_lock)
    def reply(request):
        assert request.url.path == "/api/tags"
        return httpx.Response(200, json={"models": [{"name": "installed"}]})
    async def scenario():
        app = create_app(httpx.MockTransport(reply))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app), base_url="http://engine") as api:
            data = (await api.get("/v1/health")).json()
            assert data["providers"]["ollama"] == {"status": "unconfigured",
                "configuredModels": {"vision": None, "text": None}, "availableModels": ["installed"]}
            assert data["providers"]["gemini"]["status"] == "unconfigured"
            assert data["gpuMemoryMiB"] is None
            assert data["ollamaReachable"] is True
            assert data["gpuLock"] == "unavailable"
            assert (await api.get("/health")).json()["status"] == "up"
    asyncio.run(scenario())


def test_health_distinguishes_lock_busy_recovery_and_unreachable(monkeypatch):
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "vision")
    monkeypatch.setenv("OLLAMA_TEXT_MODEL", "text")
    monkeypatch.setattr("app.health.gpu_memory", lambda: None)

    for lock_state, expected_provider_status in (("idle", "available"), ("busy", "unavailable"), ("recovery_required", "unavailable")):
        async def command(self, op, token="", job="", *, current=lock_state):
            return current

        monkeypatch.setattr("app.gpu_lock.GpuLock.command", command)

        def reply(request):
            return httpx.Response(200, json={"models": [{"name": "vision"}, {"name": "text"}]})

        async def check(state=lock_state, expected=expected_provider_status):
            app = create_app(httpx.MockTransport(reply))
            async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app), base_url="http://engine"
            ) as api:
                data = (await api.get("/v1/health")).json()
                assert data["gpuLock"] == state
                assert data["ollamaReachable"] is True
                assert data["providers"]["ollama"]["status"] == expected

        asyncio.run(check())

    def down_reply(request):
        raise httpx.ConnectError("connection refused")

    async def check_down():
        app = create_app(httpx.MockTransport(down_reply))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://engine"
        ) as api:
            data = (await api.get("/v1/health")).json()
            assert data["ollamaReachable"] is False
            assert data["providers"]["ollama"]["status"] == "unavailable"

    asyncio.run(check_down())
