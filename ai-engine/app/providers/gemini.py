import asyncio
import os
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
        production = os.getenv("NODE_ENV") == "production"
        self.requests_per_minute = int(os.getenv("GEMINI_REQUESTS_PER_MINUTE") or (10 if production else 60))
        self.max_output_tokens = int(os.getenv("GEMINI_MAX_OUTPUT_TOKENS") or (4096 if production else 0))
        if not 1 <= self.requests_per_minute <= 60 or not 0 <= self.max_output_tokens <= 8192:
            raise ValueError("Gemini request rate must be 1–60/minute and output token cap 0–8192")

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
            self.next_request = loop.time() + 60 / self.requests_per_minute
        generation = {"responseMimeType": "application/json", "responseJsonSchema": schema}
        if self.max_output_tokens:
            generation["maxOutputTokens"] = self.max_output_tokens
        response = await self.client.post(self.url + "/" + quote(model.removeprefix("models/"), safe="")
            + ":generateContent", headers={"x-goog-api-key": self.key},
            json={"contents": [{"role": "user", "parts": parts}], "generationConfig": generation})
        if response.is_error:
            reason = {400: "invalid request or key", 401: "invalid credentials", 403: "permission denied",
                      404: "model unavailable", 429: "rate or quota limit reached",
                      503: "provider temporarily unavailable"}.get(
                          response.status_code, "provider unavailable")
            raise ProviderError(f"Gemini HTTP {response.status_code}: {reason}")
        response.raise_for_status()
        candidates = response.json().get("candidates") or []
        parts = (candidates[0].get("content") or {}).get("parts") or [] if candidates else []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
        if not text.strip():
            raise ValueError("Empty Gemini response")
        return text
