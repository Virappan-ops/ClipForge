import asyncio
import hashlib
import os
from collections import OrderedDict
from pathlib import Path

from .base import ProviderError
from .gemini import GeminiProvider
from .ollama import VISION_BLOCKED, OllamaProvider


def configured(name):
    return os.getenv(name, "").strip() or None


def load_frames(root, paths):
    frames = []
    for relative in paths:
        candidate = Path(relative)
        if candidate.is_absolute() or candidate.drive:
            raise ValueError("Expected relative keyframe path")
        path = (root / candidate).resolve()
        if not path.is_relative_to(root) or path.suffix.lower() not in {".jpg", ".jpeg", ".png"}:
            raise ValueError("Invalid keyframe path")
        with path.open("rb") as stream:
            frame = stream.read(2_000_001)
        if len(frame) > 2_000_000 or not frame.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")):
            raise ValueError("Invalid keyframe")
        frames.append(frame)
    return frames


class Router:
    def __init__(self, client):
        self.ollama = OllamaProvider(client, configured("OLLAMA_URL") or "http://localhost:11434",
                                     configured("OLLAMA_VISION_MODEL"), configured("OLLAMA_TEXT_MODEL"))
        self.gemini = GeminiProvider(client, configured("GEMINI_API_KEY"), configured("GEMINI_MODEL"))
        self.selection = {op: configured(var) or "ollama" for op, var in
                          [("label_frames", "LABEL_PROVIDER"), ("rank", "RANK_PROVIDER"),
                           ("write", "WRITE_PROVIDER")]}
        self.root = (Path(__file__).resolve().parents[3] / (configured("MEDIA_ROOT") or "media")).resolve()
        self.cache = OrderedDict()
        self.vision_cache = OrderedDict()

    async def execute(self, job):
        provider_name = self.selection[job.type]
        if provider_name not in {"gemini", "ollama"}:
            raise ProviderError("Invalid provider selection")
        params = job.params
        key = None
        if params.cache:
            key = (provider_name, job.type, params.cache.videoHash, params.cache.timestamp,
                   params.cache.promptVersion, hashlib.sha256(job.model_dump_json().encode()).digest())
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key]
        if job.type == "label_frames":
            frames = await asyncio.to_thread(load_frames, self.root, job.paths)
            args = (frames, params.prompt, params.output_schema)
        elif job.type == "rank":
            args = (params.items, params.instructions)
        else:
            args = (params.task, params.context, params.style)
        return await self.dispatch(provider_name, job.type, args, key)

    async def dispatch(self, provider_name, operation, args, key=None):
        if provider_name == "gemini":
            try:
                return await self._cached_call(self.gemini, operation, args, key)
            except ProviderError as exc:
                if operation == "label_frames":
                    raise ProviderError(f"{exc}. {VISION_BLOCKED}") from exc
        elif provider_name != "ollama":
            raise ProviderError("Invalid provider selection")
        if operation == "label_frames":
            raise ProviderError(VISION_BLOCKED)
        return await self._cached_call(self.ollama, operation, args, key)

    async def _cached_call(self, provider, operation, args, key):
        result = await getattr(provider, operation)(*args)
        if key:
            self.cache[key] = result
            if len(self.cache) > 128:
                self.cache.popitem(last=False)
        return result
