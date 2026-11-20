import asyncio
from uuid import uuid4

from fastapi import HTTPException

from .providers.base import ProviderError
from .schemas import Accepted, Status


class Jobs:
    def __init__(self, execute):
        self.execute = execute
        self.states = {}
        self.tasks = {}

    def submit(self, request):
        job_id = uuid4()
        self.states[job_id] = Status(state="queued", progress=0)
        task = asyncio.create_task(self.run(job_id, request), name=str(job_id))
        self.tasks[job_id] = task
        task.add_done_callback(lambda _: self.tasks.pop(job_id, None))
        return Accepted(jobId=job_id)

    async def run(self, job_id, request):
        self.states[job_id] = Status(state="running", progress=0)
        try:
            result = await self.execute(request)
        except asyncio.CancelledError:
            return
        except ProviderError as exc:
            self.states[job_id] = Status(state="failed", progress=0, error=str(exc))
        except Exception:  # noqa: BLE001 - every background task needs a terminal state
            self.states[job_id] = Status(state="failed", progress=0, error="Invalid input or job failure")
        else:
            self.states[job_id] = Status(state="completed", progress=100, result=result,
                                         designation="AI SUGGESTED")

    def get(self, job_id):
        if job_id not in self.states:
            raise HTTPException(404, "Job not found")
        return self.states[job_id]

    def cancel(self, job_id):
        status = self.get(job_id)
        if status.state in {"running", "queued"}:
            self.tasks[job_id].cancel()
            self.states[job_id] = Status(state="cancelled", progress=status.progress)
        return self.states[job_id]

    async def close(self):
        tasks = list(self.tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
