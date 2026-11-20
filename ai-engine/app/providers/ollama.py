import asyncio

from .base import JsonProvider, ProviderError

VISION_BLOCKED = "Local Ollama vision unavailable until a shared GPU lock exists"


class OllamaProvider(JsonProvider):
    def __init__(self, client, url, vision, text):
        self.client = client
        self.url = url.rstrip("/")
        self.models = {"vision": vision, "text": text}
        self.lock = asyncio.Lock()

    async def inventory(self):
        response = await self.client.get(self.url + "/api/tags", timeout=3)
        response.raise_for_status()
        return [item["name"] for item in response.json()["models"]]

    async def generate(self, operation, prompt, frames, schema):
        if operation == "label_frames" or frames:
            raise ProviderError(VISION_BLOCKED)
        model = self.models["text"]
        if not model:
            raise ProviderError("Ollama model is unconfigured for this task")
        message = {"role": "user", "content": prompt}
        async with self.lock:
            response = await self.client.post(self.url + "/api/chat", json={
                "model": model, "messages": [message], "format": schema,
                "stream": False, "keep_alive": 0})
            response.raise_for_status()
            return response.json()["message"]["content"]
