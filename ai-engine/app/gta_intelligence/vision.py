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
from ..providers.ollama import VISION_BLOCKED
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
    visible: list[Indicator]
    caption_idea: str
    notes: str

    @field_validator("caption_idea", "notes")
    @classmethod
    def word_limit(cls, value, info):
        limit = 8 if info.field_name == "caption_idea" else 15
        if len(value.split()) > limit:
            raise ValueError(f"{info.field_name} exceeds {limit} words")
        return value


ADAPTER = TypeAdapter(FrameLabel)
SCHEMA = ADAPTER.json_schema()


def plan_frames(proxy, windows, limit):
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
    indices = set()
    for window in windows:
        if window.end > count / fps:
            raise ProviderError("Candidate window exceeds proxy duration")
        target = Fraction(str(window.start)) * rate
        end = Fraction(str(window.end)) * rate
        while target < end:
            index = math.ceil(target)
            if index < end and index < count:
                indices.add(index)
                if len(indices) > limit:
                    raise ProviderError(f"Candidate windows exceed max_frames_per_job={limit}")
            target += 2 * rate
    return [(index, float(index / rate)) for index in sorted(indices)]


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


async def label_windows(router, proxy, windows):
    version = CONFIG["promptVersion"]
    limit = CONFIG["max_frames_per_job"]
    samples = await asyncio.to_thread(plan_frames, proxy, windows, limit)
    provider = router.selection["label_frames"]
    if samples and provider == "ollama":
        raise ProviderError(VISION_BLOCKED)
    digest = await asyncio.to_thread(proxy_hash, proxy)
    cache = router.vision_cache
    labels = []
    for index, timestamp in samples:
        key = (digest, timestamp, version)
        if key in cache:
            label = cache[key]
            cache.move_to_end(key)
        else:
            jpeg = await asyncio.to_thread(read_jpeg, proxy, index)
            label = await router.dispatch(provider, "label_frames", ([jpeg], PROMPT, SCHEMA, ADAPTER))
            if asyncio.current_task().cancelling():
                raise asyncio.CancelledError
            cache[key] = label
            if len(cache) > limit:
                cache.popitem(last=False)
        entry = {"frameIndex": index, "timestamp": timestamp, "label": label}
        if EVENTS.get(label["event"], {}).get("tier") == "C":
            entry["confidenceLabel"] = "LOW-CONFIDENCE"
        labels.append(entry)
    return {"videoHash": digest, "promptVersion": version, "labels": labels}
