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

The native application services are added in later task cards. Commit to git after every task.
