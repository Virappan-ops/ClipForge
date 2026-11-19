import asyncio
from base64 import b64encode
from urllib.parse import quote

from .base import JsonProvider, ProviderError


class GeminiProvider(JsonProvider):
    url = "https://generativelanguage.googleapis.com/v1beta/models"

    def __init__(self, client, key, model):
        self.client = client
        self.key = key
        self.models = {"model": model}
        self.lock = asyncio.Lock()
        self.next_request = 0.0

    async def inventory(self):
        names = []
        params = {}
        while True:
            response = await self.client.get(self.url, params=params,
                headers={"x-goog-api-key": self.key}, timeout=3)
            response.raise_for_status()
            page = response.json()
            names.extend(m["name"].removeprefix("models/") for m in page.get("models", [])
                         if "generateContent" in m.get("supportedGenerationMethods", []))
            if not page.get("nextPageToken"):
                return names
            params = {"pageToken": page["nextPageToken"]}

    async def generate(self, operation, prompt, frames, schema):
        model = self.models["model"]
        if not self.key or not model:
            raise ProviderError("Gemini credentials or model unconfigured")
        parts = [{"text": prompt}]
        for frame in frames:
            mime = "image/png" if frame.startswith(b"\x89PNG") else "image/jpeg"
            parts.append({"inlineData": {"mimeType": mime, "data": b64encode(frame).decode("ascii")}})
        async with self.lock:
            loop = asyncio.get_running_loop()
            await asyncio.sleep(max(0, self.next_request - loop.time()))
            self.next_request = loop.time() + 1
        response = await self.client.post(self.url + "/" + quote(model.removeprefix("models/"), safe="")
            + ":generateContent", headers={"x-goog-api-key": self.key},
            json={"contents": [{"role": "user", "parts": parts}], "generationConfig": {
                "responseMimeType": "application/json", "responseJsonSchema": schema}})
        response.raise_for_status()
        parts = response.json()["candidates"][0]["content"]["parts"]
        return "".join(p["text"] for p in parts if not p.get("thought"))
