"""FastAPI application entry point."""

from contextlib import asynccontextmanager
from uuid import UUID

import httpx
from fastapi import FastAPI

from .health import health as provider_health
from .jobs import Jobs
from .processing import execute_job
from .providers.router import Router
from .schemas import Accepted, Health, JobRequest, Status


def create_app(transport=None):
    @asynccontextmanager
    async def lifespan(api):
        async with httpx.AsyncClient(timeout=30, transport=transport, trust_env=False) as client:
            router = Router(client)
            api.state.router = router
            api.state.jobs = Jobs(lambda request: execute_job(router, request))
            try:
                yield
            finally:
                await api.state.jobs.close()

    api = FastAPI(title="ClipForge AI engine", lifespan=lifespan)

    @api.get("/v1/health", response_model=Health)
    async def inventory():
        return await provider_health(api.state.router)

    @api.post("/v1/jobs", response_model=Accepted, status_code=202)
    async def submit(request: JobRequest):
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
