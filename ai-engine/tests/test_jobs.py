import asyncio

import httpx

from app.main import create_app


def test_job_lifecycle(monkeypatch):
    monkeypatch.setenv("WRITE_PROVIDER", "ollama")
    monkeypatch.setenv("OLLAMA_TEXT_MODEL", "fixture")
    async def scenario():
        gate = asyncio.Event()
        async def reply(request):
            await gate.wait()
            return httpx.Response(200, json={"message": {"content": '{"text":"sample"}'}})
        app = create_app(httpx.MockTransport(reply))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app), base_url="http://engine") as api:
            body = {"type": "write", "videoId": "v", "paths": [],
                    "params": {"task": "caption", "style": "plain", "context": {}}}
            created = await api.post("/v1/jobs", json=body)
            assert created.status_code == 202
            url = "/v1/jobs/" + created.json()["jobId"]
            await asyncio.sleep(0)
            assert (await api.get(url)).json()["state"] == "running"
            assert (await api.post(url + "/cancel")).json()["state"] == "cancelled"
            gate.set()
            second = await api.post("/v1/jobs", json=body)
            await asyncio.sleep(0)
            result = (await api.get("/v1/jobs/" + second.json()["jobId"])).json()
            assert result == {"state": "completed", "progress": 100, "result": {"text": "sample"},
                              "designation": "AI SUGGESTED"}
            assert (await api.get(url)).json()["state"] == "cancelled"
            assert (await api.get("/v1/jobs/00000000-0000-0000-0000-000000000000")).status_code == 404
            assert (await api.post("/v1/jobs", json={**body, "type": "transcribe"})).status_code == 422
    asyncio.run(scenario())
