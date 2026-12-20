# Deployment readiness

Status: local compatibility improvements tested; actual Vercel/backend deployment NOT RUN. Public production is NOT approved by local tests.

## Recommended initial architecture

Use Vercel for the static frontend and one persistent VM for Express, the BullMQ worker and Python AI engine. Keep media on a durable disk mounted at the same absolute path for all three processes. Keep MongoDB and Redis private, persistent and backed up. A small invite-only pilot on one host avoids introducing distributed storage or a second rendering lifecycle. Size CPU/RAM and disk from measured workloads; the local reference machine has 16 GB RAM. Cloud CPU latency has not been benchmarked.

Windows preserves installed Arial and existing brand-font mappings. Linux discovers installed Liberation Sans (preferred Arial-compatible fallback), then DejaVu Sans; `FONT_DIRECTORY` selects one trusted absolute directory. Native brand filenames precede deterministic fallbacks. Missing fonts, unsafe paths and symlink escapes fail clearly. Install rendering fonts with their distro license notices. Separately, the frontend bundles 30 OFL-licensed WOFF2 web fonts covered by frontend/public/fonts/LICENSES.txt. Do not copy proprietary Windows fonts. FFmpeg requires libass/drawtext; encoding is CPU libx264/AAC and CUDA Whisper remains disabled. Ollama/GPU are optional for explicit Gemini analysis.

Actual network-disabled linux/amd64 execution produced captioned, branded and watermarked 1080×1920 H.264/AAC with both stream durations exactly 3.000000 seconds. Both normal and letter-spacing ASS variants passed. The final decoded frame has 683 caption, 3265 brand and 1024 watermark pixels and is readable. A 1280×720 PNG thumbnail also passed. This verifies the actual builder, path checks and output verifier, not every template/effect or complete Linux service deployment. Browser/Windows/Linux font metrics can differ.

Independent ephemeral services do not share media. Render's [disk documentation](https://render.com/docs/disks) describes service-local persistent disks, not a shared filesystem. Do not place the API, worker and engine in independent disk-backed services and assume their paths match. Object storage/migration is not implemented by this handover.

## Vercel frontend

1. Review and commit the current working tree manually before selecting a deployment revision. No deployment was made during this task.
2. Set the Vercel project root to `frontend`; use the Vite preset, `npm run build`, output `dist`. Ensure the monorepo build can access the repository-level shared files and lockfile. Verify the dashboard's monorepo install settings before deploying.
3. Set `VITE_API_BASE_URL=https://api.example.com` and the public `VITE_GOOGLE_LOGIN_CLIENT_ID`. Never configure provider keys, JWT secrets or Mongo/Redis credentials as frontend variables.
4. `frontend/vercel.json` supplies the SPA fallback. After actual deployment, directly open and refresh `/videos`, `/ai-studio`, `/shorts`, `/editor`, `/planner` and `/settings`; authenticate normally. This hosted browser acceptance is pending. Rewrites do not bypass backend authorization.
5. Use `app.example.com` for the frontend and `api.example.com` for the backend. HTTPS same-site custom domains preserve the existing Strict refresh-cookie policy. An unrelated `vercel.app` origin plus another backend site is NOT a verified session topology; CORS alone cannot make Strict cookies cross-site.

Production builds require an explicit API origin. Remote API origins must use HTTPS; localhost HTTP is allowed only for local production-build smoke checks, never Vercel builds. Do not deploy a bundle built with local development values.

## Persistent backend and engine

Example deployment values (replace placeholders in the hosting secret manager, not in Git):

```dotenv
NODE_ENV=production
API_HOST=0.0.0.0
API_PORT=4000
FRONTEND_ORIGIN=https://app.example.com
AI_ENGINE_URL=http://127.0.0.1:8000
AI_ENGINE_BIND_HOST=127.0.0.1
ANALYSIS_DEFAULT_PROVIDER=gemini
WHISPER_DEVICE=cpu
GEMINI_MODEL=gemini-3.5-flash-lite
ALLOW_URL_DOWNLOAD=false
```

Set `TRUST_PROXY` only to actual ingress IPs/CIDRs, for example `127.0.0.1/32` when a same-host HTTPS reverse proxy is the sole public ingress. The ingress must replace forwarded headers and direct access to the API port must be firewalled. Do not trust arbitrary clients, all hops or `0.0.0.0/0`. Empty configuration keeps Express proxy trust disabled. `FRONTEND_ORIGIN` is one exact origin, with HTTPS required in production; no wildcard credentialed CORS is enabled.

Configure strong independent JWT secrets and a valid 32-byte token-encryption key; retain and back up that encryption key securely or existing Google tokens become unreadable. Use existing `MONGO_URI`, `REDIS_URL`, SMTP and Google configuration names from `.env.example`. Redis DB 0 is required for existing GPU coordination. Managed Redis must support BullMQ's Lua/connection/persistence requirements; an HTTP-only cache endpoint is not a replacement. Set an appropriate non-evicting Redis policy and test persistence/recovery before launch.

Run the backend, worker and engine under supervised processes with graceful SIGTERM handling and sufficient shutdown time. Expose only the HTTPS API ingress. The engine job API has no public authentication boundary and must remain private. MongoDB, Redis, Ollama and worker control interfaces must not be public. For a private engine in another container, set its explicit bind host to `0.0.0.0` and use a reachable internal `AI_ENGINE_URL`; a bind address is not a security boundary.

Use an existing dedicated, non-root, non-symlink `MEDIA_ROOT` outside the application checkout for production, writable only to the service identity. Set the same root on API/engine/worker. Configure an existing `MEDIA_SCRATCH_ROOT` inside it, separate from uploads/renders/avatars/quarantine. Production now refuses `CLIPFORGE_EXPORT_ROOT` and disables server-side independent export copies; local exports are unchanged and existing copies are never removed. Preserve the entire root, ownership records and journals; do not relocate live media or change stored references during deployment. Directory containment is not proof of a dedicated filesystem or hard capacity bound.

Pre-cache the configured faster-whisper model with the deployment identity and verify `local_files_only` operation; no runtime model download is assumed. Install FFmpeg/ffprobe with libx264, AAC, libass and drawtext support. No NVENC or CUDA availability is assumed. Keep exactly one worker and sequential render execution until separately benchmarked.

## Google and external providers

Register the exact frontend HTTPS origin for Google Sign-In and its public client ID in the Vite environment. Configure the YouTube web-client callback as `https://api.example.com/api/social/callback/youtube` and set `GOOGLE_REDIRECT_URI` identically. Use a test channel first; retain existing permission, checklist, audit and explicit visibility-confirmation gates. Optional Analytics consent must preserve the publishing grant on failed upgrades. No real Google acceptance was performed for this hosting topology.

Gemini is the recommended hosted enhanced default. Selecting Local AI still explicitly requests Ollama; it is never silently redirected to Gemini. Missing Ollama/GPU coordination does not make Gemini unavailable. Provider outages can leave deterministic baseline output, which must retain honest provenance rather than claim cloud enhancement.

NVIDIA is optional and explicitly deferred, not a Gemini deployment blocker. Earlier Vision calls returned 503 and text rerank passed. No NVIDIA runtime provider/UI was installed; no further NVIDIA requests were made during closure. Development/testing rights are not public-production rights; any future integration needs separate approval.

## Public-service launch blockers

- Install trusted licensed fonts and verify the target FFmpeg/libass build. Representative Linux caption/brand/thumbnail execution passed; complete hosted acceptance remains pending.
- A durable shared path and backups must be provisioned and tested; ephemeral disks are unacceptable.
- Unset `MAX_UPLOAD_MB` now defaults to 1024 MiB in production and 4096 MiB locally; explicit configuration overrides this. Upload directly to the backend, not through a Vercel Function. Allow multipart overhead at ingress; budget additional proxy, audio, quarantine and render space.
- Storage reporting is not a hard per-user quota. Restricted enrollment and the daily enhanced-admission budget now protect initial access, but lifetime queues, cross-account spend and concurrent disk reservations remain unbounded by a storage ledger. Keep ingress abuse controls and provider-side quotas; unrestricted public launch is not approved.
- Hosted HTTPS cookies, SMTP, OAuth, long uploads, SSE buffering/timeouts, worker restarts and durable recovery need actual deployment acceptance. Preview domains require explicit authorization; do not allow arbitrary origins.
- T20 automated URL download remains disabled and live acceptance deferred. Do not enable it for launch.

## Cost and policy check — 2026-12-19

[Vercel pricing](https://vercel.com/pricing) lists Pro at US$20/month plus applicable usage/taxes; [Hobby](https://vercel.com/docs/plans/hobby) is restricted to personal noncommercial use. Verify seat, usage and domain charges in the owner's account. Backend VM, Windows licensing if selected, durable disk, database, Redis, backups, egress, SMTP and Gemini usage are additional costs. No reliable total was measured or quoted; obtain a region-specific persistent-VM quote before buying. Do not promise free or unlimited operation. Public hosted operation was not tested.

## Health, rollback and recovery

Check API `/health` (Mongo, Redis and engine) and private engine `/health`; inspect worker dispatch and one disposable job before opening access. Health/inventory alone is not successful inference. Verify authenticated media and that anonymous/cross-account requests fail. Check SSE updates without proxy buffering and test deep SPA links.

For rollback, stop new admission, drain/stop executors, preserve DB/Redis/disk and encryption-key backups, then restore the prior reviewed application revision. Never reset databases or delete unknown jobs to make an old release start. Inspect compatibility of any durable record/index change before rollback. Redis restoration/restart may require guarded GPU recovery: see [GPU recovery](GPU_LOCK_RECOVERY.md). Unresolved upload/render/export claims require exact ownership recovery, not timeout takeover. Unknown remote publishing outcomes remain `needs_review`; never issue a fresh upload to resolve uncertainty.

## Owner release checklist

1. Review the complete existing working tree, not only these deployment changes. Run `git status --short --untracked-files=all`, `git diff --check` and inspect each source/test/config diff. Leave `.vscode/settings.json`, actual `.env`, media, logs, databases and dependency directories out of commits. Preserve license notices.
2. Suggested logical groups are prior core/lifecycle stabilization, cloud configuration and regression tests, then documentation/environment template. Shared files contain prior uncommitted work: review hunks rather than assuming each full-file diff belongs to this task. Inspect `git diff --cached` before every owner commit; do not use an indiscriminate `git add .`.
3. Only the owner should create the reviewed commits and `git push origin main`. The working-tree setup snapshot is not proof that GitHub already contains this implementation.
4. Provision licensed fonts, durable shared paths, operational quotas and hosting budget before public access. Configure HTTPS custom domains and Google origins/callbacks in the target project. NVIDIA availability and rights are irrelevant while the optional provider is deferred.
5. Perform separately authorized hosted acceptance: direct SPA navigation/reload, login/refresh/OTP, two-owner isolation, upload/ingest, cloud enhancement without Ollama, captions/branding export, SSE progress and authenticated download. Test long requests, interruption/recovery and backups. Real YouTube publishing needs its own explicit authorization.

## Resource controls and fresh setup evidence

| Configuration | Production default | Scope |
| --- | --- | --- |
| MAX_ACCOUNT_OPERATIONS | 32 | Atomic durable concurrent account claims; deletion fencing preserved |
| MIN_MEDIA_FREE_MB | 1024 | Free-space check before opening an upload; inspection failure rejects |
| UPLOAD_REQUESTS_PER_HOUR | 6 | Owner-scoped API request admission |
| ANALYSIS_REQUESTS_PER_HOUR | 12 | Owner-scoped API request admission |
| RENDER_REQUESTS_PER_HOUR | 30 | Shared editor/Short/batch/brand/thumbnail admission |
| GEMINI_REQUESTS_PER_MINUTE | 10 | Per-provider-instance pacing |
| GEMINI_MAX_OUTPUT_TOKENS | 4096 | Per-response cap |

Blank values select the defaults above under NODE_ENV=production; local development keeps existing behavior. Explicit 0 disables backend limits (do not disable for public traffic); Gemini pacing requires 1–60/minute and output cap accepts 0–8192. API hourly counters are in-memory and per process; restart resets them. Existing auth/OTP throttles, source fencing, one render worker, media validation and deletion/retention rules remain. Managed media remains until explicit owner deletion; no new automatic media-retention policy was introduced. Existing Analytics snapshots still expire after 30 days. These are pilot safeguards, not durable queue/storage quotas, billing or a global spending guarantee. Admins must monitor disk/queue/provider use, restrict pilot registration and retain exact-token offline recovery controls.

Fresh setup verified in an isolated Windows Python 3.13 environment using `python -m venv`, `python -m pip install pip==26.2 -r ai-engine/requirements-dev.txt`, `python -m pip check`, and a secret-free application/shared source snapshot. Requirements installed, pip check passed, and private engine startup returned HTTP 200 with status up. The fresh environment dependency audit reported zero advisories. No model weights or live inference were downloaded/run for this setup check. Keep the monorepo shared directory: copying only ai-engine/app is insufficient. The working venv was not modified. Prior secret-free working-tree npm install/frontend build also passed; neither test claims a fresh GitHub clone of uncommitted code.

Linux setup uses a venv (`python3 -m venv ai-engine/.venv`, then `ai-engine/.venv/bin/python -m pip install pip==26.2 -r ai-engine/requirements-dev.txt`) plus Node/npm, FFmpeg/ffprobe on PATH and licensed distro fonts. Start the engine from ai-engine with `.venv/bin/python -m app`; use the existing npm API/worker commands and supervised graceful shutdown. Full fresh Linux Python installation, target-host service supervision, HTTPS/OAuth/SMTP/SSE, backup restoration and cloud CPU performance remain NOT RUN.

## T23 hosted preparation — IN REVIEW (2026-12-19)

No hosting was purchased or deployed. Use Vercel only for the frontend; use one persistent processing host for the API, worker and private CPU AI engine, with one durable MEDIA_ROOT shared at the same absolute path. Do not use Vercel storage/functions for uploads or processing. Keep the advanced editor sources intact even though the primary navigation focuses on the core workflow.

### Data and storage boundaries

MongoDB Atlas stores owner-scoped records: Video/Short/Edit metadata, transcripts, analysis, permissions, jobs and encrypted OAuth credentials. Video and rendered MP4 bytes remain on disk. The existing BrandKit is a deliberate bounded exception: normalized private PNG logo bytes are limited to 512 KiB, not video storage. Configure an Atlas database user with only required application permissions and narrowly scoped network access/private connectivity. Do not allow unrestricted database ingress. Choose and test the backup/restore capability of the actual Atlas tier; it has not been provisioned here.

| Files | Location/behavior |
| --- | --- |
| Original uploads, ingested proxy/audio/stills/strips and audio-library files | MEDIA_ROOT/uploads; server filenames and owner records authorize access |
| Attempt/final MP4 renders | MEDIA_ROOT/renders/<immutable-user-id>/<short-id>; token-fenced publication |
| Custom avatars | MEDIA_ROOT/avatars; owner ID and generated token |
| Deletion/recovery files | MEDIA_ROOT/quarantine and durable MongoDB journals; uncertain cleanup retained |
| Caption ASS/filter files | Attempt-local render scratch, removed in finally blocks |
| Generated Brand Studio thumbnails | Private process scratch/stdout and authenticated PNG response; scratch cleaned |
| Independent server export copies | Separate configured export destination; intentionally retained across managed-media deletion |

The owner directory structure is additional containment, not authorization. Original filenames are UUIDs in a shared uploads directory; ownership queries, canonical paths, hardlink/symlink checks and reference guards prevent cross-account access. API/worker/engine must see the same durable namespace. Do not introduce S3/R2 or destructively rearrange existing files for this deployment.

### Hosted limits and enrollment

Set production variables in the hosting secret manager; leave local .env unchanged. Exact allowlisted emails are personal configuration and must not be committed.

```dotenv
NODE_ENV=production
FRONTEND_ORIGIN=https://app.example.com
VITE_API_BASE_URL=https://api.example.com
ANALYSIS_DEFAULT_PROVIDER=gemini
ENROLLMENT_MODE=restricted
ENROLLMENT_EMAILS=invited@example.com
MAX_UPLOAD_MB=1024
MAX_SOURCE_DURATION_SECONDS=3600
ENHANCED_ANALYSIS_PER_DAY=3
ALLOW_URL_DOWNLOAD=false
```

The invitation is an exact-email allowlist, not a bearer invitation token or domain wildcard. Restricted enrollment is the production default when unset; an empty list admits no new accounts. Registration/send/resend and final account creation check it; verified Google identity cannot bypass it by creating a new account. Existing users retain their sign-in method and credentials. Local development remains open unless explicitly restricted. Do not select open enrollment for the initial pilot.

The upload cap is 1024 MiB (1 GiB), not decimal GB. The 3600-second limit is checked against FFprobe's actual original duration before database acceptance; existing rollback/ownership tracking handles rejection. Existing accepted media is not retroactively removed. The local upload default remains 4096 MiB and the new duration/daily limits default to disabled locally. Explicit MAX_UPLOAD_MB=4096 in a copied local template will override the hosted default: set the hosted value deliberately.

Enhanced admission uses an atomic, durable MongoDB counter on the owner User, with a forward-only UTC date window. Concurrent starts across videos and explicit retries share it; Standard analysis does not consume it. A failed/ambiguous admission can consume a reservation; reservations are not unsafely refunded. This is a maximum admitted-attempt budget, not a successful-inference metric. Provider-level pacing/output limits and API hourly limits remain additional controls. The counter disappears with account deletion. A value of zero disables this configurable budget; do not disable it for public traffic.

Existing analysis and render queues both set BullMQ global concurrency to one and each worker concurrency to one. This is stronger than one simultaneous job per user and preserves sequential rendering across worker instances sharing the same queue/prefix. Do not raise the global settings or deploy divergent queue prefixes to bypass this limit. Source admission, multi-source leases and affected export regressions passed against disposable Redis; this does not establish hosted worker capacity.

A hard 5 GiB per-user storage quota is NOT implemented. Current settings show partial referenced-file usage, explicitly excluding audio-library, temporary/orphaned and independent export files. The free-space guard is not a byte reservation and cannot guarantee quota admission under concurrent writers. Reliable enforcement needs complete ownership accounting plus durable byte reservations/reconciliation across upload, ingest, render and other writers. A count-then-upload check would be unsafe and was not added. Keep enrollment restricted and storage monitored until that coordinated work is approved and verified.

The quota portion stops at the authorized architecture boundary: a correct change must coordinate all upload/import, ingest, analysis artifact, render, audio-library, avatar and thumbnail writers, not just admission in one route. Minimum follow-up: associate each canonical managed file with one immutable owner and a stable artifact identity/size; add idempotent owner byte reservations to durable operation/job identities before the first write; commit actual bytes and release only after confirmed cleanup; reconcile ambiguous writes using the existing journals/executor fences, never elapsed time alone. Shared canonical files count once. Independent export copies remain outside managed quota and must not be represented as reclaimable managed capacity. Existing successful outputs must be accounted before enforcing a hosted quota on them.

A deployment-wide reservation must also reserve conservative peak temporary/output bytes against free disk and an operational reserve before work starts, with enforced output bounds and reconciliation. The existing upload free-space threshold returns 507 below MIN_MEDIA_FREE_MB, but competing users and generated-media writers can cross it concurrently; it is NOT global capacity protection. Per-owner admission and the global reservation must fail closed together (conservative retained reservations on uncertain writes), without assuming transactions are available on local standalone MongoDB. This is substantial cross-writer coordination, so no approximate hard quota or misleading concurrent-quota PASS was introduced. Concurrent hard-quota admission/release acceptance remains NOT RUN.

#### Reduced global-only pilot scope — blocked at writer enforcement (2026-12-20)

The owner subsequently deferred per-owner quotas, ManagedFile accounting and historical owner attribution. Those are not prerequisites for a global-only budget: physical filesystem availability can include retained files without attributing them to users. A global budget and operation-token reservations remain the intended reduced direction; they have NOT been implemented or enabled.

The unresolved prerequisite is an enforceable bound on each admitted writer's output plus peak scratch. Existing ingest/render FFmpeg runners write directly to files. Avatar/brand normalization uses the OS temporary directory, and independent copies can target a separate filesystem; current configuration validates paths but does not establish dedicated bounded filesystem identity/coverage. A media-root counter alone would miss those writers. Neither polling nor an assumed FFmpeg overshoot allowance proves a byte ceiling.

Actual disposable CPU test: `ffmpeg -v error -y -f lavfi -i testsrc2=size=320x180:rate=30 -t 2 -an -c:v libx264 -preset ultrafast -fs 1024 <temporary-output.mp4>` exited 0; output size was 179590 bytes and ffprobe reported valid H.264 with stream/format duration 2.000000 seconds. Ordinary duration/codec verification would not detect this storage-limit violation. Output was removed. [Official FFmpeg -fs documentation](https://ffmpeg.org/ffmpeg.html#Main-options), checked 2026-12-20, explicitly permits output larger than the requested limit. This is not a universal overshoot bound.

Minimum unblock: establish and verify a kernel/filesystem-enforced write boundary for relevant executors/workspaces, route scratch into accounted bounded storage, and cover or disable independent export destinations outside that boundary. Then integrate a global-only reservation service with exact executor tokens, conservative free-space admission, and release only after confirmed termination/settlement. No per-user ledger is needed. A dedicated media volume protects the OS/database/Redis volume, but alone does not keep an operation within its reservation or preserve the media-volume free-space reserve. Hosted acceptance must test both boundaries, ENOSPC and invalid-output rejection.

No reservation implementation, dependency, queue, runtime wrapper or migration was landed in this attempt. Concurrent reservation, stale-writer recovery, ENOSPC and hosted capacity acceptance are NOT RUN. Restricted enrollment and existing admission controls reduce risk but do not establish global capacity protection. The restricted hosted pilot is not yet storage-safe.

### Deletion controls and durable cleanup

Video Library already provides a confirmation dialog and owner-scoped DELETE. The backend claims a source lease, checks active analysis and all Edit/Short references, journals quarantine/purge, cleans analysis/transcript/permission records, and retains recoverable state on uncertain failure. Shared media and source files still used by another project are not removed. Meaningful 409 errors identify references, processing or recovery requirements.

Shorts Manager now has a confirmed Delete Short action backed by owner-scoped DELETE /api/shorts/:id. It rejects admitted/running renders, saves, unresolved exports, active generation and queued/uncertain publishing. An atomic Short transition persists a deletion manifest and cleanup token; only that token may remove canonical attempt outputs/ASS/watermark scratch files and unshared Edit records. Source videos, shared source thumbnails/assets, independent exports and historical Posts/remote YouTube videos are preserved. A minimal deleted Short tombstone retains idempotency and prevents resurrection of the same Moment delivery. The gallery excludes deleting/deleted rows; repeated deletion returns success. Files outside the canonical owner/Short directory are never inferred to be disposable.

Publication creation/retry/visibility admission pins the ready Short atomically before it can create or requeue a Post. Deletion cannot cross those pins; publishing cannot acquire one after deletion starts. Render enqueue and polling share the existing source admission gate and recheck current delivery/state, preventing stale queue insertion after deletion. Active/locked BullMQ jobs refuse removal and retain cleanup evidence. Uncertain MongoDB acknowledgements retain exact tokens; they are not stolen after timeout. Short deletion failures can be retried after confirmed ordinary cleanup failure; process loss requires offline review. Stop all relevant API/worker executors, inspect the exact owner/Short/token and source leases, recover any stale lease using the existing guarded procedure, then call recoverShortDeletion with that observed cleanup token and confirmExecutorsStopped=true. The analogous recoverShortPublishing helper rejects active/uncertain Post claims and removes only the exact observed admission token. Neither helper is a public HTTP recovery endpoint.

Source deletion now clears generation-matched ingest BullMQ deliveries, IngestOutbox rows and derived progress under its deletion journal before file purge. Queue data ownership/generation are verified before removal; a locked job, Redis/database error or unconfirmed removal retains the journal/quarantined files for recovery. Dispatch and exhaustion reporting use source admission and reject deletion journals/leases; stale processors skip missing outboxes/videos and cannot regenerate deleted media. Account deletion reuses scoped ingest cleanup, including durable manifest video identities on resumed cleanup. No queue is globally purged.

Settings already provides confirmed, password/Google-reverified account deletion with durable evidence, operation admission and recovery. It cleans account-owned media/records while preserving independent exports and published YouTube videos. Uncertain external publishing blocks deletion/requires review; it must never trigger a second remote upload or automatic remote-video deletion.

### Hosted AI and authentication

Gemini is the unset production enhanced-provider default; Standard remains available. Explicit choices/provenance remain unchanged. Ollama stays visible but disabled when capability reporting says the installation/service is unreachable. The UI explains that a visitor's own Ollama installation is not connected to this server. No browser-localhost connection, public tunnel, arbitrary provider URL or silent provider switch was introduced. NVIDIA remains optional/deferred.

Use two separately configured web OAuth clients. Google Sign-In uses GOOGLE_LOGIN_CLIENT_ID and the matching public VITE_GOOGLE_LOGIN_CLIENT_ID; Social Hub uses GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET. Never put the social secret or provider secrets into Vercel frontend variables.

1. Select the actual Google Cloud project. Enable YouTube Data API v3 for Social Hub; enable YouTube Analytics API only when using optional Analytics consent. Google profile login does not require YouTube access.
2. Configure Google Auth Platform branding, authorized domain, support contact, homepage https://app.example.com, and the actual /privacy and /terms pages. Review those pages for the real deployment/operator before submission.
3. For the Sign-In web client, register the exact JavaScript origin https://app.example.com, with no path. Configure the backend/frontend login IDs identically.
4. For the separate YouTube web client, register https://api.example.com/api/social/callback/youtube exactly, and set GOOGLE_REDIRECT_URI to that value. Production now rejects non-HTTPS, credential-bearing, query/fragment or wrong-path callbacks before OAuth starts. Register only selected domains, not arbitrary preview origins.
5. For an external app still in Testing, add approved test Google accounts. Review sensitive-scope consent/brand verification before public enrollment. Do not equate OAuth app verification, YouTube compliance audits, channel eligibility and project quota.
6. Google documents seven-day Testing refresh tokens for non-basic-profile scopes. Current YouTube documentation reversed the old unverified-project private-only upload restriction on November 2, 2026; compliance audits still apply for quota extensions and periodic review. ClipForge nevertheless always inserts privately and requires separate explicit public/scheduled confirmation. No live public publishing was tested or enabled here. Project-specific quota remains unconfirmed.
7. Refresh cookies remain HttpOnly, Secure in production and SameSite=Strict on the API. Use same-site HTTPS app/api custom domains and credentialed fetch/CORS. The OAuth callback's separate browser-bound state cookie remains SameSite=Lax for Google's top-level redirect; state is single-use, owner-bound and S256 PKCE-protected. Never weaken refresh cookies to compensate for an unrelated vercel.app/API-domain topology.
8. After deployment, test Google login, refresh, expiry, logout/logout-all, denied consent, reconnect and an expired YouTube grant using a throwaway account. Local mocks do not establish hosted acceptance. Preserve encrypted grants and the backed-up TOKEN_ENC_KEY; do not revoke owner credentials for testing.

Official references rechecked 2026-12-19: [GSI setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid), [web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), [sensitive-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification), [token expiry](https://developers.google.com/identity/protocols/oauth2#expiration), [YouTube revision history](https://developers.google.com/youtube/data/revision_history), [quota/compliance](https://developers.google.com/youtube/data/guides/quota_and_compliance_audits). Existing [YouTube handover](YOUTUBE_AUDIT.md) remains applicable.

### Operations, backup and actual acceptance

- API /health checks dependencies, not successful inference or worker availability. Keep the engine private; supervise API, engine and worker separately and monitor BullMQ waiting/active/failed jobs and actual progress. A healthy API without a worker is insufficient readiness.
- Keep Redis private and persistent (DB 0 for existing GPU coordination), with a non-evicting policy. Provision/test AOF/RDB persistence and backups before hosting. The existing local Compose volume is not a demonstrated hosted backup strategy. Do not expose MongoDB, Redis, Ollama or the engine publicly.
- Use CPU Whisper and libx264 on the processing host; provision model cache, FFmpeg/libass and licensed fonts. CPU-only hosted latency, 60-minute media performance and target-host memory/storage capacity are unmeasured. Do not advertise the duration limit as a performance benchmark.
- Match ingress upload body limits to the file cap plus multipart overhead; permit direct long uploads, authenticated seeking and download ranges. Disable buffering for SSE and validate heartbeat/read timeouts over real HTTPS. Set appropriate request/time/resource limits and monitor free disk, not just reported owner usage.
- Configure SMTP credentials/sender and provider-required DNS before OTP/recovery acceptance. No automated real email was sent in T23. Redact authorization headers, cookies, OAuth codes/state, SSE tickets and provider keys from ingress/application logs; avoid debug body logging.
- Stop new admission and drain/stop identified executors before a consistent backup. Back up Atlas metadata, Redis persistence and the durable media tree as one coordinated recovery point; independently preserve the encryption key, configuration and retained exports. Protect/encrypt backups and keep an off-host copy.
- Restore into a new isolated cluster/host first. Restore the same DB/Redis/media recovery point and required keys, match MEDIA_ROOT for all processes, verify ownership/journals and check an authenticated disposable download before opening admission. Never overwrite live data to test restore. If Redis/GPU epochs require recovery, keep executors stopped and use the exact-token guarded procedure in GPU_LOCK_RECOVERY.md; never flush Redis or delete keys manually.
- Configure Gemini account quota/billing limits with the owner; the application budget is not a global spend guarantee. No billing changes or external inference were performed here.
- Required hosted acceptance: exact-domain auth/OAuth cookies and CORS, SMTP, restricted enrollment, two-owner media isolation/deletion, upload limits, queue interruption/recovery, disk-full handling, captions/branding export, SSE, authenticated download, and a restore drill. Any actual YouTube upload/public release still needs separate authorization.

### T23 verification and remaining release gates

Initial T23 local checks passed admission/OAuth/storage 18/18, resource/font regressions 5/5, synthetic video deletion 6/6 and frontend 13/13. The earlier account SSE-ticket 503 was an infrastructure failure; Docker is now reachable and that suite passes 3/3 using a separate disposable Redis without touching persistent volumes. Closure adds actual BullMQ ingest processing of synthetic media, stale-delivery skipping, locked-job refusal, durable Short/file cleanup, concurrent admission/recovery tests, authenticated API isolation and real owner-scoped publish SSE. Exact consolidated results and evidence are recorded in PROGRESS.md. Frontend focused checks pass 16/16; lint/build/npm audit/static Compose/diff checks pass. The build retains its nonblocking chunk-size warning. No live provider request, owner record modification or hosted browser acceptance was performed.

Remain IN REVIEW: hard quota and deployment-wide peak-disk reservation require the cross-writer work above; provision persistent hosting/shared media, Atlas/private durable Redis, HTTPS, SMTP, backup/restore and provider/Google configuration, then perform actual hosted browser acceptance. Existing local T21/T22 acceptance is preserved, not reclassified as deployment approval. A refreshed explicit external commit manifest includes the advanced editor and all intended implementation/docs, excluding personal IDE configuration and evidence; inspect its SHA-256 and staged diff before manual commits. No staging or deployment was performed.

Infrastructure references rechecked 2026-12-19: [Atlas access lists](https://www.mongodb.com/docs/atlas/security/ip-access-list/), [Atlas backup scope](https://www.mongodb.com/docs/atlas/backup/cloud-backup/overview/) and [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/). Backup availability depends on the selected database tier and provider; no backup service or billing was enabled here.

## Final development handover — baseline 226694f

Implementation a725ccf and documentation 226694f are committed baseline, not files to restage. T23 remains IN REVIEW. Accepted features include authentication/OTP/profile controls, ingest, Standard/explicit enhanced analysis, Moments/batch Shorts, CPU rendering/captions/branding, private-first Social Hub, Planner, Analytics and the preserved advanced editor. ARCHITECTURE.md describes the API/MongoDB/BullMQ/private-engine split; PROGRESS.md retains milestone evidence. API, worker and engine share the same durable media namespace. No hosting or publishing was performed in this final session.

### Completed preparation and configuration contract

Production avatar normalization and shared brand/logo/thumbnail workspaces now use MEDIA_SCRATCH_ROOT. Ingest partials and render/ASS/filter scratch already use managed paths. Scratch containment, ancestor symlinks/junctions and filesystem-device identity are rechecked per operation. Local development retains OS-temp behavior. These checks do NOT establish a dedicated filesystem or hard capacity bound.

Production rejects CLIPFORGE_EXPORT_ROOT and disables independent server-copy operations; authenticated MP4 downloads and existing exports remain intact. Local copy failure now removes partial output even when the initial copy fails. ENOSPC/EDQUOT return actionable HTTP 507 responses without paths. Avatar scratch failures are no longer mislabelled invalid images. Ingest waits for subprocess close before reporting failure; upload/audio rollback and render verification still prevent accepting incomplete media.

API and worker entrypoints validate production settings before serving/launching work. API MongoDB/Redis initialization fails closed after a ten-second startup bound if required connectivity is unavailable. Continuing health checks remain necessary; a listener alone is not readiness.

Mandatory: NODE_ENV=production; exact HTTPS FRONTEND_ORIGIN and API_PUBLIC_ORIGIN; MONGO_URI; REDIS_URL using DB 0; private AI_ENGINE_URL base URL; independent strong JWT_ACCESS_SECRET/JWT_REFRESH_SECRET; existing absolute MEDIA_ROOT outside the checkout; and existing MEDIA_SCRATCH_ROOT inside it, separate from uploads/renders/avatars/quarantine. No arbitrary provider URLs are accepted from clients. Use the hosting secret manager/supervisor environment, not a shipped developer .env. Explicit zero/negative/invalid production resource limits, open enrollment, invalid invite emails and enabled URL downloading are rejected. TRUST_PROXY is empty or exact IP/CIDRs, not a boolean/all-networks setting.

Optional features do not require absent credentials: without Google login ID, Google Sign-In is unavailable; without YouTube client ID/secret, publishing workers stay unavailable; without SMTP, email registration/OTP/recovery are unavailable. Password login can require OTP after 24 hours, so SMTP is operationally necessary when offering password workflows. Partial enabled SMTP/YouTube configuration fails clearly. Enabled YouTube requires the full client/secret, canonical base64 32-byte TOKEN_ENC_KEY and exact API_PUBLIC_ORIGIN + /api/social/callback/youtube HTTPS callback. Provided frontend/backend Google login IDs must agree. The existing Google setup sections cover actual consent/verification, same-site cookies, exact origins and project quota checks.

Gemini credentials/model belong to the private engine; missing backend copies are not a startup error. Check engine capabilities and separately authorized inference. Startup does not contact Google, Gemini or SMTP. Preserve explicit provider selection/provenance, hosted Gemini default and unavailable Ollama messaging. Standard analysis still requires a healthy private engine.

### Reproduce a clean installation

Observed local versions: Node v24.22.1, Python 3.13.1. Use compatible reviewed OS runtimes, the checked-in lockfile and requirements; no application dependency changed this session. Install FFmpeg/ffprobe with libx264/AAC/libass/drawtext and trusted licensed fonts. Previously accepted Linux rendering is not a complete hosted service acceptance.

Linux commands from the repository root, for a fresh installation after normal package/network authorization (not executed here):

```bash
npm ci
python3 -m venv ai-engine/.venv
ai-engine/.venv/bin/python -m pip install --upgrade pip==26.2
ai-engine/.venv/bin/python -m pip install -r ai-engine/requirements.txt
ai-engine/.venv/bin/python -m pip check
npm run build --workspace frontend
docker compose -f docker-compose.yml config --quiet
docker compose up -d redis
docker compose exec -T redis redis-cli ping
```

Use requirements-dev.txt instead for tests/lint tooling. Windows commands/executable paths are in README.md. Build the frontend with the actual public HTTPS VITE_API_BASE_URL and optional matching login client ID. Never host a bundle built with localhost values. The root Compose file supplies Redis only, not complete production orchestration. Review Redis durability/non-eviction/private transport and restart recovery before admission.

Provision the dedicated mounted media volume first, then create directories as its service identity (example new-host paths, not migration):

```bash
export NODE_ENV=production
export MEDIA_ROOT=/srv/clipforge-media
export MEDIA_SCRATCH_ROOT=/srv/clipforge-media/scratch
install -d -m 0700 "$MEDIA_ROOT/uploads" "$MEDIA_ROOT/renders" "$MEDIA_ROOT/quarantine" "$MEDIA_ROOT/avatars" "$MEDIA_SCRATCH_ROOT"
```

Run separate supervised processes with the same private configuration/media namespace:

```bash
npm run start --workspace backend
npm run worker --workspace backend
# Third process, from ai-engine:
.venv/bin/python -m app
```

For CPU hosting set WHISPER_DEVICE=cpu, pre-cache the configured Whisper model under the deployment identity and keep model caches separately bounded outside media/scratch. Retain sequential CPU libx264 rendering and one worker; NVIDIA remains deferred. Configure supervisor identities/shutdown timeouts for the actual host, not guessed process names or PIDs.

```bash
curl --fail --show-error https://api.example.com/health
curl --fail --show-error http://127.0.0.1:8000/health
docker compose exec -T redis redis-cli ping
```

Replace example origins with chosen domains. Check actual worker delivery/heartbeat, private engine capability, authenticated download and HTTPS SSE without buffering; health/inventory alone is not successful inference or mail delivery.

### Consistent backup, restore and recovery

Keep OS, MongoDB, Redis persistence, logs, backups and model caches off the bounded media capacity. Alert on free space, queue backlog and storage errors. MIN_MEDIA_FREE_MB is a threshold, not a global reservation.

Before backup, prevent admission and drain/stop exact API/worker/engine executors via the configured supervisor. Confirm no FFmpeg/media writer remains; preserve this quiescence through the DB/media/Redis snapshot. Securely back up matching encryption/authentication keys separately. BACKUP_ROOT must be separate storage. Example Linux commands, not executed against owner data:

```bash
mongodump --config /run/secrets/clipforge-mongodump.yml --archive="$BACKUP_ROOT/mongo.archive.gz" --gzip
tar -czf "$BACKUP_ROOT/media.tgz" -C "$MEDIA_ROOT" .
docker compose stop redis
redis_container=$(docker compose ps -a -q redis)
docker cp "${redis_container}:/data" "$BACKUP_ROOT/redis-data"
docker compose start redis
```

Use trusted private Database Tools YAML for URI/credentials rather than passwords in process arguments; secure backup permissions and verify command results/archive checksums. Provision compatible Database Tools/tar on the backup host. Official command options checked 2026-12-20: [mongodump](https://www.mongodb.com/docs/database-tools/mongodump/) and [mongorestore](https://www.mongodb.com/docs/database-tools/mongorestore/). Atlas-managed backups are an alternative where the chosen tier supports the required recovery point; none was provisioned here.

Restore only into a verified empty isolated host/cluster/Compose project, with executors stopped. Never test restore over live data:

```bash
mongorestore --config /run/secrets/clipforge-restore.yml --archive="$BACKUP_ROOT/mongo.archive.gz" --gzip --stopOnError
tar -xzf "$BACKUP_ROOT/media.tgz" -C "$MEDIA_ROOT"
docker compose create redis
redis_container=$(docker compose ps -a -q redis)
docker cp "$BACKUP_ROOT/redis-data/." "${redis_container}:/data"
docker compose start redis
```

Use trusted archives/config only; verify the target cluster and Compose project before every command. Restore the original absolute media namespace and matching keys; stored-path migration is not implemented. Before restarting executors, inspect from ai-engine:

```bash
.venv/bin/python -m app.gpu_recovery
```

If needed, follow GPU_LOCK_RECOVERY.md in full. Only after verified executor/model absence, use freshly observed stored ownership:

```bash
.venv/bin/python -m app.gpu_recovery --recover --confirm-executors-stopped --expected-epoch OBSERVED_STORED_EPOCH --expected-token OBSERVED_TOKEN
```

Held records/unavailable Ollama require corresponding explicitly reviewed CLI options when appropriate; this example is not permission to bypass refusal. Never flush/DEL Redis or infer death from age. Restore exactly one intended API/worker/engine after guarded idle/epoch persistence verification. Reconcile upload/source/export/deletion claims separately. A 507 can intentionally retain an HTTP operation fence because 5xx completion does not prove safe cleanup. Do not sweep unknown scratch by age while executors might write.

### Exact continuation boundary and acceptance

1. No per-user hard quota, ManagedFile ledger or owner-attribution migration is required for the deferred global-only approach. First verify kernel/filesystem writer bounds and dedicated capacity, then add a deployment-wide budget and durable operation-token reservations using physical retained usage, peak scratch/output and operational reserve. Acquire before writing; settle after confirmed termination/cleanup; retain ambiguous reservations; never recover by age.
2. Writer integration points: videos.storage.js uploads/handoff; ingestMedia.js derivatives; shorts.media.js render/ASS/filter scratch; assets.routes.js audio/SFX/decoded PCM; avatar.js; brand.media.js normalization/thumbnail scratch. exportCopy.js stays disabled when hosted unless separately enabled within a verified boundary. Reuse account/source admission, ingest generations, render tokens and deletion journals.
3. The earlier -fs 1024 experiment remains overshoot evidence, not a byte guarantee. Scratch containment and disabling hosted copies fix path coverage, not hard capacity. Global reservations, concurrent hard-capacity refusal, kernel limits, actual filesystem-full acceptance and free-space-reserve guarantees remain unimplemented/unverified. Do not advertise storage-safe hosted readiness.
4. Remaining hosted setup: durable shared media, Atlas/private durable Redis, HTTPS/same-site domains, SMTP, Google clients/consent, provider quota, monitoring and backups. Acceptance must cover two-owner authorization/deletion, login/refresh/OTP, invitations, disposable upload→ingest→analysis→Short/export→download, SSE, cancellation/interruption/recovery, capacity refusal and isolated restore. Actual hosted browser/provider/publishing acceptance needs its separate authorization. URL downloading remains false; Twitch, NVIDIA, unrestricted enrollment and other deferred work are not claimed complete.
5. The advanced editor remains at /editor with frontend/src/pages/editor, frontend/src/components/editor, frontend/src/store, shared/edl, backend/src/modules/edits, rendering/asset/auth dependencies and tests. It was removed from primary navigation, not source. Preserve these dependencies for future reuse; do not copy only the page. Preview is approximate and backend render-capability validation remains authoritative. No editor/dependency files changed this session.

Final session manifests cover only changes against 226694f, excluding personal IDE settings, credentials, generated outputs and the already committed implementation. Local verification is not public deployment approval.
