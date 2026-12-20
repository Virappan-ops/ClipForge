import asyncio
import hashlib
import json
import math
from fractions import Fraction
from pathlib import Path
from typing import Literal

import cv2
from pydantic import Field, TypeAdapter, field_validator

from ..providers.base import ProviderError
from ..schemas import StrictModel

HERE = Path(__file__).resolve().parent
EVENTS = {row["id"]: row for row in json.loads((HERE / "config/events.gta6.json").read_text("utf-8"))}
CONFIG = json.loads((HERE.parent / "prompts/vision-label.v1.json").read_text("utf-8"))
PROMPT = CONFIG["prompt"] + " Allowed events: " + ", ".join([*EVENTS, "none"])
Event = Literal[*EVENTS, "none"]
Indicator = Literal["wanted_indicator", "police_vehicle", "minimap", "facecam", "overlay_text"]


class FrameLabel(StrictModel):
    event: Event
    intensity: float = Field(ge=0, le=10, allow_inf_nan=False)
    confidence: float = Field(ge=0, le=1, allow_inf_nan=False)
    visible: list[Indicator] = Field(max_length=5)
    caption_idea: str = Field(max_length=64)
    notes: str = Field(max_length=110)

    @field_validator("visible")
    @classmethod
    def unique_indicators(cls, value):
        return list(dict.fromkeys(value))

    @field_validator("caption_idea", "notes")
    @classmethod
    def word_limit(cls, value, info):
        limit = 8 if info.field_name == "caption_idea" else 15
        if len(value.split()) > limit:
            raise ValueError(f"{info.field_name} exceeds {limit} words")
        return value


ADAPTER = TypeAdapter(FrameLabel)
SCHEMA = ADAPTER.json_schema()


def select_samples(samples, max_frames):
    if max_frames is None or len(samples) <= max_frames:
        return samples
    if max_frames == 1:
        return [samples[len(samples) // 2]]
    span = len(samples) - 1
    return [samples[round(i * span / (max_frames - 1))] for i in range(max_frames)]


def plan_frames(proxy, windows, limit, max_frames=None):
    # T04 ingest proxies are constant-frame-rate. Only inspect headers here.
    cap = cv2.VideoCapture(str(proxy))
    try:
        fps = cap.get(cv2.CAP_PROP_FPS)
        count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if not cap.isOpened() or not math.isfinite(fps) or fps <= 0 or count <= 0:
            raise ProviderError("Invalid proxy frame metadata")
    finally:
        cap.release()
    rate = Fraction(str(fps))
    budget = min(limit, max_frames) if max_frames is not None else limit
    indices = set()
    # First validate all window bounds against proxy duration
    for window in windows:
        if window.end > count / fps:
            raise ProviderError("Candidate window exceeds proxy duration")

    # Collect dense 2s candidates when total windows fit comfortably, otherwise
    # distribute samples across windows proportionally without overflowing max_frames_per_job.
    ordered_windows = sorted(
        windows,
        key=lambda w: (-(w.score if w.score is not None else 0.0), w.start),
    )
    estimated_dense = sum(max(1, math.ceil((w.end - w.start) / 2)) for w in ordered_windows)
    if max_frames is None or estimated_dense <= limit:
        for window in ordered_windows:
            target = Fraction(str(window.start)) * rate
            end = Fraction(str(window.end)) * rate
            while target < end:
                index = math.ceil(target)
                if index < end and index < count:
                    indices.add(index)
                    if max_frames is None and len(indices) > limit:
                        raise ProviderError(f"Candidate windows exceed max_frames_per_job={limit}")
                target += 2 * rate
        samples = [(index, float(index / rate)) for index in sorted(indices)]
        return select_samples(samples, max_frames)

    # Long video or many candidate windows: pick balanced frames per window within budget
    if not ordered_windows or budget <= 0:
        return []
    per_window = max(1, budget // len(ordered_windows))
    for window in ordered_windows:
        if len(indices) >= budget:
            break
        start_f = math.ceil(Fraction(str(window.start)) * rate)
        end_f = min(count - 1, math.floor(Fraction(str(window.end)) * rate))
        if end_f <= start_f:
            if 0 <= start_f < count:
                indices.add(start_f)
            continue
        take = min(per_window, budget - len(indices))
        if take == 1:
            indices.add((start_f + end_f) // 2)
        else:
            span = end_f - start_f
            for i in range(take):
                indices.add(start_f + round(i * span / (take - 1)))
    return [(index, float(index / rate)) for index in sorted(indices)][:budget]


def proxy_hash(proxy):
    with proxy.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_jpeg(proxy, index):
    # Each blocking read owns its decoder even if its awaiting job is cancelled.
    cap = cv2.VideoCapture(str(proxy))
    try:
        if index and not cap.set(cv2.CAP_PROP_POS_FRAMES, index):
            raise ProviderError("Proxy frame seek failed")
        ok, frame = cap.read()
        if not ok or cap.get(cv2.CAP_PROP_POS_FRAMES) != index + 1:
            raise ProviderError("Requested proxy frame unavailable")
        ok, jpeg = cv2.imencode(".jpg", frame)
        if not ok:
            raise ProviderError("Keyframe encoding failed")
        return jpeg.tobytes()
    finally:
        cap.release()


async def label_windows(
    router,
    proxy,
    windows,
    *,
    max_frames=None,
    allow_partial=False,
    use_ollama_only=False,
    explicit_provider=None,
):
    version = CONFIG["promptVersion"]
    limit = CONFIG["max_frames_per_job"]
    samples = await asyncio.to_thread(plan_frames, proxy, windows, limit, max_frames)
    provider = "ollama" if use_ollama_only else (explicit_provider or router.selection["label_frames"])
    digest = await asyncio.to_thread(proxy_hash, proxy)
    cache = router.vision_cache
    labels_by_index = {}
    pending = []
    for index, timestamp in samples:
        key = (provider, explicit_provider, use_ollama_only, digest, timestamp, version)
        if key in cache:
            label = cache[key]
            cache.move_to_end(key)
            labels_by_index[index] = (timestamp, label)
        else:
            pending.append((index, timestamp, key))

    failed_frames = []

    def cache_store(key, label):
        cache[key] = label
        if len(cache) > limit:
            cache.popitem(last=False)

    async def process_one(index, timestamp, key, jpeg):
        try:
            if explicit_provider == "gemini" and provider == "gemini":
                if len(jpeg) > 2_000_000:
                    raise ProviderError("Selected frame exceeds Gemini upload limit")
                label = await router.gemini.label_frames([jpeg], PROMPT, SCHEMA, ADAPTER)
            else:
                label = await router.dispatch(provider, "label_frames", ([jpeg], PROMPT, SCHEMA, ADAPTER))
        except ProviderError as error:
            if allow_partial and "Invalid JSON output" in str(error):
                failed_frames.append({"frameIndex": index, "timestamp": timestamp, "error": str(error)})
                return
            raise
        if asyncio.current_task() and asyncio.current_task().cancelling():
            raise asyncio.CancelledError
        cache_store(key, label)
        labels_by_index[index] = (timestamp, label)

    if pending:
        if provider == "ollama":
            decoded = []
            for index, timestamp, key in pending:
                jpeg = await asyncio.to_thread(read_jpeg, proxy, index)
                decoded.append((index, timestamp, key, jpeg))

            async def run_batch():
                for index, timestamp, key, jpeg in decoded:
                    await process_one(index, timestamp, key, jpeg)

            task = asyncio.current_task()
            job_name = task.get_name() if task is not None else "vision-labels"
            await router.ollama.session(job_name, "vision", run_batch, total_calls=len(decoded))
        else:
            for index, timestamp, key in pending:
                jpeg = await asyncio.to_thread(read_jpeg, proxy, index)
                await process_one(index, timestamp, key, jpeg)

    labels = []
    for index, _ in samples:
        if index not in labels_by_index:
            continue
        timestamp, label = labels_by_index[index]
        entry = {"frameIndex": index, "timestamp": timestamp, "label": label}
        if EVENTS.get(label["event"], {}).get("tier") == "C":
            entry["confidenceLabel"] = "LOW-CONFIDENCE"
        labels.append(entry)

    model_used = (
        router.gemini.models.get("model")
        if provider == "gemini"
        else router.ollama.models.get("vision")
    )
    sampled_windows = sum(
        1 for w in windows if any(w.start <= ts < w.end for _, ts in samples)
    )
    result = {
        "videoHash": digest,
        "promptVersion": version,
        "labels": labels,
        "providerUsed": provider,
        "modelUsed": model_used,
        "coverage": {
            "sampledWindows": sampled_windows,
            "totalWindows": len(windows),
        },
    }
    if allow_partial or max_frames is not None:
        result["requestedFrames"] = len(samples)
        result["failedFrames"] = failed_frames
    return result
