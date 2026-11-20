import asyncio
from pathlib import Path
from uuid import uuid4

from redis.exceptions import RedisError

from .providers.base import ProviderError

SCRIPT = (Path(__file__).resolve().parents[2] / "shared/gpu-lock.lua").read_text("utf-8")
KEY = "clipforge:gpu:0"
HEARTBEAT = 15


class GpuLock:
    def __init__(self, redis):
        self.redis = redis

    async def command(self, op, token="", job=""):
        try:
            async with asyncio.timeout(3):
                return await self.redis.eval(SCRIPT, 1, KEY, op, token, job)
        except (RedisError, OSError, TimeoutError) as exc:
            raise ProviderError("Shared GPU lock unavailable") from exc

    async def require(self, op, token, job):
        state = await self.command(op, token, job)
        if state != "ok":
            raise ProviderError(f"Shared GPU lock: {state}")

    async def run(self, job, execute):
        token = uuid4().hex
        await self.require("claim", token, job)
        stopped = asyncio.Event()

        async def heartbeat():
            while True:
                try:
                    await asyncio.wait_for(stopped.wait(), HEARTBEAT)
                    return
                except TimeoutError:
                    await self.require("renew", token, job)

        watch = asyncio.create_task(heartbeat())
        work = asyncio.create_task(execute())
        try:
            await asyncio.wait((work, watch), return_when=asyncio.FIRST_COMPLETED)
            stopped.set()
            await watch
            result = await work
            # Only a confirmed executor completion reaches release. Exceptions,
            # lost replies and cancellation leave ownership for offline recovery.
            await self.require("release", token, job)
            return result
        finally:
            stopped.set()
            work.cancel()
            watch.cancel()
            await asyncio.gather(work, watch, return_exceptions=True)
