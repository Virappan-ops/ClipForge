"""CPU-only, per-second features for constant-frame-rate ingest proxies."""

import json
import math
import re
import wave
from decimal import Decimal
from pathlib import Path

import cv2
import numpy as np

from .providers.base import ProviderError

CONFIG = json.loads((Path(__file__).parent / "config/signals.v1.json").read_text())


def normalized(values):
    values = np.asarray(values, dtype=float)
    if not values.size or values.max() == values.min():
        return np.zeros_like(values)
    return (values - values.min()) / np.ptp(values)


def motion_signal(proxy):
    capture = cv2.VideoCapture(str(proxy))
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        if not math.isfinite(fps) or fps <= 0:
            raise ProviderError("Invalid proxy frame rate")
        expected = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
        previous = None
        sums, counts = [], []
        frames = 0
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            second = math.floor(frames / fps)
            while len(sums) <= second:
                sums.append(0.0)
                counts.append(0)
            small = cv2.resize(frame, (96, 54), interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            if previous is not None:
                sums[second] += float(cv2.absdiff(gray, previous).mean())
                counts[second] += 1
            previous = gray
            frames += 1
        if not frames or (expected > 0 and frames != expected):
            raise ProviderError("Incomplete proxy decode")
        duration = frames / fps
        bins = math.ceil(duration)
        means = [s / max(n, 1) for s, n in zip(sums, counts, strict=True)]
        return duration, normalized(means + [0.0] * (bins - len(means)))
    finally:
        capture.release()


def audio_signal(path, duration):
    rms, flux = [], []
    previous = None
    taper = np.hanning(320)
    with wave.open(str(path), "rb") as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000):
            raise ProviderError("Expected mono 16-bit PCM WAV at 16 kHz")
        remaining = min(wav.getnframes(), math.ceil(duration * 16000))
        while remaining:
            count = min(remaining, 16000)
            samples = np.frombuffer(wav.readframes(count), dtype="<i2").astype(float) / 32768
            if len(samples) != count:
                raise ProviderError("Incomplete WAV decode")
            rms.append(np.sqrt(np.mean(samples ** 2)))
            padded = np.pad(samples, (0, -count % 320))
            spectra = np.abs(np.fft.rfft(padded.reshape(-1, 320) * taper, axis=1))
            changes = np.diff(spectra, axis=0, prepend=[previous if previous is not None else spectra[0]])
            flux.append(np.maximum(changes, 0).mean())
            previous = spectra[-1]
            remaining -= count
    return (normalized(rms) + normalized(flux)) / 2


def transcript_signal(words, duration):
    features = np.zeros((4, math.ceil(duration)))
    for word in words:
        if word.s >= duration:
            continue
        second = int(word.s)
        tokens = re.findall(r"\w+", word.w.casefold())
        features[0, second] += word.w.count("!")
        features[1, second] += sum(t in CONFIG["hype_tokens"] for t in tokens)
        features[2, second] += sum(t in CONFIG["laughter_tokens"] for t in tokens)
        features[3, second] += 1
    features[3, -1] /= duration - (features.shape[1] - 1)
    return np.mean([normalized(row) for row in features], axis=0)


def select_nms(windows, limit, maximum_overlap):
    accepted = []
    intervals = []
    fraction = Decimal(str(maximum_overlap))
    for window in sorted(windows, key=lambda w: (-w["score"], w["start"])):
        if len(accepted) >= limit:
            break
        start, end = Decimal(str(window["start"])), Decimal(str(window["end"]))
        for other_start, other_end in intervals:
            intersection = min(end, other_end) - max(start, other_start)
            if intersection > fraction * min(end - start, other_end - other_start):
                break
        else:
            accepted.append(window)
            intervals.append((start, end))
    return accepted


def candidates(curve, duration):
    width = min(CONFIG["window_seconds"], duration)
    windows = []
    i = 0
    while i < len(curve):
        first = i
        score = curve[i]
        while i + 1 < len(curve) and curve[i + 1] == score:
            i += 1
        if (score > CONFIG["minimum_peak"] and (first == 0 or score > curve[first - 1])
                and (i + 1 == len(curve) or score > curve[i + 1])):
            center = (first + min(first + 1, duration)) / 2
            start = max(0, min(center - width / 2, duration - width))
            windows.append({"start": start, "end": start + width, "score": float(score)})
        i += 1
    limit = math.ceil(duration * CONFIG["candidates_per_hour"] / 3600)
    return select_nms(windows, limit, CONFIG["maximum_overlap"])


def compute_signals(wav, proxy, params):
    duration, motion = motion_signal(proxy)
    bins = math.ceil(duration)
    audio = audio_signal(wav, duration)
    observed = len(audio)
    audio = np.pad(audio, (0, bins - observed))
    weights = CONFIG["edited_youtube"]
    signals = {"audio_energy": audio.tolist(), "motion": motion.tolist()}
    numerator = weights["motion"] * motion + weights["audio"] * audio
    denominator = np.full(bins, weights["motion"])
    denominator[:observed] += weights["audio"]
    if params.words is not None:
        transcript = transcript_signal(params.words, duration)
        signals["transcript_hype"] = transcript.tolist()
        numerator += weights["transcript"] * transcript
        denominator += weights["transcript"]
    if params.chat is not None:
        counts = np.zeros(bins)
        for timestamp in params.chat:
            if timestamp < duration:
                counts[int(timestamp)] += 1
        signals["chat_spike"] = normalized(counts).tolist()
    curve = np.clip(numerator / denominator, 0, 1)
    return {"version": CONFIG["version"], "duration": duration, "audioObservedBins": observed,
            "signals": signals, "provisionalHype": curve.tolist(), "candidates": candidates(curve, duration)}
