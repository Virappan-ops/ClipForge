# CLIPFORGE AI - MASTER SPECIFICATION v1.0 (LOCKED)

Gaming-focused (GTA 6 first) AI platform: long YouTube/Twitch videos -> ranked highlights -> Shorts ->
editor -> branding -> publishing -> analytics.

Status: scope is FROZEN. Anything marked P2/LATER is out of scope until P0/P1 pass acceptance.
If this spec and a chat message conflict, ask the owner; do not silently pick one.

## TABLE OF CONTENTS (read ONLY the sections your current task card names)
0 Agent operating rules | 1 Locked decisions | 2 Legal/authorization model | 3 Pages (9)
4 Architecture | 5 Repo structure | 6 Environment (Windows) | 7 Data models | 8 REST API
9 Job queues | 10 AI engine + GTA intelligence | 11 Video processing/render | 12 Video editor
13 Social Hub | 14 Analytics | 15 Frontend rules | 16 Security | 17 Testing/validation
18 Roadmap (30 days) | 19 Usage-efficient workflow | 20 Anti-mistake rules / DoD
Appendix A .env.example | Appendix B Task Cards

---
## 0. AGENT OPERATING RULES (always apply)
1. Read AGENTS.md, then ONLY the spec sections named in the task. Do not re-read the whole file.
2. Before coding: write a plan of at most 10 lines (files to create/change, dependencies, risks).
3. Implement COMPLETE files. No "TODO", no pseudo-code, no placeholder functions, unless the task card
   says "stub". Fake data is allowed only in tests and the seed script, never in the running app.
4. Never invent libraries, APIs, endpoints, CLI flags, model names or platform policies. If unsure,
   look in the official docs or the package registry, and note the URL in docs/PROGRESS.md "Decisions".
5. Run the code. Run the tests. Fix failures before declaring the task done. Report exact commands run
   and their results. If something cannot be run on this machine, say so plainly.
6. Preserve working code. Prefer small diffs. Never rewrite a file that does not need to change.
7. One task card = one deliverable. Stop at the task boundary, update docs/PROGRESS.md (max 10 lines),
   and wait for the next card.
8. Distinguish in all UI and data: AI SUGGESTED vs USER CONFIRMED; ACTUAL analytics vs ESTIMATED.
9. Be concise in chat: no repeated explanations, no restating the spec back, no code dumps of unchanged files.
10. Ask ONE clarifying question only when blocked; otherwise state the assumption and proceed.

## 1. LOCKED DECISIONS
| Area | Decision |
|---|---|
| Product name | ClipForge AI |
| Primary game | GTA 6 (config-driven so other games can be added later) |
| Inputs | File upload AND YouTube/Twitch URL import (permission-gated, see section 2) |
| Pages | 9: Dashboard, Video Library, AI Studio, Shorts Manager, Video Editor, Brand Studio, Content Planner, Social Hub, Analytics |
| Frontend | React + Vite, JavaScript with JSDoc, Tailwind CSS v4, shadcn/ui-compatible components, React Router, TanStack Query, Zustand (editor state). LIGHT styling: Claude will redesign the visuals later |
| Main backend | Node.js (ESM) + Express + MongoDB (Mongoose) + JWT + Redis + BullMQ |
| AI engine | Python 3.11+ + FastAPI; faster-whisper, OpenCV, PySceneDetect, (MediaPipe optional), provider adapter for Ollama (default, local) and Gemini API (optional, cloud) |
| Video | FFmpeg + FFprobe (via spawn with argument arrays; NEVER shell strings) |
| Storage | Local disk behind a StorageDriver interface; S3-compatible driver is P2 |
| Infra (dev) | Docker Compose for MongoDB + Redis; Node, Python, FFmpeg, Ollama installed natively on Windows |
| Output | 1080x1920 H.264 + AAC MP4, 30 fps default (60 optional), 9:16 default; 16:9 and 1:1 supported |
| Publishing | Social Hub with PublisherAdapter per platform. YouTube first. Others only after reading official docs (section 13) |
| Hardware target | Windows, i5-13th gen, RTX 3050 6GB VRAM, 16GB RAM: sequential GPU use, small models |

Explicitly OUT OF SCOPE for v1: multi-tenant billing/payments, team seats, mobile apps, real-time
live-stream clipping, voice cloning, AI image generation of game characters, scraping, DRM or login
bypass of any kind, auto-engagement bots.

## 2. LEGAL AND AUTHORIZATION MODEL (build this in, it is a core feature)
Clipping other creators' footage can cause copyright claims, strikes and "reused content" demonetization.
The product must make authorization explicit and auditable.
1. Every Video has a PermissionRecord: type in [owned, licensed, written_permission, platform_clip_policy,
   commentary_transformative_claim, none], creatorName, sourceUrl, evidence (note or uploaded file),
   attestedAt, attestedBy. Default = none.
2. URL import requires: user selects a permission type + ticks an attestation checkbox. Backend rejects
   otherwise. Env flag ALLOW_URL_DOWNLOAD defaults to false.
3. Downloading uses an optional external tool (yt-dlp) invoked through spawn with fixed arguments. The
   product must not implement login, paywall, DRM, geo or rate-limit circumvention. If the tool fails,
   show a clear error and offer file upload. URL validation: allow-list of hosts (youtube.com, youtu.be,
   twitch.tv, clips.twitch.tv); reject anything else (SSRF protection).
4. Publish gate: a Short cannot be scheduled or published if its source Video has permission type none.
   The gate runs server-side.
5. Source attribution: every Short stores sourceCreator + sourceUrl; the publish step appends a
   configurable credit line to the description (user can edit, not silently remove).
6. Pre-publish checklist (shown in Social Hub, enforced where possible): permission set, length valid,
   metadata filled, attribution present, music/SFX only from licensed pack, no watermark of other platforms.
7. Development and tests use ONLY self-recorded, licensed or public-domain sample footage. A demo
   dataset script downloads/creates samples that are allowed to be used.
8. UI copy must state: "You are responsible for having the rights to process and publish this content."
This is product design guidance, not legal advice.

## 3. PAGES (9). Priority: P0 = MVP, P1 = after MVP, P2 = later
### 3.1 Dashboard
P0: totals (videos, Shorts, clips approved), processing queue (live via SSE), recent projects, recent
activity, quick actions (Import video, Open AI Studio, Open editor), weekly views card (ACTUAL if YouTube
connected, otherwise empty state). P1: processing time statistics.
Accept: numbers come from the database; with no data every card shows an explicit empty state.

### 3.2 Video Library
P0: upload (chunked/resumable not required; size limit configurable), URL import (gated, section 2),
FFprobe metadata (duration, fps, resolution, codecs), thumbnail + proxy generation jobs, permission
records, creator/source fields, search + filters (status, creator, game, date), processing status chips,
delete with storage cleanup, storage usage meter. P1: bulk actions, tags.
Accept: uploading a sample file creates a Video, a metadata job, a thumbnail and a 720p proxy; deleting
removes DB rows AND files.

### 3.3 AI Studio (core)
P0: start analysis (full or stage-by-stage), pipeline progress per stage, transcript viewer with
click-to-seek, scene markers, hype curve (score over time), candidate moments list with category,
confidence, signal breakdown and reasons, suggested start/end, accept/reject/adjust, "create Short from
moment", natural-language moment search ("find police chases"), batch analysis of several videos
(queued, GPU-serial). Every candidate shows badge: AI SUGGESTED until the user confirms.
P1: re-run a single stage with different settings, compare two analyses.
Accept: on a sample video the pipeline produces transcript, scenes, signals and >=1 ranked candidate
without crashing; failures show stage + error + retry button.

### 3.4 Shorts Manager
P0: gallery of generated Shorts, preview player, AI title/description/hashtag suggestions (LLM), status
(draft, approved, rejected, rendering, ready, published), approve/reject, regenerate (new boundaries or
layout), duplicate detection (overlap in source time + perceptual similarity of thumbnails), batch export,
render queue status, "Open in editor". P1: variants (A/B hook text), compilation builder.
Accept: approving a moment creates a rendered 1080x1920 MP4 with captions through the real render job.

### 3.5 Video Editor (largest module - see section 12)
P0 features: import assets, multi-track timeline (>=2 video, >=2 audio, 1 text), drag/move, trim, split,
delete, ripple off by default, zoom, playhead + ruler, snapping, preview, aspect ratios 9:16/16:9/1:1,
position/scale/crop, text overlays, caption track from transcript, volume + fades, speed, undo/redo,
autosave (debounced, versioned), export via FFmpeg.
P1: keyframes (position/scale/opacity), transitions (fade, cut-with-zoom), reverse, overlays
(image/video), blur background, facecam layouts, split screen, SFX/music library, effects.
P2: curves editor, masking, chroma key.

### 3.6 Brand Studio
P0: brand kit (colors, fonts, logo, watermark position/opacity), caption style presets (reusable),
intro/outro clips, thumbnail templates (3 gaming templates), thumbnail generator from a video frame +
text, AI title/description generator. P1: template manager, graphic overlays pack.
Accept: a thumbnail PNG (1280x720) can be generated from a chosen frame using a template.

### 3.7 Content Planner
P0: calendar (month/week), drafts, approved Shorts, drag to schedule, scheduling history, source
attribution view. P1: series, auto-fill slots, recommended posting times (ESTIMATED label).
Accept: scheduling creates a Post record; the publish job runs at the time through the Social Hub.

### 3.8 Social Hub (new page)
P0: connect/disconnect accounts via OAuth (YouTube first), account health (token valid, scopes),
per-platform post composer (title, description, hashtags, visibility, schedule), publish queue with
status and retry, publish history, pre-publish checklist, "Export package" fallback (MP4 + metadata JSON
+ copy buttons) for platforms without API access. P1: TikTok, Instagram Reels, Facebook Reels adapters
(only after verifying official requirements, section 13). P2: X.
Accept: with a connected YouTube channel, a Short uploads as private first, then can be set public/scheduled.

### 3.9 Analytics
P0: YouTube Analytics pull for connected channel (views, avg view duration, avg % viewed, viewed vs
swiped-away if available, subscribers gained), per-Short table, top Shorts, category performance
(by moment category), publishing frequency. Labels: ACTUAL (from API) vs ESTIMATED (our model).
P1: AI recommendations (LLM over our own stored metrics; label as suggestions), feedback loop (section 14).
Accept: metrics are stored with pulledAt; charts never mix actual and estimated without labels.

---
## 4. ARCHITECTURE
```
 [React SPA :5173] --REST + SSE--> [Node API :4000] --> [MongoDB :27017]
                                        |  \--> [Redis :6379] <-- BullMQ queues
                                        |
                  +---------------------+----------------------+
                  v                     v                      v
           [ingest worker]      [render worker]        [publish/metrics worker]
           ffprobe, thumbs,     FFmpeg from EDL,       platform adapters,
           proxy, (url fetch)   captions (ASS)         YouTube Analytics API
                  |
                  v  HTTP (localhost)
           [AI engine :8000 FastAPI]  -- Ollama :11434 (local)  /  Gemini API (optional)
             whisper, scenes, audio/vision signals, GTA labelling, scoring
        All services share MEDIA_ROOT (local disk) through the StorageDriver abstraction.
```
Data flow rules
- Browser never talks to the AI engine, Redis or MongoDB. Only the Node API is public.
- Long work = queue job. API returns 202 + jobId. Progress reaches the UI via SSE (/api/events).
- Node workers call the AI engine over HTTP; the AI engine exposes async jobs (POST starts, GET polls).
- Media files are never sent through HTTP between services; services exchange paths relative to MEDIA_ROOT.
- Every DB query is scoped by userId (ownership enforced in a repository/service layer, not in routes).

## 5. REPO STRUCTURE (condensed; keep modules small, one responsibility per file)
```
clipforge-ai/
  AGENTS.md  README.md  docker-compose.yml  .env.example
  docs/ (CLIPFORGE_MASTER_SPEC.md, PROGRESS.md, research/)
  frontend/src/{pages/<page>/{Page.jsx,components/},components/{ui,layout,common},services,hooks,store,
                routes,utils,constants,styles/tokens.css}
  backend/src/{config,modules/<module>/{*.controller,*.service,*.routes,*.validation}.js,models,
               middleware,queues,workers,services/{storage,publishers,llm?},utils}
  ai-engine/app/{api,core,pipelines,processors,providers/{base,ollama,gemini},transcription,vision,
                 highlight_detection,scoring,gta_intelligence/{config/events.gta6.json,...}}
  video-worker/ (FFmpeg command builders + tests; may live inside backend/src/workers if simpler)
  media/ (gitignored: uploads, proxies, frames, transcripts, clips, exports, thumbs)
```
Modules in backend/src/modules: auth, dashboard, video-library, ai-studio, shorts-manager,
video-editor, brand-studio, content-planner, social-hub, analytics.

## 6. ENVIRONMENT (Windows 11, 16GB RAM, RTX 3050 6GB)
- Install: Git, Node.js LTS, Python 3.11+, FFmpeg (in PATH), Ollama, Docker Desktop (for MongoDB + Redis;
  Redis has no official native Windows build, so use Docker or WSL2).
- Task T00 creates `scripts/doctor` that checks: node/npm, python, ffmpeg + ffprobe, NVENC availability
  (`ffmpeg -encoders` contains h264_nvenc), nvidia-smi, Ollama reachable, Docker, Mongo/Redis reachable,
  free disk space, MEDIA_ROOT writable. It prints PASS/FAIL per check with fix hints.
- GPU policy (critical): ONE heavy GPU job at a time. Whisper, vision labelling and NVENC render must not
  run concurrently. Implement a GPU lock (Redis lock) shared by analyze and render queues.
- Ollama: set keep_alive so models unload after use; never load two models at once. Choose the vision
  model by testing `ollama list` for a small vision-capable model (about 4B parameters or less, quantized)
  and record the chosen tag in .env; do not hardcode model names in code.
- Whisper: start with a small model, int8 on GPU if memory allows, else CPU. Configurable via env.
- Use proxy files (720p, 30 fps) for analysis and previews; originals only for final render.
- NVENC encode with fallback to libx264 when NVENC fails.

## 7. DATA MODELS (Mongoose; timestamps on all; indexes on userId + status + createdAt)
- User: email, passwordHash, name, role, settings{llmProvider, whisperModel, defaultBrandKitId}
- Video: userId, title, sourceType(upload|url), sourceUrl, creatorName, game(default "gta6"), filePath,
  proxyPath, thumbPath, meta{duration,fps,width,height,vcodec,acodec,size}, status, permissionId,
  analysisStatus, error
- PermissionRecord: userId, videoId, type, creatorName, sourceUrl, evidenceNote, evidenceFilePath,
  attestedAt, attestedBy
- Transcript: videoId, language, model, words[{w,s,e,c}] (own collection or chunked file; 16MB doc limit)
- SignalSet: videoId, filePath (binary/JSON series at 1 Hz: audio, motion, hype, chat, vision), version
- Scene: videoId, index, start, end
- Moment (candidate): videoId, start, end, category, confidence, score, subScores{hook,flow,payoff,fit},
  signals{audio,motion,transcript,vision,chat}, reasons[], origin(ai|user), state(suggested|confirmed|
  rejected), analysisRunId
- AnalysisRun: videoId, params, stages[{name,status,startedAt,endedAt,error}], weightsProfile
- Short: userId, videoId, momentId, editId, title, description, hashtags[], status, renderPath, thumbPath,
  duration, layout, captionPresetId, variantOf, perceptualHash, sourceCreator, sourceUrl
- Edit (project): userId, shortId, version(int), edl(object, section 12), assets[], updatedAt
- Asset: userId, kind(video|audio|image|font|sfx), path, meta, licenseNote
- BrandKit: userId, name, colors[], fonts[], logoPath, watermark{pos,opacity,scale}, introPath, outroPath
- CaptionPreset: userId, name, style{font,size,color,outline,highlightColor,position,animation}
- ThumbnailTemplate: userId|system, name, layers[]
- SocialAccount: userId, platform, externalId, displayName, scopes[], accessTokenEnc, refreshTokenEnc,
  expiresAt, status
- Post: userId, shortId, socialAccountId, platform, title, description, hashtags[], visibility, scheduledAt,
  status(draft|scheduled|publishing|published|failed), remoteId, remoteUrl, error, attempts
- Metric: postId, pulledAt, views, avgViewDuration, avgViewPct, viewedVsSwiped, subsGained, likes, comments
- Job: queue, type, refType, refId, state, progress, error, attempts, startedAt, endedAt
- AuditLog: userId, action, entity, entityId, meta, at
Encryption: tokens encrypted at rest with AES-256-GCM using TOKEN_ENC_KEY from env.

## 8. REST API (all under /api, JSON, JWT; 202 for async)
Auth: POST /auth/register, /auth/login, /auth/refresh, /auth/logout, GET /auth/me
Dashboard: GET /dashboard/summary, /dashboard/activity
Videos: GET /videos, POST /videos (upload), POST /videos/import-url (gated), GET/PATCH/DELETE /videos/:id,
  POST /videos/:id/permission, GET /videos/:id/stream (range requests), GET /videos/:id/thumb
AI Studio: POST /videos/:id/analyze {stages?, weightsProfile?}, GET /videos/:id/analysis,
  GET /videos/:id/transcript, /scenes, /signals, GET /videos/:id/moments, PATCH /moments/:id {state,start,end},
  POST /videos/:id/search {query}, POST /moments/:id/create-short, POST /analyze/batch
Shorts: GET /shorts, GET/PATCH/DELETE /shorts/:id, POST /shorts/:id/render, /regenerate, /metadata,
  /variants, POST /shorts/export-batch, GET /shorts/:id/download
Editor: GET /edits/:id, PUT /edits/:id (If-Match version), POST /edits/:id/render, GET /edits/:id/render-status,
  POST /assets (upload), GET /assets
Brand: CRUD /brand-kits, /caption-presets, /thumbnail-templates, POST /thumbnails/generate
Planner: GET /planner/calendar, POST /posts (schedule), PATCH /posts/:id, DELETE /posts/:id
Social: GET /social/accounts, POST /social/connect/:platform, GET /social/callback/:platform,
  DELETE /social/accounts/:id, POST /posts/:id/publish-now, GET /posts/:id/checklist,
  POST /shorts/:id/export-package
Analytics: GET /analytics/overview, /analytics/shorts, /analytics/categories, POST /analytics/refresh
Events: GET /events (SSE: job progress, status changes)
Health: GET /health (db, redis, ai-engine, ffmpeg)
Conventions: validation on every route (zod or joi), consistent error shape
{error:{code,message,details?}}, pagination {page,limit}, no stack traces to clients.

## 9. JOB QUEUES (BullMQ)
| Queue | Concurrency | Job types |
|---|---|---|
| ingest | 2 | probe, thumbnail, proxy, url-fetch |
| analyze | 1 (GPU lock) | transcribe, scenes, signals, vision-label, score |
| render | 1 (GPU lock when NVENC) | render-short, render-edit, thumbnail-render |
| publish | 2 | publish-post |
| metrics | 1 | pull-metrics (repeatable) |
Rules: idempotent jobs (skip if output exists and inputs unchanged), retries with exponential backoff
(max 3), progress 0-100 stored in Job and emitted over SSE, cancellation supported, stalled-job
recovery on restart, temp files cleaned on failure, structured logs (jobId, videoId).

## 10. AI ENGINE AND GTA INTELLIGENCE
### 10.1 Pipeline (each stage writes outputs, safe to re-run)
1. normalize: FFmpeg proxy 720p/30fps + audio.wav 16 kHz mono.
2. transcribe: faster-whisper with word timestamps -> Transcript.
3. scenes: PySceneDetect on proxy -> Scene list (also used to snap clip boundaries).
4. signals (1 Hz series, normalized 0..1): audio_energy (RMS/loudness peaks + spectral flux),
   motion (frame difference/optical-flow magnitude, downscaled), transcript_hype (exclamations, hype
   lexicon, laughter tokens, speech rate), chat_spike (only if chat log supplied, Twitch VOD; else absent).
5. candidate windows: combine signals into per-second hype curve; peak selection with NMS (no two
   candidates overlap more than 30%); keep top K (default 40 per hour of video).
6. vision-label: sample keyframes (about 1 per 2 s) ONLY inside candidate windows; send to the vision
   provider with the JSON prompt (10.5); get {event, intensity, confidence, hud, caption_idea}.
7. score + rerank: weighted score (10.3) then LLM rerank of top 15 for hook/flow/payoff (text-only call).
8. boundaries: event-class duration from config (10.2), pre/post roll, snap start/end to nearest scene
   cut and word boundary; trim dead air using transcript gaps.
9. persist Moments (state=suggested) + reasons. Never auto-publish anything.
Edited-footage reality: source videos from other creators contain cuts, overlays, memes and facecams.
Do not assume a continuous game clock or fixed HUD position. Use cut detection first, treat each
shot as a unit, and treat vision labels as hints with confidence, not facts.
Skip game-identification for v1 (single game). Keep a `game` field so a classifier can be added later.

### 10.2 GTA 6 event taxonomy (config file: ai-engine/app/gta_intelligence/config/events.gta6.json)
Data-driven, because GTA 6 HUD and events must be verified on real footage. Initial defaults (tune later):
| id | tier | signals that matter | min | target | max | pre | post |
|---|---|---|---|---|---|---|---|
| police_chase | B | vision, audio, motion | 15 | 25-40 | 55 | 3 | 3 |
| police_escape | B | vision, motion | 12 | 20-35 | 50 | 4 | 3 |
| car_crash | A | audio, motion, vision | 6 | 8-15 | 25 | 3 | 3 |
| shootout | A | audio, motion, vision | 10 | 15-30 | 45 | 3 | 3 |
| explosion | A | audio, motion | 5 | 6-12 | 20 | 2 | 3 |
| stunt_drift | B | vision, motion | 8 | 10-20 | 35 | 2 | 2 |
| supercar_showcase | B | vision | 8 | 10-20 | 30 | 1 | 2 |
| funny_npc | C | vision, transcript, audio | 8 | 10-20 | 30 | 3 | 3 |
| unexpected_incident | C | audio, vision, transcript | 8 | 10-25 | 40 | 3 | 3 |
| story_dialogue | C | transcript | 15 | 20-40 | 55 | 1 | 2 |
| emotional_scene | C | transcript, vision | 15 | 20-40 | 55 | 1 | 2 |
| cinematic_environment | C | vision | 8 | 10-20 | 30 | 0 | 1 |
| streamer_reaction | A/B | audio, transcript | 8 | 10-25 | 40 | 2 | 2 |
| discovery_easter_egg | C | transcript, vision | 12 | 15-35 | 55 | 3 | 3 |
Tier A = reliably approximated by audio/motion/transcript; Tier B = needs the vision model; Tier C = hard,
always shown as LOW-CONFIDENCE suggestions. Do not claim accuracy for any tier until validated (section 17).
Durations are the clamp for clip length; final clip is also clamped to 15..59 s unless the user overrides
(Shorts may be longer, but default to short for retention).

### 10.3 Scoring (weights profile JSON; profiles per source type)
score = sum(w_i * signal_i) then multiplied by (0.7 + 0.3*vision_confidence) when vision exists.
Profile "stream_vod_with_chat": audio .20, chat .15, vision .30, transcript .15, motion .10, rerank .10
Profile "edited_youtube": audio .25, vision .35, transcript .15, motion .15, rerank .10 (chat absent)
Profile "silent_gameplay": audio .20, vision .40, motion .25, transcript .05, rerank .10
Weights are config, versioned per AnalysisRun, and tunable by the feedback loop (section 14).
Sub-scores shown on cards: hook (first 3 s intensity), flow (no dead air, continuity), payoff (clear
ending), fit (taxonomy match).

### 10.4 Provider abstraction (ai-engine/app/providers)
```
class LLMProvider(Protocol):
    def label_frames(self, frames: list[bytes], prompt: str, schema: dict) -> dict: ...
    def rank(self, items: list[dict], instructions: str) -> list[dict]: ...
    def write(self, task: str, context: dict, style: str) -> dict: ...
```
Implementations: OllamaProvider (default) and GeminiProvider. Chosen per task via env/settings:
LABEL_PROVIDER, RANK_PROVIDER, WRITE_PROVIDER. Requirements: JSON-only outputs validated with Pydantic,
one retry on invalid JSON, timeouts, caching by (videoHash, timestamp, promptVersion), rate limiter for
Gemini, graceful fallback to Ollama if Gemini errors or quota hits. Model names come from env
(OLLAMA_VISION_MODEL, OLLAMA_TEXT_MODEL, GEMINI_MODEL); verify current names in official docs.
Send Gemini only keyframes and text, never whole videos, and show a privacy notice in Settings.

### 10.5 Prompts (versioned files in ai-engine/app/prompts/, with a promptVersion string)
Vision label (return ONLY JSON):
{"event":"<one taxonomy id or none>","intensity":0-10,"confidence":0-1,
 "visible":["wanted_indicator","police_vehicle","minimap","facecam","overlay_text"],
 "caption_idea":"<=8 words","notes":"<=15 words"}
Rules in prompt: only report what is visible; if unsure return event "none"; do not guess story context.
Rerank: input = list of {id, category, transcript_snippet, signals}; output = [{id, hook, flow, payoff,
reason(<=20 words)}] JSON only. Metadata writer: output {title(<=70 chars), description, hashtags[<=8]}.

### 10.6 Natural-language moment search
Embed transcript chunks + moment labels (local embedding model through Ollama if available, else keyword
BM25 fallback). POST /videos/:id/search returns ranked moments with matched text. Keep optional (P1 if
embeddings are not available on the machine).

### 10.7 AI engine API (FastAPI)
POST /v1/jobs {type, videoId, paths, params} -> {jobId}; GET /v1/jobs/{id} -> {state, progress, result?,
error?}; POST /v1/jobs/{id}/cancel; GET /v1/health (models available, GPU memory, provider status).
Pydantic request/response models; no business logic in route handlers; pipelines are plain functions.

---
## 11. VIDEO PROCESSING AND RENDER
### 11.1 Ingest
ffprobe JSON -> Video.meta. Thumbnail at 10% of duration (and a 5-frame strip for scrubbing). Proxy:
`-vf scale=-2:720 -r 30 -c:v libx264 -preset veryfast -crf 23 -c:a aac` (use NVENC if available).
Audio for analysis: 16 kHz mono WAV. Validate the container/streams with ffprobe before accepting upload.
Upload hardening: allow-list of extensions + ffprobe verification, size limit, random server filename,
never trust client mime type.

### 11.2 Layout engine (JSON presets; one renderer handles all)
Canvas 1080x1920. Presets: gameplay_full (center crop), gameplay_facecam_split (gameplay about 65% top,
facecam about 35% bottom), facecam_circle (overlay), blur_fill (16:9 centered over blurred zoomed copy),
dual_stack. Each preset = list of regions {src: game|cam, srcRect, dstRect, shape, border}.
SourceProfile per creator stores cam/game rects (detected by face detection over sampled frames, user can
drag-adjust once, reused for every video of that creator).
Reframing: crop center follows a smoothed path (moving average); fallback blur_fill when confidence low.

### 11.3 Captions
faster-whisper word timestamps -> ASS file (karaoke-style word highlight, emphasis words optional via
LLM). Caption presets map to ASS styles. Burn in with the FFmpeg `subtitles`/`ass` filter. Fonts come from
the brand kit folder; set fontsdir explicitly. Captions editable per word in the editor; changes regenerate ASS.

### 11.4 Auto-render of a Short from a Moment (no manual editing required)
Moment range -> layout -> captions -> brand watermark -> loudnorm audio -> 1080x1920 H.264/AAC. This
creates an Edit (EDL) automatically so the user can open it in the editor and refine.

### 11.5 EDL -> FFmpeg builder (video-worker; heavily unit-tested)
Input: Edit.edl. Output: argument ARRAY for spawn (never a shell string). Build filter_complex from tracks:
trim/setpts per clip, scale/crop/overlay with enable='between(t,a,b)', speed via setpts/atempo (chain
atempo for >2x or <0.5x), fade, volume/afade, amix, text via ASS or drawtext (prefer ASS), transitions via
xfade/acrossfade (P1). Escape all user text. Validate with ffprobe: duration within 0.1 s of EDL duration,
resolution as requested, audio present. Golden-file tests for generated commands.
Rendering parameters: -c:v h264_nvenc -preset p5 -cq 19 (fallback libx264 -preset medium -crf 18),
-pix_fmt yuv420p, -movflags +faststart, audio aac 192k. Progress parsed from `-progress pipe:1`.

## 12. VIDEO EDITOR (CapCut-inspired, built in tiers)
### 12.1 Principles
Non-destructive: originals are never modified; the EDL is the single source of truth. Preview is
approximate (browser); export is exact (FFmpeg). Keep the timeline custom and small rather than adopting
a heavy library; if evaluating a library, list pros/cons in PROGRESS.md before adding it.

### 12.2 EDL schema (version 1; validate with JSON Schema on save)
```
{ "version":1, "id":"...", "fps":30, "resolution":[1080,1920], "duration":42.5,
  "assets":[{"id":"a1","kind":"video","path":"...","duration":3600}],
  "tracks":[
    {"id":"v1","type":"video","items":[
      {"id":"i1","assetId":"a1","start":0,"duration":12,"in":845.2,"out":857.2,
       "transform":{"x":0,"y":0,"scale":1,"rotation":0,"opacity":1,"crop":[0,0,1,1]},
       "speed":1,"reverse":false,"volume":1,"fadeIn":0,"fadeOut":0.3,
       "keyframes":{"scale":[{"t":0,"v":1,"ease":"easeOut"},{"t":0.3,"v":1.15}]},
       "transition":{"type":"none","duration":0}}]},
    {"id":"a1","type":"audio","items":[]},
    {"id":"t1","type":"text","items":[{"id":"x1","start":1,"duration":3,"text":"NO WAY","style":"..."}]}],
  "captions":{"source":"transcript","presetId":"...","offset":0},
  "layout":{"preset":"gameplay_facecam_split","regions":[...]},
  "export":{"format":"mp4","width":1080,"height":1920,"fps":30,"bitrate":null} }
```
Time units are seconds (float). All items have unique ids. Migrations: every schema change bumps version
and ships a migration function with tests.

### 12.3 Frontend architecture
- State: Zustand store for the editor (EDL + selection + playhead + zoom + UI flags). Mutations through
  command functions that produce immer patches -> undo/redo stack (limit 200). Autosave debounced
  (1.5 s) via PUT /edits/:id with If-Match version; on conflict, show a non-destructive merge prompt.
- Timeline: DOM or canvas rendering with virtualization for long tracks; pixels-per-second zoom; snapping
  to playhead, item edges, markers, scene cuts; drag/trim handles with pointer events; keyboard shortcuts
  (Space play, S split, Delete, Ctrl+Z/Ctrl+Shift+Z, +/- zoom).
- Preview: one master clock (requestAnimationFrame) drives hidden/visible <video> elements for active items;
  canvas layer for text/overlays; use proxy files; allow frame-accurate seek on pause.
- Properties inspector: transform, speed, volume, fades, crop, text style, keyframes (P1).
- Media library: assets from the project; drag onto tracks.
- Export dialog: resolution/aspect/fps, caption on/off, brand watermark, then POST /edits/:id/render and
  show progress via SSE; download when ready.
### 12.4 Tier plan
T1 (P0): tracks, move/trim/split/delete, zoom, snapping, preview, undo/redo, autosave, text, captions,
volume/fades, speed, aspect ratio, crop/position/scale, export.
T2 (P1): keyframes (scale/position/opacity), fade/zoom transitions, reverse, image/video overlays, blur
background, layouts (facecam/split), SFX + music library, waveform display.
T3 (P2): curves, masks, chroma key, effects library.
Never mark a tier complete unless export output matches the preview within reason and tests pass.

## 13. SOCIAL HUB (publishing)
### 13.1 Architecture
PublisherAdapter interface: {platform, requiredScopes, connect(), refresh(), validate(post), publish(post,
filePath), getStatus(remoteId)}. Registry loads adapters by platform. Tokens encrypted (section 7).
OAuth with state + PKCE where supported; callback validates state; scopes minimal.
### 13.2 Platforms
- YouTube (P0): Data API videos.insert (resumable). Facts found in research: OAuth with the
  youtube.upload scope; uploads from API projects not yet audited are forced to PRIVATE; quota cost
  and limits changed over time and sources conflict. The agent MUST read the current official docs and
  the Cloud Console quota page before coding and document the quota in PROGRESS.md. Scheduling uses
  status.publishAt on a private upload. Analytics via YouTube Analytics API.
  Plan: upload as private for review -> user confirms -> set public/schedule. Apply for compliance audit
  later (documented in docs/YOUTUBE_AUDIT.md).
- TikTok, Instagram Reels, Facebook Reels (P1): each has its own app review, account type and upload
  requirements (reported: unaudited apps may be limited to private posts; Instagram requires a
  Business/Creator account and a publicly reachable video URL). VERIFY in official docs before building.
  Until verified and approved, these platforms use the Export Package fallback.
- X (P2).
### 13.3 Export package fallback
ZIP/folder: final MP4, metadata.json (title, description, hashtags, attribution), thumbnail, and per-
platform text files. UI offers copy buttons and "open platform upload page" links.
### 13.4 Reliability
Publish job states, idempotency key per Post (never double-post), retry with backoff on transient errors,
clear error mapping (quota exceeded, token expired, policy violation), notification via SSE + activity log.

## 14. ANALYTICS AND FEEDBACK LOOP
Pull metrics 48 h and 7 d after publish (repeatable job) plus manual refresh. Store raw API numbers
exactly (ACTUAL). Our own derived values (predicted score, recommended times) are ESTIMATED and labeled.
Feedback loop (P1): for each Short store features (event category, sub-scores, length, layout, caption
preset, hook text, post time) and outcomes (viewed vs swiped away, avg % viewed). Start with simple
correlations per category; only after >= 30 published Shorts adjust weights profiles (versioned, reversible,
never silent). Show "why" in the UI. Do not present any model output as a guarantee of virality.

## 15. FRONTEND RULES (light now, redesigned by Claude later)
- Functional and clean, NOT elaborate: Tailwind v4 utilities, shadcn/ui-compatible primitives, no
  glassmorphism, Framer Motion optional (only for tiny transitions). Dark theme default via CSS variables in
  styles/tokens.css only (colors, spacing, radius, typography). No hardcoded colors in components.
- Separate concerns so a redesign never breaks logic: `services/` (API calls), `hooks/` (TanStack Query
  hooks + SSE hook), `store/` (Zustand: editor only), `components/` (pure presentational, props in/out),
  `pages/<page>/Page.jsx` (composition only).
- All 9 pages routable, no dead buttons: if a feature is not built yet, hide it (do not show fake UI).
- States: loading skeletons, empty states, error banners with retry, success toasts.
- Accessibility basics: labels, focus rings, keyboard navigation in lists and the timeline.
- JSDoc typedefs for API shapes in `frontend/src/types.js` so a later TypeScript migration is easy.

## 16. SECURITY CHECKLIST (must pass before "done")
Passwords hashed (argon2 or bcrypt), JWT access token short-lived + refresh token in httpOnly secure
cookie, CORS allow-list, rate limiting on auth and import endpoints, helmet headers, input validation
everywhere, file upload hardening (11.1), path traversal prevention (resolve + verify inside MEDIA_ROOT),
no shell interpolation (spawn arrays), SSRF allow-list for URL import, ownership checks on every
resource (tests prove user B cannot read user A's data), secrets only via env (.env.example has names
only), encrypted tokens, signed or auth-checked media URLs (no public directory listing), audit log for
permission/publish actions, dependency audit (npm audit / pip-audit) noted in PROGRESS.md.

## 17. TESTING AND VALIDATION
- Backend: unit tests (services, EDL builder golden files), API tests (auth, ownership, validation),
  queue tests with a test Redis.
- AI engine: pytest with tiny fixture videos; provider tests with mocked responses; JSON validation tests.
- Frontend: component tests for critical widgets (timeline math, store commands); a minimal end-to-end
  smoke test (upload sample -> analyze -> approve -> render) using Playwright or an equivalent script.
- Validation dataset (owner provides): at least 30 minutes of licensed/self-recorded footage with a CSV of
  hand-labelled moments {start,end,category}. Metrics: precision@5 and recall@10 per tier; report honestly.
  Until measured, UI labels every AI moment as a suggestion and docs make no accuracy claims.
- Performance budget on target hardware: analysis of a 10-minute 1080p video completes without GPU OOM;
  record timings per stage in docs/PROGRESS.md.

## 18. ROADMAP (30 days; cut-lines defined so scope cannot explode)
Week 1: T00-T05 foundation (doctor, scaffold, auth/models, storage + library + ingest jobs, queues + SSE).
Week 2: T06-T11 AI engine (providers, transcription, signals, GTA labelling, scoring, AI Studio UI).
Week 3: T12-T15 Shorts Manager + auto render, EDL + render service, editor core (T1), captions.
Week 4: T16-T22 Brand Studio (basic), Social Hub (YouTube), Planner, Analytics, URL import (gated),
hardening, docs.
Cut-lines if behind at the end of week 3: drop thumbnails beyond 1 template, AI recommendations, natural-
language search, editor T2, URL download (keep file upload + Export Package), non-YouTube adapters.
Definition of MVP: upload -> analyze -> approve moment -> auto-render captioned Short -> open/edit in
editor -> export -> (YouTube private upload OR Export Package).

## 19. USAGE-EFFICIENT WORKFLOW (the agent must follow)
- Work in task cards (Appendix B). One card per request. Read only listed sections.
- Keep replies short: plan (<=10 lines) -> implementation -> commands run + results -> 5-line summary.
- Do not paste unchanged files; do not re-explain the spec; do not repeat earlier answers.
- Prefer targeted edits. Generate boilerplate with scripts/commands rather than hand-writing repetitive code.
- Run tests narrowly (only affected packages) during a task; full suite once at the end of a phase.
- If a task is bigger than expected, split it and propose the split instead of doing everything at once.
- Record decisions and open questions in docs/PROGRESS.md (not in chat).

## 20. ANTI-MISTAKE RULES AND DEFINITION OF DONE
Common failure modes to avoid: inventing API endpoints or package names; claiming tests pass without
running them; leaving placeholders; breaking working modules; mixing ACTUAL and ESTIMATED metrics;
publishing without the permission gate; running two GPU jobs concurrently; building the whole editor
at once; adding features not in this spec.
A task is DONE only when: code complete, lint passes, relevant tests pass (commands + output shown),
manual smoke test described and passed, docs/PROGRESS.md updated, no new secrets committed, spec
acceptance criteria for the touched page/module met.
Known risks (keep visible): GPU/VRAM limits; GTA 6 HUD unknown until real footage; platform API
approvals; browser preview drift vs FFmpeg export; copyright exposure of third-party footage.

---
## APPENDIX A - .env.example (names only; fill locally, never commit real values)
```
NODE_ENV=development
API_PORT=4000
MONGO_URI=mongodb://localhost:27017/clipforge
REDIS_URL=redis://localhost:6379
JWT_ACCESS_SECRET=
JWT_REFRESH_SECRET=
TOKEN_ENC_KEY=
MEDIA_ROOT=./media
AI_ENGINE_URL=http://localhost:8000
MAX_UPLOAD_MB=4096
ALLOW_URL_DOWNLOAD=false
YTDLP_PATH=
FFMPEG_PATH=ffmpeg
FFPROBE_PATH=ffprobe
USE_NVENC=true
LABEL_PROVIDER=ollama
RANK_PROVIDER=ollama
WRITE_PROVIDER=ollama
OLLAMA_URL=http://localhost:11434
OLLAMA_VISION_MODEL=
OLLAMA_TEXT_MODEL=
GEMINI_API_KEY=
GEMINI_MODEL=
WHISPER_MODEL=small
WHISPER_DEVICE=auto
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=http://localhost:4000/api/social/callback/youtube
FRONTEND_ORIGIN=http://localhost:5173
```

## APPENDIX B - TASK CARDS (copy ONE into the agent per request)
Format: Task | Read sections | Suggested model + effort | Deliverable | Done when
T00 Environment doctor + repo init | 1,6,16 | Sol Medium (or Luna) | scripts/doctor, git, docker-compose for Mongo+Redis, README setup | doctor prints all PASS
T01 Monorepo scaffold | 5,15 | Sol Medium | three apps boot, lint, env loading, health endpoints | /health shows db, redis, ai-engine
T02 Auth + core models | 7,8,16 | Sol Medium | register/login/refresh, ownership middleware, base models | tests prove isolation between users
T03 Storage + uploads + Video Library API/UI | 2,3.2,7,8,11.1 | Sol Medium | upload, list, delete, permission record | upload sample -> row + file; delete cleans both
T04 Ingest jobs (probe/thumb/proxy) | 9,11.1 | Sol Medium | ingest queue + worker | thumb + proxy created, metadata saved
T05 Queue infra + SSE + Dashboard | 3.1,4,9 | Sol Medium | job states, SSE hook, dashboard summary | UI shows live job progress
T06 AI engine skeleton + providers | 10.4,10.7,6 | ASTRA Medium | FastAPI app, job API, Ollama/Gemini adapters, health | health shows models; mocked provider tests pass
T07 Transcription + scenes | 10.1(2-3) | Sol Medium | words JSON, scene list stored | words timestamps verified on sample
T08 Signals + candidate windows + NMS | 10.1(4-5),10.3 | ASTRA Medium | signal series + hype curve + candidates | candidates plausible on sample; unit tests for NMS
T09 Vision labelling (GTA taxonomy) | 10.2,10.4,10.5 | ASTRA Medium | frame sampler, prompts, cache, validation | JSON valid >95% on sample; VRAM safe
T10 Scoring + rerank + boundaries | 10.1(7-9),10.3 | ASTRA Medium | Moments persisted with reasons | boundaries snapped to scenes/words; tests
T11 AI Studio UI | 3.3,8,15 | Sol Low | transcript, hype curve, moment list, confirm/reject | full flow from UI works
T12 Shorts Manager + auto render | 3.4,11.2-11.4 | ASTRA Medium | create Short from Moment, render job, gallery | downloadable 1080x1920 MP4 with captions
T13 EDL schema + render builder | 11.5,12.2 | ASTRA Medium | JSON Schema, builder, golden tests | render of sample EDL verified with ffprobe
T14 Editor core (T1 tier) | 12.1,12.3,12.4,15 | ASTRA Medium (split into 3 requests) | timeline, preview, undo/redo, autosave, export | edit persists after reload; export matches EDL
T15 Captions studio + presets | 11.3,3.6 | Sol Medium | ASS generation, preset editor, per-word edit | burned captions correct on sample
T16 Brand Studio (basic) | 3.6 | Sol Low | brand kit, watermark, 1-3 thumbnail templates | thumbnail PNG generated from frame
T17 Social Hub (YouTube) | 13,16 | Sol Medium (Astra if blocked) | OAuth, private upload, scheduling, checklist, export package | private upload succeeds with a test channel
T18 Content Planner | 3.7 | Sol Low | calendar, schedule, history | scheduled post publishes via hub
T19 Analytics | 3.9,14 | Sol Medium | metrics pull + pages with ACTUAL/ESTIMATED labels | stored metrics shown correctly
T20 URL import (gated) | 2,16 | Sol Medium | host allow-list, attestation, yt-dlp wrapper, errors | rejects without attestation; works for allowed source
T21 Hardening + tests | 16,17 | ASTRA Medium | security checklist, e2e smoke, perf timings | all checks pass, results in PROGRESS.md
T22 Docs + handover | 18,19 | Luna | README, setup, troubleshooting, architecture notes | fresh clone runs from README
Model/effort guidance: ASTRA only on the cards marked ASTRA, at Medium (Low for simple fixes). Use Sol or
Luna elsewhere. Avoid High/Extra High unless a card is blocked twice; raising effort does not supply
missing information.
