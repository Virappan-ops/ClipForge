import asyncio
from base64 import b64encode

from .base import JsonProvider, ProviderError


class OllamaProvider(JsonProvider):
    def __init__(self, client, url, vision, text, gpu_lock=None):
        self.client = client
        self.url = url.rstrip("/")
        self.models = {"vision": vision, "text": text}
        self.gpu_lock = gpu_lock

    async def inventory(self):
        response = await self.client.get(self.url + "/api/tags", timeout=3)
        response.raise_for_status()
        return [item["name"] for item in response.json()["models"]]

    async def generate(self, operation, prompt, frames, schema):
        model = self.models["vision" if operation == "label_frames" else "text"]
        if not model:
            raise ProviderError("Ollama model is unconfigured for this task")
        message = {"role": "user", "content": prompt}
        if frames:
            message["images"] = [b64encode(frame).decode("ascii") for frame in frames]
        if self.gpu_lock is None:
            raise ProviderError("Shared GPU lock unavailable")

        async def completed_request():
            response = await self.client.post(self.url + "/api/chat", json={
                "model": model, "messages": [message], "format": schema,
                "stream": False, "keep_alive": 0})
            response.raise_for_status()
            data = response.json()
            if data.get("done") is not True:
                raise ProviderError("Ollama completion uncertain; manual GPU recovery required")
            return data

        result = await self.gpu_lock.run(asyncio.current_task().get_name(), completed_request)
        return result["message"]["content"]
