import pytest

from app.gpu_lock import GpuLock


@pytest.fixture
def mock_gpu(monkeypatch):
    owner = []

    async def command(self, op, token="", job=""):
        if op == "claim":
            if owner:
                return "busy"
            owner.append(token)
        elif owner != [token]:
            return "denied"
        elif op == "release":
            owner.clear()
        return "ok"

    monkeypatch.setattr(GpuLock, "command", command)
    return owner
