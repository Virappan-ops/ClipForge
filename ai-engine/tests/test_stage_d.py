import asyncio

import cv2
import httpx
import numpy as np
import pytest

from app.gta_intelligence import vision
from app.main import create_app
from app.schemas import CandidateWindow
from app.scoring import ScoreParams, prepare


def test_long_video_plan_frames_distributes_across_windows(tmp_path):
    proxy = tmp_path / "long_proxy.mp4"
    writer = cv2.VideoWriter(str(proxy), cv2.VideoWriter_fourcc(*"mp4v"), 1, (32, 32))
    frame = np.zeros((32, 32, 3), dtype=np.uint8)
    for _ in range(600):
        writer.write(frame)
    writer.release()

    # 20 windows * 25s = 500s -> > 160 dense frames, should distribute cleanly across windows when max_frames=20
    windows = [CandidateWindow(start=i * 30, end=i * 30 + 25, score=0.5 + (i % 5) * 0.1) for i in range(20)]
    samples = vision.plan_frames(proxy, windows, limit=160, max_frames=20)
    assert len(samples) == 20
    sampled_windows = sum(1 for w in windows if any(w.start <= ts < w.end for _, ts in samples))
    assert sampled_windows >= 15


def test_content_profiles_sentence_bounds_and_deterministic_metadata():
    base_analysis = {
        "version": "signals.v1",
        "duration": 45,
        "audioObservedBins": 45,
        "signals": {
            "audio_energy": [0.9] * 45,
            "motion": [0.2] * 45,
            "transcript_hype": [0.9] * 45,
        },
        "provisionalHype": [0.9] * 45,
        "candidates": [{"id": "c1", "start": 2, "end": 22, "score": 0.9}],
    }
    words = [
        {"w": "First", "s": 1.0, "e": 1.4, "c": 0.9},
        {"w": "sentence.", "s": 1.5, "e": 2.0, "c": 0.9},
        {"w": "Here", "s": 2.5, "e": 2.9, "c": 0.9},
        {"w": "is", "s": 3.0, "e": 3.2, "c": 0.9},
        {"w": "a", "s": 3.3, "e": 3.4, "c": 0.9},
        {"w": "great", "s": 18.0, "e": 18.5, "c": 0.95},
        {"w": "insight.", "s": 18.6, "e": 19.2, "c": 0.95},
        {"w": "Next", "s": 25.0, "e": 25.4, "c": 0.9},
    ]
    gaming_m = prepare(ScoreParams.model_validate({"analysis": base_analysis, "profile": "gaming", "words": words}))[0][0]
    podcast_m = prepare(ScoreParams.model_validate({"analysis": base_analysis, "profile": "podcast", "words": words}))[0][0]
    assert podcast_m["finalScore"] > gaming_m["finalScore"]
    assert podcast_m["suggestedTitle"]
    assert podcast_m["suggestedDescription"]
    assert "podcast" in podcast_m["suggestedHashtags"]


def test_gemini_rerank_failure_never_calls_ollama_and_records_baseline_fallback(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-3.5-flash")

    async def forbid_ollama(*args, **kwargs):
        pytest.fail("Ollama must never be invoked when provider=gemini")

    def reply(request):
        return httpx.Response(503, json={"error": {"message": "Service Unavailable"}})

    async def scenario():
        app = create_app(httpx.MockTransport(reply))
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as api:
            monkeypatch.setattr(app.state.router.ollama, "session", forbid_ollama)
            monkeypatch.setattr(app.state.router.ollama, "rank", forbid_ollama)
            body = {
                "type": "score",
                "videoId": "v1",
                "params": {
                    "provider": "gemini",
                    "profile": "podcast",
                    "rerank": True,
                    "analysis": {
                        "version": "signals.v1",
                        "duration": 30,
                        "audioObservedBins": 30,
                        "signals": {"audio_energy": [0.8] * 30, "motion": [0.5] * 30, "transcript_hype": [0.7] * 30},
                        "provisionalHype": [0.8] * 30,
                        "candidates": [{"id": "c1", "start": 0, "end": 18, "score": 0.85}],
                    },
                },
            }
            sub = await api.post("/v1/jobs", json=body)
            assert sub.status_code == 202
            job_url = f"/v1/jobs/{sub.json()['jobId']}"
            for _ in range(50):
                st = (await api.get(job_url)).json()
                if st["state"] in {"completed", "failed"}:
                    break
                await asyncio.sleep(0.05)
            assert st["state"] == "completed"
            res = st["result"]
            assert res["providerUsed"] == "baseline"
            assert res["rerankSummary"]["fallbackUsed"] is True
            assert res["rerankSummary"]["status"] == "unavailable"
            assert "503" in res["rerankSummary"]["fallbackReason"]

    asyncio.run(scenario())


@pytest.mark.parametrize("provider", ["ollama", "gemini"])
@pytest.mark.parametrize("kind", ["full", "partial", "failed", "malformed"])
def test_per_field_metadata_provenance(provider, kind):
    from types import SimpleNamespace

    from app.providers.base import ProviderError
    from app.scoring import ScoreJob, score_job

    class Fake:
        def __init__(self):
            self.models = {"model": "mock-gemini", "text": "mock-ollama"}

        async def validated(self, _task, _prompt, _images, _schema, adapter):
            if kind == "failed":
                raise ProviderError("mock unavailable")
            row = {"id": "c1", "hook": 0.8, "flow": 0.7, "payoff": 0.6, "reason": "Clear payoff", "suggestedTitle": "AI title"}
            if kind == "full":
                row.update(suggestedDescription="AI description", suggestedHashtags=["example"])
            if kind == "malformed":
                row["suggestedHashtags"] = ["x" * 65]
            return adapter.dump_python(adapter.validate_python([row]), mode="json")

        async def session(self, _id, _model, work, **_kwargs):
            return await work()

    class Forbidden(Fake):
        async def validated(self, *args):
            pytest.fail("Cross-provider fallback")

        async def session(self, *args, **kwargs):
            pytest.fail("Cross-provider fallback")

    router = SimpleNamespace(ollama=Fake() if provider == "ollama" else Forbidden(), gemini=Fake() if provider == "gemini" else Forbidden())
    job = ScoreJob.model_validate({"type": "score", "videoId": "v1", "params": {
        "provider": provider, "rerank": True, "analysis": {
            "version": "signals.v1", "duration": 30, "audioObservedBins": 30,
            "signals": {"audio_energy": [0.8] * 30}, "provisionalHype": [0.8] * 30,
            "candidates": [{"id": "c1", "start": 0, "end": 18, "score": 0.8}],
        },
    }})
    result = asyncio.run(score_job(router, job))
    provenance = result["moments"][0]["metadataProvenance"]
    for field in ("title", "description", "hashtags"):
        success = kind == "full" or (kind == "partial" and field == "title")
        assert provenance[field]["source"] == ("ai" if success else "fallback")
        assert provenance[field]["requestedSucceeded"] is success
        assert provenance[field]["provider"] == (provider if success else None)
        assert provenance[field]["requestedProvider"] == provider
        assert provenance[field]["requestedModel"] == "mock-" + provider


def test_post_boundary_overlap_dedupes_similar_windows_and_drops_flat_filler():
    # Two nearby peaks that both snap onto ~[0, 16] should deduplicate to one highlight;
    # a third flat/low-signal candidate should be filtered when qualityScoring=True.
    analysis = {
        "version": "signals.v1",
        "duration": 110,
        "audioObservedBins": 110,
        "signals": {
            "audio_energy": [0.9] * 16 + [0.05] * 40 + [0.85] * 18 + [0.02] * 36,
            "motion": [0.7] * 16 + [0.05] * 40 + [0.7] * 18 + [0.02] * 36,
            "transcript_hype": [0.6] * 16 + [0.0] * 40 + [0.6] * 18 + [0.0] * 36,
        },
        "provisionalHype": [0.8] * 16 + [0.05] * 40 + [0.85] * 18 + [0.02] * 36,
        "candidates": [
            {"id": "c_start_1", "start": 0, "end": 8, "score": 0.9},
            {"id": "c_start_2", "start": 8, "end": 16, "score": 0.85},
            {"id": "c_flat", "start": 92, "end": 102, "score": 0.02},
            {"id": "c_late", "start": 58, "end": 70, "score": 0.88},
        ],
    }
    words = [
        {"w": "guys", "s": 0.1, "e": 0.4, "c": 0.9},
        {"w": "gta", "s": 0.5, "e": 0.8, "c": 0.9},
        {"w": "6", "s": 0.9, "e": 1.1, "c": 0.9},
        {"w": "looks", "s": 1.2, "e": 1.5, "c": 0.9},
        {"w": "crazy", "s": 1.6, "e": 2.0, "c": 0.9},
        # Natural 0.6s pause without punctuation
        {"w": "and", "s": 2.7, "e": 2.9, "c": 0.9},
        {"w": "police", "s": 58.5, "e": 59.0, "c": 0.9},
        {"w": "chase", "s": 59.1, "e": 59.6, "c": 0.9},
        {"w": "now", "s": 59.7, "e": 60.0, "c": 0.9},
    ]
    moments, _, skipped = prepare(ScoreParams.model_validate({
        "analysis": analysis,
        "profile": "gaming",
        "minClipSeconds": 15,
        "maxClipSeconds": 30,
        "deduplicateOverlap": True,
        "qualityScoring": True,
        "words": words,
    }))
    ids = {m["candidateId"] for m in moments}
    assert len(moments) == 2
    assert "c_late" in ids
    assert ("c_start_1" in ids) ^ ("c_start_2" in ids)
    reasons_by_id = {row["candidateId"]: row["reason"] for row in skipped}
    assert reasons_by_id.get("c_flat") == "insufficient_signal_payoff"
    assert "overlaps_higher_scored_moment" in reasons_by_id.values()
    first = next(m for m in moments if m["candidateId"] in {"c_start_1", "c_start_2"})
    assert "GTA" in first["suggestedTitle"]
    assert not first["suggestedTitle"].lower().endswith(" and")
