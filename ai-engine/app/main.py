"""FastAPI application entry point."""

from contextlib import asynccontextmanager
from typing import Annotated
from uuid import UUID

import httpx
from fastapi import FastAPI
from pydantic import Field
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff

from .core.settings import redis_url
from .gpu_lock import GpuLock
from .health import health as provider_health
from .jobs import Jobs
from .processing import execute_job
from .providers.router import Router
from .schemas import Accepted, Health, JobRequest, Status
from .scoring import ScoreJob, score_job


def create_app(transport=None):
    @asynccontextmanager
    async def lifespan(api):
        timeout = httpx.Timeout(connect=5.0, read=None, write=30.0, pool=10.0)
        async with httpx.AsyncClient(timeout=timeout, transport=transport, trust_env=False) as client:
            redis = Redis.from_url(redis_url(),
                                   decode_responses=True, socket_timeout=3, socket_connect_timeout=3,
                                   retry=Retry(NoBackoff(), 0))
            if int(redis.connection_pool.connection_kwargs.get("db", 0)) != 0:
                raise ValueError("GPU coordination requires Redis DB 0")
            router = Router(client, GpuLock(redis))
            api.state.router = router
            api.state.jobs = Jobs(lambda request: score_job(router, request) if isinstance(request, ScoreJob)
                                  else execute_job(router, request))
            try:
                yield
            finally:
                await api.state.jobs.close()
                await redis.aclose()

    api = FastAPI(title="ClipForge AI engine", lifespan=lifespan)

    @api.get("/v1/health", response_model=Health)
    async def inventory():
        return await provider_health(api.state.router)

    @api.post("/v1/jobs", response_model=Accepted, status_code=202)
    async def submit(request: Annotated[JobRequest | ScoreJob, Field(discriminator="type")]):
        return api.state.jobs.submit(request)

    @api.get("/v1/jobs/{job_id}", response_model=Status, response_model_exclude_none=True)
    async def status(job_id: UUID):
        return api.state.jobs.get(job_id)

    @api.post("/v1/jobs/{job_id}/cancel", response_model=Status, response_model_exclude_none=True)
    async def cancel(job_id: UUID):
        return api.state.jobs.cancel(job_id)

    api.get("/health")(health)
    return api


def health():
    """Report that the AI engine process is available."""
    return {"status": "up", "service": "ai-engine"}


app = create_app()
