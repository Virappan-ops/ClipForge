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
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("AI_ENGINE_URL must be an HTTP(S) service URL without credentials")
    port = parsed.port or 8000
    if not 1 <= port <= 65535:
        raise ValueError("AI_ENGINE_URL port must be from 1 to 65535")
    host = os.getenv("AI_ENGINE_BIND_HOST") or (parsed.hostname if parsed.hostname in {"localhost", "127.0.0.1", "::1"} else "127.0.0.1")
    if host not in {"localhost", "127.0.0.1", "0.0.0.0", "::1", "::"}:
        raise ValueError("AI_ENGINE_BIND_HOST must be an explicit supported bind address")
    return host, port
