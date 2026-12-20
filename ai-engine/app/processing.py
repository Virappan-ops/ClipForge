import asyncio
from pathlib import Path

from .gta_intelligence.vision import label_windows
from .providers.base import ProviderError
from .scenes import detect_scenes
from .schemas import MediaJob, SignalJob, VisionJob
from .signals import compute_signals
from .transcription import transcribe


def media_path(root, name, suffix):
    relative = Path(name)
    if relative.anchor or ".." in relative.parts or ":" in str(relative):
        raise ProviderError("Expected a relative path inside MEDIA_ROOT")
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path.suffix.lower() != suffix or not path.is_file():
        raise ProviderError(f"Expected an existing {suffix} file inside MEDIA_ROOT")
    return path


def process_media(root, request):
    if isinstance(request, SignalJob):
        wav = media_path(root, request.paths[0], ".wav")
        proxy = media_path(root, request.paths[1], ".mp4")
        return compute_signals(wav, proxy, request.params)
    path = media_path(root, request.paths[0], ".wav" if request.type == "transcribe" else ".mp4")
    if request.type == "transcribe":
        return transcribe(path)
    return detect_scenes(path)


async def execute_job(router, request):
    if isinstance(request, VisionJob):
        proxy = media_path(router.root, request.paths[0], ".mp4")
        return await label_windows(
            router,
            proxy,
            request.params.windows,
            max_frames=request.params.maxFrames,
            allow_partial=request.params.allowPartial,
            explicit_provider=request.params.provider,
            use_ollama_only=request.params.useOllamaOnly,
        )
    if isinstance(request, (MediaJob, SignalJob)):
        return await asyncio.to_thread(process_media, router.root, request)
    return await router.execute(request)
