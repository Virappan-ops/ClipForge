# Operations and troubleshooting

Use service identities, timestamps and owner-scoped records before changing anything. Keep secrets out of logs. Never flush Redis, reset MongoDB, remove volumes or delete owner media to repair startup.

## Startup and media

- Check API `/health`, private engine `/health`, MongoDB and the actual configured Redis endpoint. A refused Redis connection does not justify recreating its volume. Reuse `docker compose up -d redis`; inspect existing processes before starting another API/worker/engine/frontend.
- A missing proxy/audio message means ingest readiness is unmet. Inspect the owned IngestOutbox and source hashes; AI inference cannot substitute for absent artifacts. Preserve failed-upload journals and files when cleanup is uncertain.
- Render source bounds are checked against the probed original, not just stored metadata or proxy duration. Do not relax EDL validation or edit failed owner Shorts to make a retry succeed.
- A ready Short is editing-locked by lifecycle design. Use the supported Re-edit/draft flow; do not change its status directly in MongoDB.
- Browser preview is approximate. Check authenticated requests, the 128 MiB Blob cap, source mapping and cleanup. For font errors install Liberation Sans/DejaVu Sans or configure a trusted absolute `FONT_DIRECTORY`; user-controlled paths remain prohibited. Actual representative Linux output passed; font metrics can differ across machines.

## Providers

- Ollama: inspect installed configured model names and shared-lock readiness. One local heavy GPU job at a time; a loaded model or healthy HTTP endpoint alone does not prove an inference succeeded. Do not run manual GPU inference alongside workers.
- Gemini: preserve `gemini-3.5-flash-lite`, inspect sanitized status/provenance, and distinguish quota/upstream errors from invalid schema. Do not repeatedly retry 429/503 or silently switch providers. Explicit Gemini remains usable when Ollama is down; deterministic baseline results are not successful enhancement.
- NVIDIA: inventory HTTP 200 was observed. Super VL Vision returned 503 in 0.925s, Nano Omni Vision returned 503 in 0.624s; Lightning rerank passed existing RANK_ROWS in 4.565s. Three candidate models/three inference requests were used, with no retry. Runtime integration remains blocked, not configured as available. Exact model IDs and evidence are in the task report/Progress. Ask NVIDIA support to clarify Vision availability and the account entitlement before another authorized test. Do not publish the key or enable testing rights for public traffic.

## Authentication and publishing

- Cross-site refresh failures can result from Strict cookies. Use HTTPS same-site custom domains and an exact CORS origin, not wildcard CORS or relaxed authentication. Build frontend API values at build time and rebuild after changing them.
- Register Google Sign-In's exact frontend origin/client ID. Register YouTube's exact backend callback and retain the existing encrypted credentials. A historical owner reconnect incident remains unconfirmed; do not revoke real credentials to reproduce it.
- Manual owner test: connect a throwaway channel; confirm channel identity/permissions; upload a disposable owned Short explicitly as Private; verify its ID/visibility in Studio; replay the same accepted operation and confirm one Post/video. Only with separate explicit authorization test a future public release and verify Studio scheduling. Unknown upload outcomes require reconciliation before any retry.
- `uploadAt` and `scheduledAt` are different actions. Readiness blockers must be addressed before dispatch. No real external publishing was performed by this handover.

## Recovery and shutdown

Stop new admission and let active work drain. Use Ctrl+C/SIGTERM on positively identified services; wait for worker shutdown and confirm child encoders/inference finished. Do not kill all Node/Python processes. Stop API, worker and engine before Redis maintenance; retain persistent volumes. GPU recovery uses the [guarded CLI](GPU_LOCK_RECOVERY.md), never manual key deletion or a historical epoch.

Keep claims when the database is unavailable or process termination is uncertain. Do not treat timeout as ownership transfer. Read-only inspection and exact-token offline recovery are required for unresolved admission/export/deletion state; do not invent a deletion endpoint or force retries of owner records.

If guarded SAVE reports failure, recovery is not durably confirmed. Inspect Redis persistence and the current record with executors still stopped; do not assume a client timeout cancelled the server write. Investigate unexpected Redis epoch restoration, container/volume identity and persistence before recovering again.
