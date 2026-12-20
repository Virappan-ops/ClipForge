# Implemented architecture

The Vite/React frontend calls the authenticated Express API. Express owns MongoDB authorization and accepted revisions. Persistent BullMQ workers perform ingest, analysis orchestration, rendering, publishing and metrics work. The private Python engine performs CPU transcription/scene/signal work and selected AI inference. API, worker and engine need the same durable media namespace. MongoDB and Redis are not browser APIs.

## Core workflow

1. A permission-attested upload gets durable account ownership tracking before filesystem writes. Server filenames, content probing, trusted containment, journals and an ingest outbox protect acceptance and rollback.
2. Ingest creates source metadata, thumbnail/strips, 720p proxy and mono 16 kHz audio. Source hashes and outbox step completion establish readiness; `Video.status` alone does not prove artifacts exist.
3. Standard analysis uses deterministic signals. Enhanced analysis explicitly selects Ollama or Gemini, uses bounded candidate frames and text, validates responses, and persists suggested Moments and transcript provenance. Gemini does not require the local GPU lock. Explicit cloud failures are not evidence that Ollama executed.
4. The API records confirmed Moment bounds, creates versioned Edit/EDL and Shorts, and fences batch ownership/idempotency. A proxy-tail adjustment is allowed only under the existing tightly validated source-duration rule. The original upload is authoritative for rendering.
5. One render worker builds spawn argument arrays for CPU FFmpeg, verifies the actual output, and publishes only token-current results. Captions use pinned transcript digests and attempt-local ASS. Branding/watermark snapshots cannot change when the mutable kit changes after acceptance.
6. Authenticated preview/download routes authorize the owner. Proxy Blob fetches retain the 128 MiB cap where used; scoped media tickets support the existing streaming paths. Export never means social publication.
7. Draft editing uses revisioned save claims, undo/redo and conflict-preserving autosave. Export acceptance pins the saved revision and mutually excludes saving. Re-edit creates the supported editable draft/variant rather than modifying a ready delivery in place.
8. Scheduling creates owner-scoped Posts. `uploadAt` is private upload time; `scheduledAt` is requested public release time; Analytics publication anchors require verified actual public publication. Private-first upload, provider-offset reconciliation, immutable metadata and uncertain-outcome fencing prevent automatic duplicate insertion.

## Ownership and recovery

Account lifecycle admission prevents new mutation during deletion and tracks admitted work. Upload recovery, independent deletion evidence, manifests, exact-token locks and owner predicates retain recoverability across interruption. Source admission plus VideoLease bindings fence multi-source rendering against deletion. A lease cannot be released while its unresolved Short token binding remains. Cancellation is not proof that an external process/request stopped.

The shared GPU protocol is for actual local Ollama execution. It uses one Redis DB 0 lock, server epoch, token and heartbeat evidence. Stale epochs fail closed. Synchronous snapshot persistence is limited to guarded offline recovery and rejects Redis datasets above the 64 MiB recovery budget; socket failure is not proof the server stopped a SAVE. See the recovery runbook before retrying. No parallel-render performance claim is made.

Retries preserve delivery/attempt identity and fencing. Render contention defers durable BullMQ work without consuming a failed render attempt. Unknown external upload completion remains review-required. Export-start claims are not automatically reclaimed by elapsed time; offline recovery documentation/approval remains a separate operational follow-up.

## Provenance and data

Configured/requested models are not actual execution evidence. Actual Vision labels, completed frames and rerank completion determine successful/partial enhancement; baseline fallback remains labelled. AI suggestions require confirmation. Analytics stores ACTUAL provider snapshots with explicit Pacific windows, unavailable values and retention, never synthetic zeros or overlapping-snapshot sums. Category attribution joins owned Post → Short → Moment data.

Logo bytes live privately in BrandKit documents with existing limits; avatars and media use trusted server storage. Managed references remain MongoDB-authoritative. A deployment-wide root does not authorize cross-account access. Deletion must retain journals/claims whenever completion or ownership is uncertain.

## Deployment boundary

The accepted UI and advanced editor are frozen. This handover adds configuration compatibility, trusted cross-platform fonts and bounded admission, not object storage, distributed filesystems, billing or public engine authentication. NVIDIA is optional/deferred and does not block Gemini deployment. See [deployment](DEPLOYMENT.md) and [troubleshooting](TROUBLESHOOTING.md).
