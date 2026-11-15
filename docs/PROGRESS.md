# PROGRESS (update after every task card, max 10 lines per update)

## Decisions (record URL + date for every external fact)
- 2026-11-14: Redis uses Docker Compose with a loopback port and named volume; official references: https://docs.docker.com/compose/gettingstarted/ , https://hub.docker.com/_/redis .
- 2026-11-14: Ollama reachability uses its documented local API and version endpoint: https://docs.ollama.com/api/introduction , https://docs.ollama.com/api-reference/get-version .
- 2026-11-15: Owner-reported environment versions: Node v24.22.1, npm 12.2.0, Python 3.13.1, FFmpeg 2026-11-11 full build (gyan.dev), Docker 28.5.1, Docker Compose v2.40.3-desktop.1, NVIDIA RTX 3050 6GB Laptop GPU.
- 2026-11-15: MongoDB runs natively on the host (`mongod.exe`, 127.0.0.1:27017); doctor sends a real ping via OP_MSG. References: https://www.mongodb.com/docs/manual/reference/command/ping/ , https://www.mongodb.com/docs/manual/reference/mongodb-wire-protocol/ , https://bsonspec.org/spec .

## Open questions
(none yet)

## Task log
| Task | Date | Status | Commands run / results | Notes |
|---|---|---|---|---|
| T00 | 2026-11-15 | DONE | `python -m py_compile scripts/doctor` pass; `python scripts/doctor` 0 failed; `docker compose config --services` = redis; `docker compose up -d` pass. | Native `mongod.exe` on port 27017; Mongo ping verified; `.env` and `media/` ignored; no `.env` staged. |
