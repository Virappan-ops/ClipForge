import asyncio
import json
from contextlib import asynccontextmanager

import httpx
import pytest
from test_processing import terminal

from app.boundaries import clip_bounds, speech_spans, trim_edge_gaps
from app.gpu_lock import GpuLock
from app.main import create_app
from app.schemas import Word
from app.scoring import (
    CONFIG,
    EVENTS,
    Candidate,
    ScoreParams,
    observations,
    prepare,
    weighted_score,
)


def params():
    return {
        "analysis": {
            "version": "signals.v1",
            "duration": 30,
            "audioObservedBins": 12,
            "signals": {"audio_energy": [0.0] * 30, "motion": [1.0] * 30},
            "provisionalHype": [0.0] * 10 + [1.0] + [0.0] * 19,
            "candidates": [{"id": "x", "start": 10, "end": 18, "score": 0.99}],
        }
    }


def label(i, event, confidence=1.0, intensity=10.0):
    return {
        "frameIndex": i,
        "timestamp": 10 + i,
        "label": {
            "event": event,
            "intensity": intensity,
            "confidence": confidence,
            "visible": [],
            "caption_idea": "",
            "notes": "",
        },
    }


def words(a, b):
    return Word(w="synthetic", s=a, e=b, c=1.0)


def test_missing_vs_observed_zero_and_fractional_bins():
    data = ScoreParams.model_validate(params())
    assert observations(data.analysis, 12, 14) == {"motion": 1.0}
    assert observations(data.analysis, 11.5, 14) == {"motion": 1.0, "audio": 0.0}
    data.analysis.signals.motion[13] = 0.0
    assert observations(data.analysis, 12.75, 13.75)["motion"] == 0.25
    (moment,) = prepare(data)[0]
    assert moment["visionConfidence"] is None
    assert moment["finalScore"] == pytest.approx((0.15 * 7 / 8) / (0.25 + 0.15))
    assert weighted_score({"audio": 1.0}, None) == 1.0
    assert weighted_score({"vision": 1.0, "audio": 1.0}, 0.0) == 0.7


def test_none_labels_never_contribute_event_intensity_or_confidence():
    p = params()
    p["labels"] = [label(0, "none")]
    (moment,) = prepare(ScoreParams.model_validate(p))[0]
    assert moment["eventId"] == "none" and moment["subScores"]["fit"] == 0.0
    assert "vision" not in moment["components"] and moment["visionConfidence"] is None
    assert moment["finalScore"] == pytest.approx(0.15 / 0.4)
    p["labels"] += [label(1, "shootout", 0.5, 9), label(2, "car_crash", 0.5, 2)]
    (moment,) = prepare(ScoreParams.model_validate(p))[0]
    assert moment["eventId"] == "car_crash"  # lexical tie break
    assert moment["subScores"]["fit"] == pytest.approx(1 / 3)
    assert moment["components"]["vision"] == 0.2 and moment["visionConfidence"] == 0.5
    assert moment["finalScore"] == pytest.approx(((0.15 + 0.35 * 0.2) / 0.75) * 0.85)
    p["labels"] = [label(0, "none")]
    p["analysis"]["signals"] = {}
    moments, _, skipped = prepare(ScoreParams.model_validate(p))
    assert not moments and skipped[0]["reason"] == "no_observed_components"


def test_taxonomy_bounds_and_source_edges():
    for event in EVENTS.values():
        for start in (0.0, 22.5, 58.0):
            c = Candidate(start=start, end=start + 2)
            a, b = clip_bounds(c, start + 1, event, 60, [], [], CONFIG)
            assert 0 <= a <= start + 1 < b <= 60
            assert max(15, event["min"]) <= b - a <= min(59, event["max"])
    c = Candidate(start=26, end=34)
    # Pre-roll 1 s and post-roll 2 s shift the center half a second later.
    assert clip_bounds(c, 30, EVENTS["supercar_showcase"], 80, [], [], CONFIG) == (
        23.0,
        38.0,
    )
    assert clip_bounds(c, 30, EVENTS["police_chase"], 80, [], [], CONFIG) == (
        14.5,
        45.5,
    )


def test_scene_then_word_snapping_and_dead_air():
    c = Candidate(start=20, end=40)
    assert clip_bounds(c, 30, None, 60, [], [19, 42], CONFIG) == (19, 42)
    spans = speech_spans([words(18, 19), words(18.5, 20), words(21, 22), words(40, 41)])
    assert clip_bounds(c, 30, None, 60, spans, [19, 42], CONFIG) == (21, 41)
    spans = [(1, 3), (6, 9), (20, 26), (28, 30)]
    assert trim_edge_gaps((4, 27), 12, 15, spans, 1.0) == (6, 26)
    assert trim_edge_gaps((2, 25), 12, 15, spans, 1.0) == (2, 25)
    assert trim_edge_gaps((0, 32), 12, 15, spans, 1.0) == (0, 32)
    assert trim_edge_gaps((3.1, 27), 12, 15, [(0, 3), (3.9, 4)], 1.0) == (3.1, 27)
    assert clip_bounds(c, 30, None, 80, [(0, 80)], [], CONFIG) is None


def test_short_source_skipped():
    p = params()
    p["analysis"].update(
        duration=8,
        signals={},
        provisionalHype=[0.0] * 8,
        audioObservedBins=0,
        candidates=[{"start": 0, "end": 8}],
    )
    assert (
        prepare(ScoreParams.model_validate(p))[2][0]["reason"]
        == "source_shorter_than_minimum"
    )


@asynccontextmanager
async def engine(monkeypatch, tmp_path, reply):
    monkeypatch.setenv("MEDIA_ROOT", str(tmp_path))
    monkeypatch.setenv("OLLAMA_TEXT_MODEL", "synthetic")
    monkeypatch.setenv("RANK_PROVIDER", "gemini")
    app = create_app(httpx.MockTransport(reply))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as api,
    ):
        yield api


async def submit(api, p, *, rerank=True):
    response = await api.post(
        "/v1/jobs", json={"type": "score", "videoId": "synthetic",
                          "params": p if rerank is None else {**p, "rerank": rerank}}
    )
    assert response.status_code == 202, response.text
    return "/v1/jobs/" + response.json()["jobId"]


@pytest.mark.parametrize("rerank", [None, False])
def test_baseline_never_dispatches_when_rerank_missing_or_disabled(monkeypatch, tmp_path, rerank):
    async def deny(*args):
        pytest.fail("Unexpected GPU claim")

    monkeypatch.setattr(GpuLock, "command", deny)

    async def check():
        async with engine(monkeypatch, tmp_path, lambda _: pytest.fail("HTTP dispatch")) as api:
            result = (await terminal(api, await submit(api, params(), rerank=rerank)))["result"]
            assert result["rerankEnabled"] is False
            (moment,) = result["moments"]
            assert moment["rerankStatus"] == "unavailable"
            assert "rerank" not in moment["components"]
            assert moment["finalScore"] == pytest.approx(0.15 / 0.4)

    asyncio.run(check())


def test_local_top15_batch_ids_reasons_and_tier_c(monkeypatch, tmp_path, mock_gpu):
    calls = []
    p = params()
    p["analysis"]["signals"] = {
        "motion": [1.0] * 30,
        "transcript_hype": [1.0] * 30,
        "audio_energy": [1.0] * 30,
    }
    p["analysis"]["candidates"] = [
        {"id": f"x{i:02}", "start": 10, "end": 18} for i in reversed(range(16))
    ]
    p["labels"] = [label(0, "funny_npc")]
    p["words"] = [words(11, 12).model_dump(), words(15, 16).model_dump()]
    p["scenes"] = [
        {"index": 0, "start": 0, "end": 14},
        {"index": 1, "start": 14, "end": 30},
    ]

    def reply(request):
        assert request.url.path == "/api/chat" and mock_gpu
        body = json.loads(request.content)
        assert body["model"] == "synthetic" and "images" not in body["messages"][0]
        _, batch = json.loads(body["messages"][0]["content"])
        calls.append([item["id"] for item in batch])
        assert batch[0]["openingSignals"] and batch[0]["endingSignals"]
        assert batch[0]["speechGaps"] == [3.0] and batch[0]["cutCount"] == 1
        rows = [
            {
                "id": v["id"],
                "hook": 1,
                "flow": 1,
                "payoff": 1,
                "reason": "Strong opening.",
            }
            for v in reversed(batch)
        ]
        return httpx.Response(
            200, json={"done": True, "message": {"content": json.dumps(rows)}}
        )

    async def check():
        async with engine(monkeypatch, tmp_path, reply) as api:
            status = await terminal(api, await submit(api, p))
            assert status["state"] == "completed", status
            moments = status["result"]["moments"]
            assert calls == [[f"x{i:02}" for i in range(15)]]
            assert all(
                m["confidenceLabel"] == "LOW-CONFIDENCE"
                and m["designation"] == "AI SUGGESTED"
                and m["origin"] == "ai"
                and m["state"] == "suggested"
                for m in moments
            )
            assert moments[0]["finalScore"] == pytest.approx(1.0)
            assert moments[0]["subScores"] == {
                "hook": 1.0,
                "flow": 1.0,
                "payoff": 1.0,
                "fit": 1.0,
            }
            assert (
                moments[-1]["rerankStatus"] == "not_selected"
                and moments[-1]["subScores"]["hook"] is None
            )

    asyncio.run(check())


def test_busy_exactly_one_claim_no_dispatch(monkeypatch, tmp_path):
    claims = []

    async def busy(self, op, token, job):
        claims.append(op)
        return "busy"

    monkeypatch.setattr(GpuLock, "command", busy)

    async def check():
        async with engine(
            monkeypatch, tmp_path, lambda _: pytest.fail("HTTP dispatch")
        ) as api:
            status = await terminal(api, await submit(api, params()))
            (moment,) = status["result"]["moments"]
            assert claims == ["claim"] and moment["rerankStatus"] == "unavailable"
            assert (
                "busy" in moment["reasons"][-1] and "rerank" not in moment["components"]
            )
            assert moment["finalScore"] == pytest.approx(0.15 / 0.4)

    asyncio.run(check())


def test_rerank_reorders_using_exact_observed_weight_and_confidence(
    monkeypatch, tmp_path, mock_gpu
):
    p = params()
    p["analysis"]["candidates"] = [
        {"id": cid, "start": 10, "end": 18} for cid in ("a", "b")
    ]
    p["labels"] = [label(1, "car_crash", confidence=0.5, intensity=4)]

    def reply(request):
        rows = [
            {
                "id": "a",
                "hook": 0,
                "flow": 0,
                "payoff": 0,
                "reason": "No clear payoff.",
            },
            {
                "id": "b",
                "hook": 0.5,
                "flow": 0.75,
                "payoff": 1,
                "reason": "Clearer ending.",
            },
        ]
        return httpx.Response(
            200, json={"done": True, "message": {"content": json.dumps(rows)}}
        )

    async def check():
        async with engine(monkeypatch, tmp_path, reply) as api:
            b, a = (await terminal(api, await submit(api, p)))["result"]["moments"]
            assert (b["candidateId"], a["candidateId"]) == ("b", "a")
            assert a["components"]["rerank"] == 0
            assert a["finalScore"] == pytest.approx((0.35 * 0.4 + 0.15) / 0.85 * 0.85)
            assert b["finalScore"] == pytest.approx(
                (0.35 * 0.4 + 0.15 + 0.10 * 0.75) / 0.85 * 0.85
            )

    asyncio.run(check())


@pytest.mark.parametrize(
    "output",
    [
        [],
        [{"id": "wrong", "hook": 1, "flow": 0, "payoff": 1, "reason": "end"}],
        [{"id": "x", "hook": 2, "flow": 0, "payoff": 1, "reason": "end"}],
    ],
)
def test_invalid_rerank_preserves_baseline(monkeypatch, tmp_path, mock_gpu, output):
    def reply(request):
        return httpx.Response(
            200, json={"done": True, "message": {"content": json.dumps(output)}}
        )

    async def check():
        async with engine(monkeypatch, tmp_path, reply) as api:
            (moment,) = (await terminal(api, await submit(api, params())))["result"][
                "moments"
            ]
            assert (
                moment["rerankStatus"] == "unavailable"
                and moment["subScores"]["flow"] is None
            )
            assert moment["finalScore"] == pytest.approx(0.15 / 0.4)

    asyncio.run(check())


def test_cancel_running_score_job(monkeypatch, tmp_path, mock_gpu):
    async def check():
        entered = asyncio.Event()

        async def reply(request):
            entered.set()
            await asyncio.Event().wait()

        async with engine(monkeypatch, tmp_path, reply) as api:
            url = await submit(api, params())
            await asyncio.wait_for(entered.wait(), 3)
            assert (await api.post(url + "/cancel")).json()["state"] == "cancelled"
            assert "result" not in (await api.get(url)).json()

    asyncio.run(check())


def test_chunked_rerank_single_gpu_session_partial_batch_and_compact_words(monkeypatch, tmp_path):
    ops, batches = [], []

    async def fake_command(self, op, token="", job=""):
        ops.append(op)
        return "ok"

    monkeypatch.setattr(GpuLock, "command", fake_command)
    p = params()
    p["analysis"]["signals"] = {"motion": [1.0] * 30, "transcript_hype": [1.0] * 30, "audio_energy": [1.0] * 30}
    p["analysis"]["candidates"] = [{"id": f"c{i:02}", "start": 10, "end": 18} for i in range(6)]
    p["words"] = [{"w": f"w{i}", "s": 10 + i * 0.1, "e": 10.05 + i * 0.1, "c": 0.9} for i in range(50)]
    p["rerankBatchSize"] = 4

    def reply(request):
        body = json.loads(request.content)
        _, batch = json.loads(body["messages"][0]["content"])
        batches.append(([x["id"] for x in batch], body["keep_alive"], body["options"]))
        assert "..." in batch[0]["transcript"]
        if len(batches) == 1:
            rows = [{"id": x["id"], "hook": 0.8, "flow": 0.9, "payoff": 1.0, "reason": "Great pace."} for x in batch]
            return httpx.Response(200, json={"done": True, "message": {"content": json.dumps(rows)}})
        return httpx.Response(200, json={"done": True, "message": {"content": json.dumps([{"id": "wrong", "hook": 1, "flow": 1, "payoff": 1, "reason": "bad"}])}})

    async def check():
        async with engine(monkeypatch, tmp_path, reply) as api:
            status = await terminal(api, await submit(api, p))
            assert status["state"] == "completed", status
            res = status["result"]
            assert res["rerankSummary"]["status"] == "partial"
            assert res["rerankSummary"]["attempted"] == 6
            assert res["rerankSummary"]["completed"] == 4
            assert res["rerankSummary"]["failed"] == 2
            by_id = {m["candidateId"]: m for m in res["moments"]}
            assert by_id["c00"]["rerankStatus"] == "completed"
            assert by_id["c04"]["rerankStatus"] == "unavailable"
            assert ops == ["claim", "release"]
            assert batches[0][0] == ["c00", "c01", "c02", "c03"] and batches[0][1] == "60s"
            assert batches[0][2] == {"num_ctx": 2048, "num_predict": 768, "temperature": 0, "repeat_penalty": 1.15}
            assert batches[1][0] == ["c04", "c05"] and batches[1][1] == 0

    asyncio.run(check())

@pytest.mark.parametrize("status", [200, 429])
def test_explicit_cloud_rerank_no_gpu_and_quota_fallback(monkeypatch, tmp_path, status):
    async def deny(*args):
        pytest.fail("Unexpected GPU claim")

    def reply(request):
        assert request.url.host == "generativelanguage.googleapis.com"
        rows = [{"id": "x", "hook": 1, "flow": 1, "payoff": 1, "reason": "Clear action"}]
        return httpx.Response(status, json={"candidates": [{"content": {"parts": [{"text": json.dumps(rows)}]}}]})

    monkeypatch.setattr(GpuLock, "command", deny)
    monkeypatch.setenv("GEMINI_API_KEY", "mock-only")
    monkeypatch.setenv("GEMINI_MODEL", "synthetic")

    async def check():
        async with engine(monkeypatch, tmp_path, reply) as api:
            result = await terminal(api, await submit(api, {**params(), "provider": "gemini"}))
            moment, = result["result"]["moments"]
            assert moment["rerankStatus"] == ("completed" if status == 200 else "unavailable")
            if status == 429:
                assert "429" in str(result["result"]["rerankSummary"]["errors"])

    asyncio.run(check())
