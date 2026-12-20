import asyncio
import itertools
import json
import math
import re
from collections import defaultdict
from pathlib import Path
from statistics import fmean, median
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
    provider: Literal["ollama", "gemini"] = "ollama"
    profile: Literal["edited_youtube", "gaming", "podcast", "general"] = "edited_youtube"
    minClipSeconds: float | None = Field(default=None, ge=15, le=59)
    maxClipSeconds: float | None = Field(default=None, ge=15, le=59)
    rerank: bool = Field(default=False, strict=True)
    rerankBatchSize: int | None = Field(default=None, ge=1, le=15, strict=True)
    rerankLimit: int | None = Field(default=None, ge=1, le=15, strict=True)
    deduplicateOverlap: bool = Field(default=False, strict=True)
    qualityScoring: bool = Field(default=False, strict=True)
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
    suggestedTitle: str | None = Field(default=None, max_length=120)
    suggestedDescription: str | None = Field(default=None, max_length=500)
    suggestedHashtags: list[Annotated[str, Field(min_length=1, max_length=64)]] | None = Field(default=None, max_length=10)

    @model_validator(mode="after")
    def short_reason(self):
        if not 1 <= len(self.reason.split()) <= 20:
            raise ValueError("Expected a reason of 1 to 20 words")
        return self


RANK_ROWS = TypeAdapter(list[RankRow])


def compact_words(words_iter, limit):
    words_list = [w.w for w in words_iter]
    if len(words_list) <= limit:
        return " ".join(words_list)
    head = max(1, limit // 2)
    tail = max(1, limit - head)
    return " ".join(words_list[:head]) + " ... " + " ".join(words_list[-tail:])


def chunked(items, size):
    for offset in range(0, len(items), size):
        yield items[offset : offset + size]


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


PROFILE_INSTRUCTIONS = {
    "gaming": "Prioritize clutch gameplay, intense action peaks, surprising reactions, and strong first-3-second visual/audio hooks.",
    "podcast": "Prioritize standalone insights, clear speaker question-to-payoff arcs, emotional resonance, and clean sentence endings.",
    "general": "Prioritize engaging hooks, coherent storytelling flow, and a clear ending payoff.",
}


_ACRONYMS = {"gta", "ps5", "ps4", "pc", "npc", "fps", "rpg", "vip", "ai", "hd", "4k", "irl", "gg", "omg"}
_DANGLING_TAIL = {"a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "if", "in", "into", "is", "it", "of", "on", "or", "so", "that", "the", "this", "to", "was", "with"}


def _clean_phrase(raw_words, max_words=7):
    cleaned = [w.strip(".,!?;:\"'()[]{}") for w in raw_words]
    cleaned = [w for w in cleaned if w]
    if not cleaned:
        return ""
    picked = cleaned[:max_words]
    while len(picked) > 3 and picked[-1].lower() in _DANGLING_TAIL:
        picked.pop()
    formatted = [
        w.upper() if w.lower() in _ACRONYMS else w.capitalize()
        for w in picked
    ]
    return " ".join(formatted)


def deterministic_metadata(event_id, profile, transcript_snippet, duration_sec, peak_words=None):
    has_event = bool(event_id and event_id != "none")
    label = (
        event_id.replace("_", " ").title()
        if has_event
        else ("Key Discussion" if profile == "podcast" else "Gaming Highlight" if profile == "gaming" else "Highlight")
    )
    source_tokens = (peak_words if peak_words else (transcript_snippet or "").replace("...", " ")).split()
    phrase = _clean_phrase(source_tokens, 7)
    if phrase:
        title = f"{label}: {phrase}" if has_event else phrase
    else:
        title = f"{label} ({round(duration_sec)}s)"
    title = title[:100].strip()
    quote = " ".join((transcript_snippet or "").replace("...", " ").split()[:32]).strip()
    if quote:
        description = f'{label} ({round(duration_sec)}s) — "{quote}"\n\nClipped with ClipForge AI.'[:500]
    else:
        description = f"{label} ({round(duration_sec)}s) highlight clip.\n\nClipped with ClipForge AI."[:500]
    tags = ["shorts", profile if profile in {"gaming", "podcast"} else "highlights"]
    if has_event:
        tags.append(event_id.replace("_", ""))
    for token in source_tokens:
        norm = re.sub(r"[^a-z0-9]", "", token.lower())
        if len(norm) >= 3 and norm not in _DANGLING_TAIL and norm not in tags:
            tags.append(norm)
        if len(tags) >= 6:
            break
    return title, description, tags


def extract_sentence_edges(words, pause_seconds=0.45):
    starts, ends = [], []
    if not words:
        return starts, ends
    starts.append(words[0].s)
    for idx, word in enumerate(words):
        punct = word.w.rstrip().endswith((".", "!", "?"))
        has_next = idx + 1 < len(words)
        pause = has_next and (words[idx + 1].s - word.e) >= pause_seconds
        if punct or pause or not has_next:
            ends.append(word.e)
            if has_next:
                starts.append(words[idx + 1].s)
    return starts, ends


def weighted_score(components, confidence, weights=WEIGHTS):
    weight = sum(weights[k] for k in components if k in weights)
    if weight <= 0:
        return 0.0
    average = sum(weights[k] * v for k, v in components.items() if k in weights) / weight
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


def _slice_hype(series, start, end):
    if not series:
        return []
    lo = max(0, int(start))
    hi = min(len(series), math.ceil(end))
    return series[lo:hi]


def _clip_dynamics(analysis, start, end, peak, clip_words, profile):
    bins = _slice_hype(analysis.provisionalHype, start, end)
    if not bins:
        return {"peak": 0.0, "contrast": 0.0, "hook": 0.0, "payoff": 0.0, "speech_ratio": 0.0}
    clip_peak = max(bins)
    clip_med = median(bins)
    global_med = median(analysis.provisionalHype) if analysis.provisionalHype else 0.0
    contrast = max(0.0, clip_peak - 0.5 * (clip_med + global_med))
    hook_bins = _slice_hype(analysis.provisionalHype, start, min(end, start + 3))
    tail_bins = _slice_hype(analysis.provisionalHype, max(start, end - 5), end)
    hook = max(hook_bins) if hook_bins else 0.0
    payoff = max(tail_bins) if tail_bins else 0.0
    dur = max(1e-6, end - start)
    speech_time = sum(max(0.0, min(end, w.e) - max(start, w.s)) for w in clip_words)
    speech_ratio = min(1.0, speech_time / dur)
    # Penalize continuous driving/motion when peak sits far outside first-3s/ending and contrast is flat
    return {
        "peak": clip_peak,
        "contrast": contrast,
        "hook": hook,
        "payoff": payoff,
        "speech_ratio": speech_ratio,
        "profile_boost": (
            (0.18 * contrast + 0.08 * payoff + 0.06 * hook)
            if profile == "gaming"
            else (0.14 * speech_ratio + 0.10 * payoff + 0.08 * contrast)
            if profile == "podcast"
            else (0.14 * contrast + 0.08 * payoff + 0.06 * hook)
        ),
    }


def _transcript_tokens(words, start, end):
    return {
        re.sub(r"[^a-z0-9]", "", w.w.lower())
        for w in words
        if start <= w.s < end and len(re.sub(r"[^a-z0-9]", "", w.w.lower())) >= 3
    }


def dedupe_prepared_moments(moments, inputs, words, max_overlap=0.45):
    ordered = sorted(
        moments,
        key=lambda m: (-m["finalScore"], inputs[m["candidateId"]]["candidateStart"], m["start"], m["candidateId"]),
    )
    kept = []
    skipped = []
    kept_tokens = []
    for moment in ordered:
        start, end = moment["start"], moment["end"]
        dur = max(1e-6, end - start)
        toks = _transcript_tokens(words, start, end) if words else set()
        duplicate = False
        for k_idx, existing in enumerate(kept):
            overlap = min(end, existing["end"]) - max(start, existing["start"])
            if overlap <= 0:
                continue
            min_dur = min(dur, max(1e-6, existing["end"] - existing["start"]))
            if overlap / min_dur > max_overlap:
                duplicate = True
                break
            other_toks = kept_tokens[k_idx]
            if overlap > 0.5 and toks and other_toks:
                union = len(toks | other_toks)
                if union > 0 and (len(toks & other_toks) / union) >= 0.75:
                    duplicate = True
                    break
        if duplicate:
            skipped.append({"candidateId": moment["candidateId"], "reason": "overlaps_higher_scored_moment"})
            inputs.pop(moment["candidateId"], None)
        else:
            kept.append(moment)
            kept_tokens.append(toks)
    return kept, skipped


def prepare(params):
    analysis = params.analysis
    weights = SIGNAL_CONFIG.get(params.profile, WEIGHTS)
    local_config = dict(CONFIG)
    if params.minClipSeconds is not None:
        local_config["min_clip_seconds"] = max(CONFIG["min_clip_seconds"], params.minClipSeconds)
    if params.maxClipSeconds is not None:
        local_config["max_clip_seconds"] = min(CONFIG["max_clip_seconds"], max(local_config["min_clip_seconds"], params.maxClipSeconds))
    words = sorted(params.words or [], key=lambda w: (w.s, w.e))
    spans = speech_spans(words)
    sent_edges = extract_sentence_edges(words)
    cuts = sorted(
        {t for scene in params.scenes or [] for t in (scene.start, scene.end)}
    )
    moments, inputs, skipped = [], {}, []
    for i, candidate in enumerate(analysis.candidates):
        cid = candidate_id(candidate, i)
        a, b = candidate.start, candidate.end
        reason = None
        peak = (a + b) / 2
        event, vision, confidence, fit = event_evidence(
            [s for s in params.labels if a <= s.timestamp < b]
        )
        components = observations(analysis, a, b)
        if vision is not None:
            components["vision"] = vision
        if analysis.duration < local_config["min_clip_seconds"]:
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
                local_config,
                sentence_edges=sent_edges,
            )
            if bounds is None:
                reason = "no_legal_word_safe_interval"
        if reason:
            skipped.append({"candidateId": cid, "reason": reason})
            continue
        start, end = bounds
        clip_words = [w for w in words if start <= w.s < end] if words else []
        dyn = _clip_dynamics(analysis, start, end, peak, clip_words, params.profile) if params.qualityScoring else None
        if dyn is not None:
            has_speech_hype = components.get("transcript", 0.0) >= 0.15
            if dyn["peak"] < 0.12 and dyn["contrast"] < 0.05 and vision is None and not has_speech_hype:
                skipped.append({"candidateId": cid, "reason": "insufficient_signal_payoff"})
                continue
        snippet = compact_words(clip_words, 35) if clip_words else ""
        peak_window_words = [w.w for w in clip_words if max(start, peak - 4.0) <= w.s <= min(end, peak + 4.0)]
        peak_text = " ".join(peak_window_words) if len(peak_window_words) >= 3 else None
        s_title, s_desc, s_tags = deterministic_metadata(event, params.profile, snippet, end - start, peak_words=peak_text)
        base_score = weighted_score(components, confidence, weights)
        final_score = min(1.0, max(0.0, base_score * 0.85 + dyn["profile_boost"])) if dyn is not None else base_score
        reasons = ["Observed components: " + ", ".join(components)]
        if dyn is not None and dyn["contrast"] >= 0.18:
            reasons.append("Strong peak-to-baseline highlight contrast.")
        if dyn is not None and dyn["payoff"] >= 0.55:
            reasons.append("Clear ending energy payoff.")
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
            "finalScore": final_score,
            "subScores": {"hook": None, "flow": None, "payoff": None, "fit": fit},
            "rerankStatus": "not_selected",
            "reasons": reasons,
            "metadataProvenance": {
                field: {"source": "fallback" if params.rerank else "deterministic",
                        "provider": None, "model": None,
                        "requestedProvider": params.provider if params.rerank else None,
                        "requestedModel": None, "requestedSucceeded": False}
                for field in ("title", "description", "hashtags")
            },
            "suggestedTitle": s_title,
            "suggestedDescription": s_desc,
            "suggestedHashtags": s_tags,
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
            **({"dynamicContrast": round(dyn["contrast"], 3)} if dyn is not None else {}),
            "transcript": None
            if params.words is None
            else compact_words(clip_words, 35),
            "endingWords": None
            if params.words is None
            else compact_words((w for w in words if tail <= w.s < end), 15),
            "cutCount": None
            if params.scenes is None
            else sum(start < t < end for t in cuts),
            "speechGaps": None
            if params.words is None
            else [
                min(end, y) - max(start, x)
                for (_, x), (y, _) in itertools.pairwise(spans)
                if min(end, y) > max(start, x)
            ][:8],
        }
    if params.deduplicateOverlap and len(moments) > 1:
        moments, overlap_skipped = dedupe_prepared_moments(moments, inputs, words)
        skipped.extend(overlap_skipped)
    return moments, inputs, skipped


async def score_job(router, job):
    moments, inputs, skipped = await asyncio.to_thread(prepare, job.params)

    def order(moment):
        cid = moment["candidateId"]
        return -moment["finalScore"], inputs[cid]["candidateStart"], cid

    moments.sort(key=order)
    limit = min(CONFIG["rerank_limit"], job.params.rerankLimit or CONFIG["rerank_limit"])
    selected = moments[:limit] if job.params.rerank else []
    completed_count = 0
    failed_count = 0
    rerank_errors = []

    def mark_unavailable(group, message):
        nonlocal failed_count
        if message and message not in rerank_errors:
            rerank_errors.append(message)
        for moment in group:
            if moment["rerankStatus"] == "completed":
                continue
            moment["rerankStatus"] = "unavailable"
            moment["reasons"].append(message)
            failed_count += 1

    weights = SIGNAL_CONFIG.get(job.params.profile, WEIGHTS)
    profile_hint = PROFILE_INSTRUCTIONS.get(job.params.profile, "")
    instruction_text = f"{PROMPT['instructions']} {profile_hint}".strip() if profile_hint else PROMPT["instructions"]
    requested_model = (router.gemini.models.get("model") if job.params.provider == "gemini" else router.ollama.models.get("text")) if job.params.rerank else None
    for moment in moments:
        for provenance in moment["metadataProvenance"].values():
            provenance["requestedModel"] = requested_model
    if selected:
        batch_size = job.params.rerankBatchSize or len(selected)
        batches = list(chunked(selected, batch_size))

        async def run_rerank():
            nonlocal completed_count
            for group in batches:
                batch = [inputs[m["candidateId"]] for m in group]
                try:
                    provider = router.gemini if job.params.provider == "gemini" else router.ollama
                    prompt = json.dumps([instruction_text, batch])
                    if job.params.provider == "gemini" and len(prompt.encode()) > 64_000:
                        raise ProviderError("Selected text exceeds Gemini request limit")
                    raw = await provider.validated(
                        "rank",
                        prompt,
                        [],
                        RANK_ROWS.json_schema(),
                        RANK_ROWS,
                    )
                    rows = {r["id"]: r for r in raw}
                    if len(raw) != len(batch) or rows.keys() != {r["id"] for r in batch}:
                        raise ValueError("Invalid rerank candidate IDs")
                except (ValidationError, ValueError) as error:
                    mark_unavailable(group, str(error))
                    continue
                except ProviderError as error:
                    message = str(error)
                    if "Invalid JSON output" in message:
                        mark_unavailable(group, message)
                        continue
                    raise
                for moment in group:
                    row = rows[moment["candidateId"]]
                    subs = {k: row[k] for k in ("hook", "flow", "payoff")}
                    moment["subScores"].update(subs)
                    moment["components"]["rerank"] = fmean(subs.values())
                    moment["finalScore"] = weighted_score(
                        moment["components"], moment["visionConfidence"], weights
                    )
                    moment["rerankStatus"] = "completed"
                    moment["reasons"].append(row["reason"])
                    if row.get("suggestedTitle", "") and row["suggestedTitle"].strip():
                        moment["suggestedTitle"] = row["suggestedTitle"][:100]
                    if row.get("suggestedDescription", "") and row["suggestedDescription"].strip():
                        moment["suggestedDescription"] = row["suggestedDescription"][:500]
                    if row.get("suggestedHashtags"):
                        moment["suggestedHashtags"] = row["suggestedHashtags"][:10]
                    for field, key in (("title", "suggestedTitle"), ("description", "suggestedDescription"), ("hashtags", "suggestedHashtags")):
                        if row.get(key) and (not isinstance(row[key], str) or row[key].strip()):
                            moment["metadataProvenance"][field].update({
                                "source": "ai", "provider": job.params.provider,
                                "model": requested_model, "requestedSucceeded": True,
                            })
                    completed_count += 1

        try:
            if job.params.provider == "gemini":
                await run_rerank()
            else:
                await router.ollama.session(
                    f"score-rerank-{job.videoId}",
                    "text",
                    run_rerank,
                    total_calls=len(batches),
                )
        except (ProviderError, ValidationError, ValueError) as error:
            remaining = [m for m in selected if m["rerankStatus"] != "completed"]
            mark_unavailable(remaining, str(error))

    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError
    for moment in moments[len(selected) :]:
        if job.params.rerank:
            moment["reasons"].append(f"Outside the baseline top {limit}; rerank sub-scores unavailable.")
        else:
            moment["rerankStatus"] = "unavailable"
            moment["reasons"].append("Reranking disabled for this analysis.")

    if not job.params.rerank:
        rerank_status = "disabled"
    elif not selected:
        rerank_status = "skipped"
    elif completed_count == len(selected):
        rerank_status = "completed"
    elif completed_count > 0:
        rerank_status = "partial"
    else:
        rerank_status = "unavailable"

    model_used = (
        (router.gemini.models.get("model") if job.params.provider == "gemini" else router.ollama.models.get("text"))
        if job.params.rerank
        else None
    )
    provider_used = job.params.provider if (job.params.rerank and completed_count > 0) else "baseline"
    fallback_used = bool(job.params.rerank and selected and completed_count < len(selected))

    return {
        "version": CONFIG["version"],
        "promptVersion": PROMPT["version"],
        "videoId": job.videoId,
        "providerUsed": provider_used,
        "modelUsed": model_used,
        "rerankEnabled": job.params.rerank,
        "rerankSummary": {
            "status": rerank_status,
            "attempted": len(selected),
            "completed": completed_count,
            "failed": failed_count,
            "errors": rerank_errors,
            "providerUsed": provider_used,
            "modelUsed": model_used,
            "fallbackUsed": fallback_used,
            "fallbackReason": rerank_errors[0] if (fallback_used and rerank_errors) else None,
        },
        "moments": sorted(moments, key=order),
        "skipped": skipped,
    }
