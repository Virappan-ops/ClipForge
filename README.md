# ClipForge AI

ClipForge turns permission-attested gaming footage into suggested Moments and CPU-rendered Shorts. The implemented workspace includes uploads/ingestion, deterministic and enhanced AI analysis, batch generation, preview/download, revisioned editing, captions, Brand Studio, YouTube Social Hub, Content Planner and ACTUAL Analytics. The premium UI and advanced editor are accepted and frozen.

Local technical acceptance passed; unrestricted public production is **not approved**. NVIDIA is optional and deferred, not a Gemini deployment blocker. Actual hosted acceptance remains pending. See [deployment](docs/DEPLOYMENT.md), [architecture](docs/ARCHITECTURE.md), [troubleshooting](docs/TROUBLESHOOTING.md) and [progress](docs/PROGRESS.md).

## Stack and pipeline

React/Vite/Zustand frontend → authenticated Express/MongoDB API → Redis/BullMQ workers → Python/FastAPI analysis and FFmpeg. Upload → durable ingest → CPU Whisper/scenes/signals → selected AI enhancement → confirmed Moment → versioned EDL/Short → sequential CPU render → authenticated preview/download → explicit private-first social workflow. The API, worker and engine require the same durable media paths.

## Local Windows prerequisites

Tested reference: Windows, Node 24.22.1, Python 3.13.1, 16 GB RAM and RTX 3050 6 GB for optional local Ollama. One heavy local GPU job at a time. CPU analysis and libx264 rendering work without CUDA/NVENC; cloud latency is not benchmarked. Install Git, Node/npm, Python, FFmpeg/ffprobe on PATH, native MongoDB and Docker Desktop Linux engine (for existing Redis configuration). Install Ollama only for local enhancement.

Rendering requires FFmpeg with libass/drawtext and trusted installed fonts. Windows preserves existing mappings; Linux discovers Liberation Sans, then DejaVu Sans, or uses an absolute `FONT_DIRECTORY`. Missing/unsafe fonts fail clearly. Actual Linux captioned/branded video and a thumbnail passed using distro-installed DejaVu. Font appearance differs across machines. The browser bundles 30 OFL-licensed WOFF2 web-font files with notices in [fonts/LICENSES.txt](frontend/public/fonts/LICENSES.txt). These are separate from installed FFmpeg rendering fonts; retain distro licenses and never redistribute proprietary Windows fonts without rights.

## Install and configure

From this repository root in PowerShell (a clone only contains committed work; the owner's current uncommitted tree needs a reviewed working-tree snapshot):

```powershell
npm ci
python -m venv ai-engine/.venv
ai-engine/.venv/Scripts/python.exe -m pip install --upgrade pip==26.2
ai-engine/.venv/Scripts/python.exe -m pip install -r ai-engine/requirements-dev.txt
ai-engine/.venv/Scripts/python.exe -m pip check
```

Copy `.env.example` to `.env` only for a new installation; never overwrite an existing file. Generate independent strong JWT access/refresh secrets and a cryptographically random 32-byte TOKEN_ENC_KEY in the accepted format. Fill SMTP credentials for OTP/recovery and Google client values locally. Never commit secrets. `VITE_GOOGLE_LOGIN_CLIENT_ID` is public; provider keys and authentication/encryption secrets are server-only.

Use a writable `MEDIA_ROOT` (default local `./media`; create its `uploads` directory for a fresh installation). A custom root must already exist, be dedicated outside the checkout and pass trusted containment checks. Export copies use a separate existing `CLIPFORGE_EXPORT_ROOT`. Do not relocate existing media by changing settings; migration is not implemented.

Hosted startup additionally requires an explicit HTTPS `API_PUBLIC_ORIGIN` and existing `MEDIA_SCRATCH_ROOT` inside the configured media root. Avatar/brand/thumbnail scratch uses that directory; local development keeps OS-temp behavior. Server-side independent export copies are disabled in production; authenticated downloads remain available. Read the final-session handover in [DEPLOYMENT.md](docs/DEPLOYMENT.md) for mandatory settings, optional features, reproducible commands and the unresolved hard-capacity release gate.

Start native MongoDB on the configured endpoint, then existing Redis:

```powershell
docker compose up -d redis
```

This retains the named volume. Do not recreate owner data, flush Redis or remove volumes. Before starting GPU launchers on a fresh Redis installation, follow [guarded GPU initialization/recovery](docs/GPU_LOCK_RECOVERY.md); inspect the current epoch and verify no executors/models are active.

Cache the selected Whisper model once using the deployment identity before runtime (network download is setup, not inference):

```powershell
ai-engine/.venv/Scripts/python.exe -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')"
```

Runtime uses local files only. Set `WHISPER_DEVICE=cpu` when GPU execution is unavailable. CUDA transcription remains disabled until supervised completion can be proven under the shared lock.

For optional Ollama, install the tested local models and set the corresponding environment names:

```powershell
ollama pull qwen2.5vl:3b
ollama pull qwen2.5:7b-instruct
```

Keep the configured names exact. For Gemini, set `GEMINI_API_KEY` privately and `GEMINI_MODEL=gemini-3.5-flash-lite`. The application uses its existing HTTP integration, not a newly installed cloud SDK. Set `ANALYSIS_DEFAULT_PROVIDER=gemini` only when intentionally choosing a hosted enhanced default; explicit Local selection still means Ollama.

NVIDIA: the supplied testing credential was used for bounded discovery only. Vision candidates returned 503; text rerank passed. No verified combined runtime provider was installed, no NVIDIA model was selected in `.env`, and no NVIDIA option is advertised as available. Retest only with owner approval and verified account rights; do not use testing-only credentials for public traffic.

## Google and email

Configure working SMTP and verify mail with a disposable account before opening registration. Password login uses OTP after the existing interactive-login threshold; Google Sign-In keeps its separate verified identity flow. Configure the Google web Sign-In client in backend `GOOGLE_LOGIN_CLIENT_ID` and frontend `VITE_GOOGLE_LOGIN_CLIENT_ID`, with the exact local frontend origin.

For YouTube, use `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI=http://127.0.0.1:4000/api/social/callback/youtube` for the default local API. Register that exact redirect URI in the Google console; add test users as required by the project's consent configuration. See [YouTube audit](docs/YOUTUBE_AUDIT.md) for publishing scopes, audit and project-quota limitations. Each owner connects their own channel. Analytics consent is optional per channel. Never assume upload permission grants public-production approval.

## Start and stop

Run each in a separate terminal from the root, with exactly one instance per service:

```powershell
npm run start --workspace backend
npm run worker --workspace backend
npm run dev --workspace frontend
```

In a fourth terminal:

```powershell
Set-Location ai-engine
.venv/Scripts/python.exe -m app
```

Open `http://127.0.0.1:5173`. API health is `http://127.0.0.1:4000/health`; private engine health is `http://localhost:8000/health`. `python scripts/doctor` provides local diagnostics; GPU/Ollama-specific checks are not a cloud readiness verdict.

For shutdown, stop new requests, let active jobs finish, then Ctrl+C the API, worker and engine terminals and wait for child execution to end. Do not terminate processes by generic names. Stop the frontend with Ctrl+C. Stop Redis only after executors are quiesced using `docker compose stop redis`; never add volume-removal flags. A Redis restart may require guarded GPU recovery before local inference.

## Use

1. Sign in, attest source permission and manually upload owned/licensed media. Wait for generated proxy/audio readiness.
2. Choose Standard, explicit Local Ollama or Gemini enhancement; AI outputs stay AI SUGGESTED until confirmed. Inspect actual completed provider evidence rather than configured model labels.
3. Select eligible Moments, generate a batch and monitor automatic rendering. Preview/download require authentication. Replaying accepted generation must reuse existing Shorts.
4. Customize through the supported draft/Re-edit flow. Save before export; resolve revision conflicts explicitly without losing local work. Preview is approximate, not guaranteed frame-accurate.
5. Review captions/branding, source attribution, metadata and destination before Social Hub. A render/export is not publication. `uploadAt` schedules PRIVATE upload; `scheduledAt` requests PUBLIC release, requiring a separate explicit confirmation and applicable project rights.
6. Analytics shows ACTUAL provider values with Pacific report dates, reporting availability and retention. Unavailable API values are not zeros or estimates.

## Verification commands

```powershell
npm run lint --workspace backend
npm run lint --workspace frontend
node --test frontend/test/*.test.mjs
npm run build --workspace frontend
npm test --workspace backend
```

Backend tests require disposable MongoDB databases, a disposable Redis endpoint, isolated MEDIA_ROOT with `uploads`, and mocked external providers. Do not point destructive tests at owner data. Full backend rendering tests can be expensive; retained selected-set evidence lists its exact files.

From `ai-engine`:

```powershell
.venv/Scripts/python.exe -m pytest tests -q
.venv/Scripts/python.exe -m ruff check app tests
.venv/Scripts/python.exe -m pip check
```

Run `npm audit` and a Python installed-environment audit (pip-audit may be installed in a separate tool environment and pointed at the AI-engine site-packages). Do not use automatic broad `--fix` upgrades. Run `git diff --check` before owner review.

## Security, privacy and limits

T23 hosted preparation is IN REVIEW. Production enrollment defaults to an exact-email invitation list for password and Google account creation; existing users retain sign-in. Unset hosted limits default to 1024 MiB uploads, 3600-second sources and three enhanced analysis admissions/retries per UTC day; local defaults are preserved. Individual Short deletion and scoped ingestion cleanup are implemented; disposable Redis-backed deletion, BullMQ and SSE checks pass. A reliable hard 5 GiB quota/global disk reservation remains unimplemented. Read the T23 section of [deployment readiness](docs/DEPLOYMENT.md) before hosted use. Actual hosted acceptance remains pending; this is not public-launch approval.

Ownership is enforced server-side, independent of directories. Paths/streams, uploads, output probes, encrypted OAuth tokens, lifecycle claims, immutable render snapshots, GPU/source fencing and uncertain-result handling remain enforced. Only candidate keyframes/text are sent to the explicitly selected cloud AI provider; obtain appropriate rights and disclosure/consent for that transfer. Analytics deletion does not revoke the publishing grant; retention and provider revocation obligations remain separate.

Current limits and untested areas: T20 live URL downloading deferred (`ALLOW_URL_DOWNLOAD=false`); Twitch deferred; public hosted acceptance pending; NVIDIA optional/deferred; full browser-click workflow not completed; real-footage quality and 50-minute processing unverified; sequential rendering intentional and parallel rendering unbenchmarked; historical YouTube reconnect cause unconfirmed; Gemini quota/upstream failures external; Linux verified for one synthetic caption/brand/thumbnail case, not every effect or a complete service deployment. Advanced editor work remains frozen. T21 evidence remains in Progress.
