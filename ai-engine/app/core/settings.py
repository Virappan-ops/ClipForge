"""Load settings shared with the local development environment."""

import os
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[3] / ".env")


def redis_url():
    return os.getenv("REDIS_URL") or "redis://127.0.0.1:6379"


def listen_address():
    """Return the validated host and port from AI_ENGINE_URL."""
    value = os.getenv("AI_ENGINE_URL", "http://127.0.0.1:8000")
    parsed = urlsplit(value)
    if parsed.scheme != "http" or parsed.hostname not in {"localhost", "127.0.0.1"}:
        raise ValueError("AI_ENGINE_URL must be a local http URL")
    port = parsed.port or 8000
    if not 1 <= port <= 65535:
        raise ValueError("AI_ENGINE_URL port must be from 1 to 65535")
    return parsed.hostname, port
