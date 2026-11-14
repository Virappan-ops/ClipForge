# PROGRESS (update after every task card, max 10 lines per update)

## Decisions (record URL + date for every external fact)
- 2026-11-14: Local services use Docker Compose with loopback ports and named volumes; official references: https://docs.docker.com/compose/gettingstarted/ , https://hub.docker.com/_/mongo , https://hub.docker.com/_/redis .
- 2026-11-14: Ollama reachability uses its documented local API and version endpoint: https://docs.ollama.com/api/introduction , https://docs.ollama.com/api-reference/get-version .

## Open questions
(none yet)

## Task log
| Task | Date | Status | Commands run / results | Notes |
|---|---|---|---|---|
| T00 | 2026-11-14 | Partial: host dependencies missing | `python -m py_compile scripts/doctor` pass; `python scripts/doctor` 7 FAIL | Git initialized; FFmpeg, Compose/daemon, Ollama, Redis need setup. MongoDB TCP port open only; containers could not run. |
