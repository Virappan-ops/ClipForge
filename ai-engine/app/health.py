import asyncio
import subprocess

import httpx

from .providers.base import ProviderError
from .schemas import Health, ProviderHealth


def gpu_memory():
    try:
        result = subprocess.run(["nvidia-smi", "--query-gpu=memory.total,memory.free",
                                 "--format=csv,noheader,nounits", "--id=0"],
                                capture_output=True, text=True, timeout=2, check=True)
        total, free = map(int, result.stdout.strip().split(","))
        return {"total": total, "free": free}
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


async def probe(provider, authorized=True):
    names = []
    status = "unconfigured"
    if authorized:
        try:
            async with asyncio.timeout(4):
                names = await provider.inventory()
            configured = list(provider.models.values())
            if any(configured):
                status = "available" if all(m and m.removeprefix("models/") in names
                                            for m in configured) else "unavailable"
        except (httpx.HTTPError, TimeoutError, ValueError, TypeError, KeyError):
            status = "unavailable" if any(provider.models.values()) else "unconfigured"
    return ProviderHealth(status=status, availableModels=names, configuredModels=provider.models)


async def health(router):
    ollama, gemini, memory = await asyncio.gather(
        probe(router.ollama), probe(router.gemini, bool(router.gemini.key)),
        asyncio.to_thread(gpu_memory))
    if ollama.status == "available":
        try:
            if await router.ollama.gpu_lock.command("status") != "idle":
                ollama.status = "unavailable"
        except ProviderError:
            ollama.status = "unavailable"
    return Health(providers={"ollama": ollama, "gemini": gemini}, gpuMemoryMiB=memory)
