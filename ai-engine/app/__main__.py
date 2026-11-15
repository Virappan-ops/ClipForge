"""Start the AI engine using local settings."""

import uvicorn

from app.core.settings import listen_address

if __name__ == "__main__":
    host, port = listen_address()
    uvicorn.run("app.main:app", host=host, port=port)
