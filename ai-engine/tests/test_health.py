import asyncio

import httpx

from app.main import create_app


def test_health_reports_inventory_without_selecting_model(monkeypatch):
    for name in ("OLLAMA_VISION_MODEL", "OLLAMA_TEXT_MODEL", "GEMINI_API_KEY", "GEMINI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("app.health.gpu_memory", lambda: None)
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
            assert (await api.get("/health")).json()["status"] == "up"
    asyncio.run(scenario())
