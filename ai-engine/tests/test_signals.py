import asyncio
import math
import threading
import wave

import cv2
import numpy as np
import pytest
from test_processing import application, terminal

from app import signals
from app.schemas import SignalParams


def window(start, score=1):
    return {"start": start, "end": start + 10, "score": score}


def test_nms_boundary_and_all_accepted_windows():
    # The last proposal conflicts only with the fourth accepted window.
    windows = [window(i, 1 - i / 100) for i in [0, 7, 20, 30, 36]]
    assert signals.select_nms(windows, 10, 0.30) == windows[:4]
    assert signals.select_nms([window(0), window(6.999)], 2, 0.30) == [window(0)]


def test_nms_empty_cutoff_and_ties():
    assert signals.select_nms([], 40, 0.30) == []
    assert signals.select_nms([window(20), window(10), window(0)], 2, 0.30) == [window(0), window(10)]
    assert signals.candidates([0, 0], 1.5) == []
    assert signals.candidates([0.8, 0.8], 1.5) == [{"start": 0, "end": 1.5, "score": 0.8}]


@pytest.mark.parametrize("constant", [False, True])
def test_signal_bins_features_bounds_and_repeatability(monkeypatch, tmp_path, constant):
    frames = [np.full((54, 96, 3), v, np.uint8) for v in ([0]*5 if constant else [0, 0, 255, 255, 0])]

    class Capture:
        def __init__(self, path):
            self.frames = iter(frames)

        def get(self, prop):
            return 2 if prop == cv2.CAP_PROP_FPS else 5

        def read(self):
            frame = next(self.frames, None)
            return frame is not None, frame

        def release(self):
            pass

    monkeypatch.setattr(cv2, "VideoCapture", Capture)
    path = tmp_path / "test.wav"
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        samples = np.zeros(32000, dtype="<i2")
        if not constant:
            samples[16000::2] = 10000
        wav.writeframes(samples.tobytes())
    words = [] if constant else [{"w": "wow!", "s": 1.2, "e": 1.5, "c": 0.9}]
    params = SignalParams(words=words)
    result = signals.compute_signals(path, "mock.mp4", params)
    assert result == signals.compute_signals(path, "mock.mp4", params)
    assert result["duration"] == 2.5 and result["audioObservedBins"] == 2
    assert "chat_spike" not in result["signals"]
    chat = signals.compute_signals(path, "mock.mp4", SignalParams(words=words, chat=[2.4]))
    assert chat["signals"]["chat_spike"] == [0, 0, 1]
    assert chat["provisionalHype"] == result["provisionalHype"]
    for series in [*chat["signals"].values(), result["provisionalHype"]]:
        assert len(series) == 3 and all(math.isfinite(v) and 0 <= v <= 1 for v in series)
    if constant:
        assert all(series == [0, 0, 0] for series in result["signals"].values())
        assert result["candidates"] == []
    else:
        assert result["signals"]["audio_energy"] == [0, 1, 0]
        assert result["signals"]["motion"] == [0, 0.5, 1]
        assert result["signals"]["transcript_hype"] == [0, 0.75, 0]
        assert result["provisionalHype"] == pytest.approx([0, (.25 + .15*.5 + .15*.75)/.55, .5])
        assert result["candidates"] == [{"start": 0, "end": 2.5, "score": result["provisionalHype"][1]}]
        omitted = signals.compute_signals(path, "mock.mp4", SignalParams())
        assert omitted["provisionalHype"] == pytest.approx([0, (.25 + .15*.5)/.40, 1])


def test_signals_job_validation_and_cancellation(monkeypatch, tmp_path):
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()

    def blocked(*args):
        entered.set()
        assert release.wait(5)
        finished.set()
        return {"late": True}

    monkeypatch.setattr("app.processing.compute_signals", blocked)
    (tmp_path / "a.wav").touch()
    payload = {"type": "signals", "videoId": "synthetic", "paths": ["a.wav", "p.mp4"], "params": {}}

    async def check():
        async with application(monkeypatch, tmp_path) as api:
            async def submit():
                response = await api.post("/v1/jobs", json=payload)
                assert response.status_code == 202
                return "/v1/jobs/" + response.json()["jobId"]

            missing = await terminal(api, await submit())
            assert missing["state"] == "failed" and "result" not in missing
            (tmp_path / "p.mp4").touch()
            url = await submit()
            try:
                assert await asyncio.to_thread(entered.wait, 3)
                assert (await api.post(url + "/cancel")).json()["state"] == "cancelled"
            finally:
                release.set()
            assert await asyncio.to_thread(finished.wait, 3)
            assert (await api.get(url)).json() == {"state": "cancelled", "progress": 0}

    asyncio.run(check())
