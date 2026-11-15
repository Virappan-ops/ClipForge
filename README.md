# ClipForge AI - project folder

This folder is the project root. Open THIS folder in Codex (not a parent folder).

Layout:
  AGENTS.md                         rules Codex reads first, every session
  README.md                         this file
  docs/CLIPFORGE_MASTER_SPEC.md     the locked specification (single source of truth)
  docs/PROGRESS.md                  progress and decisions log, updated after each task
  docs/research/                    background notes only; verify facts before use
  (created by tasks: frontend/, backend/, ai-engine/, scripts/, media/, docker-compose.yml, .env.example)

## Local setup (Windows)

1. Install Git, Node.js LTS, Python 3.11+, FFmpeg (including FFprobe and NVENC support), an NVIDIA driver, Ollama, MongoDB, and Docker Desktop with Docker Compose. Add native tools to PATH.
2. Copy `.env.example` to `.env`. Keep `.env` local. Set `MEDIA_ROOT` to a writable folder if `./media` is unsuitable.
3. Start native `mongod.exe` on port 27017 and Ollama. Start Docker Desktop, then run `docker compose up -d` from this folder to start Redis.
4. Run `python scripts/doctor`. Each check prints PASS or FAIL with a fix hint; the command exits nonzero if any check fails. `DOCTOR_MIN_FREE_GB` defaults to 10 and can be set for a different local disk threshold.
5. Run `docker compose down` to stop the local services. Named Docker volumes retain database data.

## Run the application scaffold

Run these commands from the project root after the local services are ready:

```powershell
npm install
python -m venv ai-engine/.venv
ai-engine/.venv/Scripts/python -m pip install -r ai-engine/requirements-dev.txt
```

In three terminals, run `npm run start --workspace backend` and `npm run dev --workspace frontend` from the root, then `.venv/Scripts/python -m app` from `ai-engine/`. The root `.env` is loaded by the backend and AI engine; Vite loads only `VITE_` variables from that file. Open `http://127.0.0.1:5173/health` to view local status, or request `http://127.0.0.1:4000/health` for JSON showing MongoDB, Redis, and the AI engine.

Lint with `npm run lint --workspace backend`, `npm run lint --workspace frontend`, and `ai-engine/.venv/Scripts/python -m ruff check ai-engine/app`. Build the frontend with `npm run build --workspace frontend`. Commit to git after every task.
