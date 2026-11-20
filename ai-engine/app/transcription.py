import os

from faster_whisper import WhisperModel

from .providers.base import ProviderError


def transcribe(path):
    device = os.getenv("WHISPER_DEVICE", "auto").strip().lower()
    if device == "cuda":
        raise ProviderError("CUDA is disabled until its executor can confirm completion under the shared GPU lock")
    if device not in {"auto", "cpu"}:
        raise ProviderError("WHISPER_DEVICE must be auto, cpu, or cuda")
    name = os.getenv("WHISPER_MODEL", "").strip() or "small"
    try:
        model = WhisperModel(name, device="cpu", compute_type="int8", local_files_only=True)
    except OSError as exc:
        raise ProviderError("Whisper model unavailable locally") from exc
    segments, _ = model.transcribe(str(path), word_timestamps=True)
    return {"words": [{"w": word.word.strip(), "s": word.start, "e": word.end,
                       "c": word.probability}
                      for segment in segments for word in segment.words or []]}
