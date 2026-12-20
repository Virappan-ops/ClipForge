import asyncio
import os
from base64 import b64encode
from contextvars import ContextVar

import httpx

from .base import JsonProvider, ProviderError

_ACTIVE_GPU_SESSION: ContextVar[dict | None] = ContextVar("ollama_gpu_session", default=None)


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _error_detail(response: httpx.Response) -> str | None:
    try:
        payload = response.json()
    except ValueError:
        return None
    if isinstance(payload, dict) and payload.get("error"):
        return str(payload["error"])
    return None


class OllamaProvider(JsonProvider):
    def __init__(
        self,
        client,
        url,
        vision,
        text,
        gpu_lock=None,
        *,
        num_ctx: int | None = None,
        vision_num_predict: int | None = None,
        text_num_predict: int | None = None,
        vision_timeout: float | None = None,
        text_timeout: float | None = None,
        batch_keep_alive: str | int | None = None,
    ):
        self.client = client
        self.url = url.rstrip("/")
        self.models = {"vision": vision, "text": text}
        self.gpu_lock = gpu_lock
        self.num_ctx = num_ctx if num_ctx is not None else _env_int("OLLAMA_NUM_CTX", 2048)
        self.vision_num_predict = (
            vision_num_predict
            if vision_num_predict is not None
            else _env_int("OLLAMA_VISION_NUM_PREDICT", 256)
        )
        self.text_num_predict = (
            text_num_predict
            if text_num_predict is not None
            else _env_int("OLLAMA_TEXT_NUM_PREDICT", 768)
        )
        self.vision_timeout = (
            vision_timeout
            if vision_timeout is not None
            else _env_float("OLLAMA_VISION_TIMEOUT_SECONDS", 90.0)
        )
        self.text_timeout = (
            text_timeout
            if text_timeout is not None
            else _env_float("OLLAMA_TEXT_TIMEOUT_SECONDS", 150.0)
        )
        self.batch_keep_alive = (
            batch_keep_alive
            if batch_keep_alive is not None
            else (os.getenv("OLLAMA_BATCH_KEEP_ALIVE") or "60s")
        )

    def timeout_for(self, operation: str) -> float:
        return self.vision_timeout if operation == "label_frames" else self.text_timeout

    def options_for(self, operation: str) -> dict[str, int | float]:
        num_predict = self.vision_num_predict if operation == "label_frames" else self.text_num_predict
        return {
            "num_ctx": self.num_ctx,
            "num_predict": num_predict,
            "temperature": 0,
            "repeat_penalty": 1.15,
        }

    async def inventory(self):
        response = await self.client.get(self.url + "/api/tags", timeout=3)
        response.raise_for_status()
        return [item["name"] for item in response.json()["models"]]

    async def unload(self, model: str):
        response = await self.client.post(
            self.url + "/api/chat",
            json={"model": model, "messages": [], "stream": False, "keep_alive": 0},
            timeout=15.0,
        )
        detail = _error_detail(response)
        if detail:
            raise ProviderError(f"Ollama unload failed: {detail}")
        response.raise_for_status()

    async def session(self, job_name: str, kind: str, work, *, total_calls: int | None = None):
        if kind not in ("vision", "text"):
            raise ValueError(f"Unsupported Ollama session kind: {kind}")
        model = self.models[kind]
        if not model:
            raise ProviderError("Ollama model is unconfigured for this task")
        if self.gpu_lock is None:
            raise ProviderError("Shared GPU lock unavailable")

        current = _ACTIVE_GPU_SESSION.get()
        if current is not None and current["owner"] is self:
            if current["kind"] != kind:
                raise ProviderError("Cannot switch Ollama model inside an active GPU lock session")
            return await work()

        async def guarded_session():
            state = {
                "owner": self,
                "kind": kind,
                "model": model,
                "remaining": total_calls,
                "keep_alive_warm": False,
            }
            token = _ACTIVE_GPU_SESSION.set(state)
            try:
                result = await work()
            finally:
                _ACTIVE_GPU_SESSION.reset(token)
            if state["keep_alive_warm"]:
                await self.unload(model)
            return result

        return await self.gpu_lock.run(job_name, guarded_session)

    async def _chat(self, model: str, operation: str, message: dict, schema, keep_alive):
        response = await self.client.post(
            self.url + "/api/chat",
            json={
                "model": model,
                "messages": [message],
                "format": schema,
                "stream": False,
                "keep_alive": keep_alive,
                "options": self.options_for(operation),
            },
        )
        detail = _error_detail(response)
        if detail:
            raise ProviderError(f"Ollama error: {detail}")
        response.raise_for_status()
        data = response.json()
        if data.get("done") is not True:
            raise ProviderError("Ollama completion uncertain; manual GPU recovery required")
        return data

    async def generate(self, operation, prompt, frames, schema):
        kind = "vision" if operation == "label_frames" else "text"
        model = self.models[kind]
        if not model:
            raise ProviderError("Ollama model is unconfigured for this task")
        message = {"role": "user", "content": prompt}
        if frames:
            message["images"] = [b64encode(frame).decode("ascii") for frame in frames]
        if self.gpu_lock is None:
            raise ProviderError("Shared GPU lock unavailable")

        active = _ACTIVE_GPU_SESSION.get()
        if active is not None and active["owner"] is self:
            if active["kind"] != kind:
                raise ProviderError("Cannot switch Ollama model inside an active GPU lock session")
            if active["remaining"] is not None:
                active["remaining"] -= 1
                is_final = active["remaining"] <= 0
            else:
                is_final = False
            keep_alive = 0 if is_final else self.batch_keep_alive
            active["keep_alive_warm"] = keep_alive != 0
            result = await self._chat(model, operation, message, schema, keep_alive)
            return result["message"]["content"]

        task = asyncio.current_task()
        job_name = task.get_name() if task is not None else "ollama-job"

        async def completed_request():
            return await self._chat(model, operation, message, schema, 0)

        result = await self.gpu_lock.run(job_name, completed_request)
        return result["message"]["content"]
