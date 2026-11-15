"""FastAPI application entry point."""

from fastapi import FastAPI

app = FastAPI(title="ClipForge AI engine")


@app.get("/health")
def health():
    """Report that the AI engine process is available."""
    return {"status": "up", "service": "ai-engine"}
