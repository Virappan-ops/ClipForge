# PROGRESS (update after every task card, max 10 lines per update)

## Decisions (record URL + date for every external fact)
- 2026-11-14: Redis uses Docker Compose with a loopback port and named volume; official references: https://docs.docker.com/compose/gettingstarted/ , https://hub.docker.com/_/redis .
- 2026-11-14: Ollama reachability uses its documented local API and version endpoint: https://docs.ollama.com/api/introduction , https://docs.ollama.com/api-reference/get-version .
- 2026-11-15: Owner-reported environment versions: Node v24.22.1, npm 12.2.0, Python 3.13.1, FFmpeg 2026-11-11 full build (gyan.dev), Docker 28.5.1, Docker Compose v2.40.3-desktop.1, NVIDIA RTX 3050 6GB Laptop GPU.
- 2026-11-15: MongoDB runs natively on the host (`mongod.exe`, 127.0.0.1:27017); doctor sends a real ping via OP_MSG. References: https://www.mongodb.com/docs/manual/reference/command/ping/ , https://www.mongodb.com/docs/manual/reference/mongodb-wire-protocol/ , https://bsonspec.org/spec .
- 2026-11-15: T01 backend uses Express 5, Mongoose 9, and node-redis 6; APIs and versions checked against https://expressjs.com/en/5x/starter/hello-world/ , https://mongoosejs.com/docs/connections.html , https://redis.io/docs/latest/develop/clients/nodejs/connect/ and npm registry (`npm view`).
- 2026-11-15: Redis health recovery uses node-redis reconnect events, capped backoff and disabled offline queue; verified with https://redis.io/docs/latest/develop/clients/nodejs/connect/ and https://redis.io/docs/latest/develop/clients/nodejs/produsage/ .
- 2026-11-15: Mongo recovery test helper reads 503 bodies via `WebRequest.GetResponse()` and `WebException.Response`; verified against https://learn.microsoft.com/en-us/dotnet/api/system.net.httpwebrequest.getresponse . Probe-only 503 passed in PowerShell 5.1 and 7; native Mongo stop/start test awaits owner run.
- 2026-11-15: T01 frontend uses React 19, Vite 8, Tailwind 4, React Router 7, TanStack Query 5; checked via https://vite.dev/guide/env-and-mode , https://vite.dev/plugins/ and npm registry (`npm view`).
- 2026-11-15: T01 AI engine uses FastAPI 0.163, Uvicorn 0.54, python-dotenv 1.2, Ruff 0.17; checked via https://fastapi.tiangolo.com/tutorial/first-steps/ and PyPI (`pip index versions`).
- 2026-11-17: T02 auth packages (bcrypt 6, jose 6, Zod 4, Helmet 8, express-rate-limit 8, cookie-parser 1.4) verified via npm registry; APIs: https://github.com/kelektiv/node.bcrypt.js , https://github.com/panva/jose , https://zod.dev/ , https://github.com/expressjs/cookie-parser .
- 2026-11-17: Base models use Mongoose timestamps and owner/status indexes; docs: https://mongoosejs.com/docs/timestamps.html , https://mongoosejs.com/docs/guide.html . Refresh JWTs rotate via stored token hashes; cookie is HttpOnly/SameSite Strict and Secure in production (local HTTP dev exception).
- 2026-11-17: T03 multipart uploads use Multer 2.5 with file/field limits and random filenames; verified against https://expressjs.com/en/resources/middleware/multer/ and npm registry (2.5.0, audit 0 vulnerabilities).
- 2026-11-17: Upload validation uses FFprobe JSON stream and format output; reference: https://ffmpeg.org/ffprobe.html . T03 saves metadata at upload; thumbnail and proxy jobs belong to T04.
- 2026-11-17: T03 recovery uses Node `fs.promises.rename` for same-filesystem quarantine and installed Multer 2.5.0 abort cleanup; references: https://nodejs.org/api/fs.html , https://expressjs.com/en/resources/middleware/multer/ . Installed Multer source checked at `node_modules/multer/lib/make-middleware.js`.

## Open questions
(none yet)

## Task log
| Task | Date | Status | Commands run / results | Notes |
|---|---|---|---|---|
| T00 | 2026-11-15 | DONE | `python -m py_compile scripts/doctor` pass; `python scripts/doctor` 0 failed; `docker compose config --services` = redis; `docker compose up -d` pass. | Native `mongod.exe` on port 27017; Mongo ping verified; `.env` and `media/` ignored; no `.env` staged. |
| T01 | 2026-11-15 | DONE | `npm run lint --workspace backend/frontend` pass; `ruff check ai-engine/app` pass; `npm run build --workspace frontend` pass; health smoke: FastAPI 200, backend 200 (db/redis/ai-engine up), Vite 200. | Redis follow-up: same backend gave HTTP 503/down in 0.091 s after stop, then HTTP 200/up after start; reconnect fix uncommitted. |
| T02 | 2026-11-17 | DONE | `npm test --workspace backend` 4 passed/0 failed (auth, Video/Short isolation, password byte limit, invalid JWT, auth DB-error handling, logout DB-error propagation, ThumbnailTemplate ownership rules); ownership mutation test detected missing `userId` predicate; `npm run lint --workspace backend` pass; `npm audit --audit-level=high` 0 vulnerabilities; backend `/health` 200; AI Engine `/health` 200. | Models + auth complete; MongoDB, Redis and AI Engine all healthy; integration test uses a unique local test database per run and drops only that test database; `.env` ignored and not staged. |
| T03 | 2026-11-17 | IN REVIEW | `npm test --workspace backend` 45 passed/0 failed (T02: 4 pass); backend/frontend lint, frontend build, live `npm audit --audit-level=high` exit 0; backend/AI/Video Library HTTP 200; orphan scanner 0 candidates. | Shared paths block quarantine and purge; old unreferenced uploads are discoverable without automatic deletion. Five crash states are simulated and remain sealed for offline recovery; no real process-restart test. Manual review pending. |
