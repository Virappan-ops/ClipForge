import asyncio
from pathlib import Path

from .providers.base import ProviderError
from .scenes import detect_scenes
from .schemas import MediaJob
from .transcription import transcribe


def process_media(root, request):
    relative = Path(request.paths[0])
    if relative.anchor or ".." in relative.parts or ":" in str(relative):
        raise ProviderError("Expected a relative path inside MEDIA_ROOT")
    path = (root / relative).resolve()
    suffix = ".wav" if request.type == "transcribe" else ".mp4"
    if not path.is_relative_to(root) or path.suffix.lower() != suffix or not path.is_file():
        raise ProviderError(f"Expected an existing {suffix} file inside MEDIA_ROOT")
    if request.type == "transcribe":
        return transcribe(path)
    return detect_scenes(path)


async def execute_job(router, request):
    if isinstance(request, MediaJob):
        return await asyncio.to_thread(process_media, router.root, request)
    return await router.execute(request)
