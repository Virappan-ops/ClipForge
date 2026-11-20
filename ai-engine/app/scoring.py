import asyncio
import itertools
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import fmean
from typing import Annotated, Literal

from pydantic import Field, TypeAdapter, ValidationError, model_validator

from .boundaries import clip_bounds, speech_spans
from .gta_intelligence.vision import EVENTS, FrameLabel
from .providers.base import ProviderError
from .schemas import CandidateWindow, Request, Seconds, StrictModel, Word
from .signals import CONFIG as SIGNAL_CONFIG

ROOT = Path(__file__).parent
CONFIG = json.loads((ROOT / "config/scoring.v1.json").read_text())
PROMPT = json.loads((ROOT / "prompts/rerank.v1.json").read_text())
WEIGHTS = SIGNAL_CONFIG[CONFIG["profile"]]
Unit = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class Candidate(CandidateWindow):
    id: str | None = Field(default=None, min_length=1)


class Series(StrictModel):
    audio_energy: list[Unit] | None = None
    motion: list[Unit] | None = None
    transcript_hype: list[Unit] | None = None
    chat_spike: list[Unit] | None = None


class Analysis(StrictModel):
    version: Literal["signals.v1"]
    duration: float = Field(gt=0, allow_inf_nan=False)
    signals: Series
    audioObservedBins: int = Field(ge=0)
    provisionalHype: list[Unit]
    candidates: list[Candidate]

    @model_validator(mode="after")
    def aligned(self):
        bins = math.ceil(self.duration)
        arrays = [self.provisionalHype, *vars(self.signals).values()]
        if (
            any(a is not None and len(a) != bins for a in arrays)
            or self.audioObservedBins > bins
        ):
            raise ValueError("Expected one bin per second of source")
        if any(c.end > self.duration for c in self.candidates):
            raise ValueError("Candidate exceeds source duration")
        ids = [candidate_id(c, i) for i, c in enumerate(self.candidates)]
        if len(set(ids)) != len(ids):
            raise ValueError("Duplicate candidate ID")
        return self


def candidate_id(candidate, index):
    return candidate.id or f"candidate-{index:08d}"


class Sample(StrictModel):
    frameIndex: int = Field(ge=0)
    timestamp: Seconds
    label: FrameLabel
    confidenceLabel: Literal["LOW-CONFIDENCE"] | None = None


class Scene(StrictModel):
    index: int = Field(ge=0)
    start: Seconds
    end: Seconds


class ScoreParams(StrictModel):
    analysis: Analysis
    rerank: bool = Field(default=False, strict=True)
    labels: list[Sample] = Field(default_factory=list)
    words: list[Word] | None = None
    scenes: list[Scene] | None = None

    @model_validator(mode="after")
    def check_source(self):
        duration = self.analysis.duration
        if any(s.timestamp >= duration for s in self.labels):
            raise ValueError("Sample exceeds source duration")
        if len({s.frameIndex for s in self.labels}) != len(self.labels):
            raise ValueError("Duplicate sampled frame")
        if any(w.e > duration for w in self.words or []):
            raise ValueError("Word exceeds source duration")
        if any(not s.start < s.end <= duration for s in self.scenes or []):
            raise ValueError("Invalid scene interval")
        return self


class ScoreJob(Request):
    type: Literal["score"]
    paths: list[str] = Field(default_factory=list, max_length=0)
    params: ScoreParams


class RankRow(StrictModel):
    id: str
    hook: Unit
    flow: Unit
    payoff: Unit
    reason: str = Field(min_length=1)

    @model_validator(mode="after")
    def short_reason(self):
        if not 1 <= len(self.reason.split()) <= 20:
            raise ValueError("Expected a reason of 1 to 20 words")
        return self


RANK_ROWS = TypeAdapter(list[RankRow])


def observations(analysis, start, end):
    values = {}
    for name, series in (
        ("audio", analysis.signals.audio_energy),
        ("transcript", analysis.signals.transcript_hype),
        ("motion", analysis.signals.motion),
    ):
        if series is None:
            continue
        stop = min(end, analysis.audioObservedBins) if name == "audio" else end
        if stop <= start:
            continue
        total = sum(
            series[i] * (min(stop, i + 1) - max(start, i))
            for i in range(int(start), math.ceil(stop))
        )
        values[name] = min(1.0, max(0.0, total / (stop - start)))
    return values


def weighted_score(components, confidence):
    weight = sum(WEIGHTS[k] for k in components)
    average = sum(WEIGHTS[k] * v for k, v in components.items()) / weight
    return average * (1.0 if confidence is None else 0.7 + 0.3 * confidence)


def event_evidence(samples):
    support = defaultdict(list)
    for sample in samples:
        if sample.label.event != "none":
            support[sample.label.event].append(sample.label)
    if not support:
        return "none", None, None, 0.0 if samples else None
    event = min(
        support,
        key=lambda key: (-math.fsum(row.confidence for row in support[key]), key),
    )
    rows = support[event]
    return (
        event,
        fmean(r.intensity for r in rows) / 10,
        fmean(r.confidence for r in rows),
        len(rows) / len(samples),
    )


def prepare(params):
    analysis = params.analysis
    words = sorted(params.words or [], key=lambda w: (w.s, w.e))
    spans = speech_spans(words)
    cuts = sorted(
        {t for scene in params.scenes or [] for t in (scene.start, scene.end)}
    )
    moments, inputs, skipped = [], {}, []
    for i, candidate in enumerate(analysis.candidates):
        cid = candidate_id(candidate, i)
        a, b = candidate.start, candidate.end
        reason = None
        event, vision, confidence, fit = event_evidence(
            [s for s in params.labels if a <= s.timestamp < b]
        )
        components = observations(analysis, a, b)
        if vision is not None:
            components["vision"] = vision
        if analysis.duration < CONFIG["min_clip_seconds"]:
            reason = "source_shorter_than_minimum"
        elif not components:
            reason = "no_observed_components"
        else:
            peak_index = max(
                range(int(a), math.ceil(b)), key=analysis.provisionalHype.__getitem__
            )
            peak = (max(a, peak_index) + min(b, peak_index + 1)) / 2
            bounds = clip_bounds(
                candidate,
                peak,
                EVENTS.get(event),
                analysis.duration,
                spans,
                cuts,
                CONFIG,
            )
            if bounds is None:
                reason = "no_legal_word_safe_interval"
        if reason:
            skipped.append({"candidateId": cid, "reason": reason})
            continue
        start, end = bounds
        moment = {
            "candidateId": cid,
            "state": "suggested",
            "origin": "ai",
            "designation": "AI SUGGESTED",
            "eventId": event,
            "start": start,
            "end": end,
            "components": components,
            "visionConfidence": confidence,
            "finalScore": weighted_score(components, confidence),
            "subScores": {"hook": None, "flow": None, "payoff": None, "fit": fit},
            "rerankStatus": "not_selected",
            "reasons": ["Observed components: " + ", ".join(components)],
        }
        if fit is None:
            moment["reasons"].append("Taxonomy fit unavailable: no sampled frames.")
        if EVENTS.get(event, {}).get("tier") == "C":
            moment["confidenceLabel"] = "LOW-CONFIDENCE"
        moments.append(moment)
        tail = max(start, end - CONFIG["hook_seconds"])
        inputs[cid] = {
            "id": cid,
            "candidateStart": a,
            "category": event,
            "signals": components.copy(),
            "openingSignals": observations(
                analysis, start, min(end, start + CONFIG["hook_seconds"])
            ),
            "endingSignals": observations(analysis, tail, end),
            "transcript": None
            if params.words is None
            else " ".join(w.w for w in words if start <= w.s < end),
            "endingWords": None
            if params.words is None
            else " ".join(w.w for w in words if tail <= w.s < end),
            "cutCount": None
            if params.scenes is None
            else sum(start < t < end for t in cuts),
            "speechGaps": None
            if params.words is None
            else [
                min(end, y) - max(start, x)
                for (_, x), (y, _) in itertools.pairwise(spans)
                if min(end, y) > max(start, x)
            ],
        }
    return moments, inputs, skipped


async def score_job(router, job):
    moments, inputs, skipped = await asyncio.to_thread(prepare, job.params)

    def order(moment):
        cid = moment["candidateId"]
        return -moment["finalScore"], inputs[cid]["candidateStart"], cid

    moments.sort(key=order)
    selected = moments[: CONFIG["rerank_limit"]] if job.params.rerank else []
    if selected:
        batch = [inputs[m["candidateId"]] for m in selected]
        try:
            raw = await router.ollama.validated(
                "rank",
                json.dumps([PROMPT["instructions"], batch]),
                [],
                RANK_ROWS.json_schema(),
                RANK_ROWS,
            )
            rows = {r["id"]: r for r in raw}
            if len(raw) != len(batch) or rows.keys() != {r["id"] for r in batch}:
                raise ValueError("Invalid rerank candidate IDs")
        except (ProviderError, ValidationError, ValueError) as error:
            for moment in selected:
                moment["rerankStatus"] = "unavailable"
                moment["reasons"].append(str(error))
        else:
            for moment in selected:
                row = rows[moment["candidateId"]]
                subs = {k: row[k] for k in ("hook", "flow", "payoff")}
                moment["subScores"].update(subs)
                moment["components"]["rerank"] = fmean(subs.values())
                moment["finalScore"] = weighted_score(
                    moment["components"], moment["visionConfidence"]
                )
                moment["rerankStatus"] = "completed"
                moment["reasons"].append(row["reason"])
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError
    for moment in moments[len(selected) :]:
        if job.params.rerank:
            moment["reasons"].append("Outside the baseline top 15; rerank sub-scores unavailable.")
        else:
            moment["rerankStatus"] = "unavailable"
            moment["reasons"].append("Reranking disabled for this analysis.")
    return {
        "version": CONFIG["version"],
        "promptVersion": PROMPT["version"],
        "videoId": job.videoId,
        "rerankEnabled": job.params.rerank,
        "moments": sorted(moments, key=order),
        "skipped": skipped,
    }
