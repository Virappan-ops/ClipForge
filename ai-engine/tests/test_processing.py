import asyncio
import threading
import wave
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
from faster_whisper import decode_audio
from scenedetect import FrameTimecode

from app.main import create_app


def test_faster_whisper_decodes_pcm_wav(tmp_path):
    path = tmp_path / "tone.wav"
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(b"\x00\x20" * 1600)
    samples = decode_audio(str(path), sampling_rate=16000)
    assert samples.shape == (1600,)
    assert samples.tolist() == pytest.approx([0.25] * 1600)


@asynccontextmanager
async def application(monkeypatch, root):
    monkeypatch.setenv("MEDIA_ROOT", str(root))
    app = create_app(httpx.MockTransport(lambda _: pytest.fail("Unexpected provider call")))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://engine"
    ) as api:
        yield api


async def submit(api, kind, path):
    response = await api.post("/v1/jobs", json={
        "type": kind, "videoId": "synthetic", "paths": [path], "params": {}})
    assert response.status_code == 202
    return "/v1/jobs/" + response.json()["jobId"]


async def terminal(api, url):
    async with asyncio.timeout(5):
        while True:
            status = (await api.get(url)).json()
            if status["state"] not in {"queued", "running"}:
                return status
            await asyncio.sleep(0.005)


@pytest.mark.parametrize("device,name", [("auto", None), ("cpu", "configured")])
def test_words_and_rerun(monkeypatch, tmp_path, device, name):
    (tmp_path / "audio.wav").touch()
    monkeypatch.setenv("WHISPER_DEVICE", device)
    if name:
        monkeypatch.setenv("WHISPER_MODEL", name)
    else:
        monkeypatch.delenv("WHISPER_MODEL", raising=False)
    loop_thread = threading.get_ident()

    class Model:
        def __init__(self, model, **options):
            assert threading.get_ident() != loop_thread
            assert model == (name or "small")
            assert options == {"device": "cpu", "compute_type": "int8", "local_files_only": True}

        def transcribe(self, path, word_timestamps):
            assert word_timestamps and path == str(tmp_path / "audio.wav")

            def segments():
                assert threading.get_ident() != loop_thread
                yield SimpleNamespace(words=[SimpleNamespace(
                    word=" hello", start=0.25, end=0.75, probability=0.81)])

            return segments(), None

    monkeypatch.setattr("app.transcription.WhisperModel", Model)

    async def check():
        async with application(monkeypatch, tmp_path) as api:
            for _ in range(2):
                result = await terminal(api, await submit(api, "transcribe", "audio.wav"))
                assert result["result"] == {"words": [{"w": "hello", "s": 0.25, "e": 0.75, "c": 0.81}]}

    asyncio.run(check())


def test_scenes_and_late_cancel(monkeypatch, tmp_path):
    (tmp_path / "proxy.mp4").touch()
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    loop_thread = threading.get_ident()

    def detect(path, detector, start_in_scene):
        assert threading.get_ident() != loop_thread and path == tmp_path / "proxy.mp4"
        assert start_in_scene
        entered.set()
        assert release.wait(5)
        finished.set()
        return [(FrameTimecode(0, 30.0), FrameTimecode(45, 30.0))]

    monkeypatch.setattr("app.scenes.detect", detect)

    async def check():
        async with application(monkeypatch, tmp_path) as api:
            url = await submit(api, "scenes", "proxy.mp4")
            try:
                assert await asyncio.to_thread(entered.wait, 3)
                assert (await api.get(url)).json()["state"] == "running"
                assert (await api.post(url + "/cancel")).json()["state"] == "cancelled"
            finally:
                release.set()
            assert await asyncio.to_thread(finished.wait, 3)
            for _ in range(2):
                result = await terminal(api, await submit(api, "scenes", "proxy.mp4"))
                assert result["result"] == {"scenes": [{"index": 0, "start": 0, "end": 1.5}]}
            assert (await api.get(url)).json() == {"state": "cancelled", "progress": 0}

    asyncio.run(check())


def test_rejects_cuda_and_escaping_paths(monkeypatch, tmp_path):
    root = tmp_path / "media"
    root.mkdir()
    (root / "audio.wav").touch()
    (tmp_path / "outside.wav").touch()
    monkeypatch.setenv("WHISPER_DEVICE", "cuda")
    monkeypatch.setattr("app.transcription.WhisperModel", lambda *a, **kw: pytest.fail("model loaded"))

    async def check():
        async with application(monkeypatch, root) as api:
            for path, message in [("audio.wav", "shared GPU lock"), ("../outside.wav", "MEDIA_ROOT")]:
                status = await terminal(api, await submit(api, "transcribe", path))
                assert status["state"] == "failed" and message in status["error"]

    asyncio.run(check())
