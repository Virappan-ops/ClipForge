# Guarded offline GPU recovery

This replaces the obsolete manual Redis edit procedure. Never manually delete GPU keys, flush Redis, use a historical epoch, or treat heartbeat expiry as permission to take over. The protocol coordinates one physical local GPU through Redis DB 0, token-bound ownership and the current Redis server run ID. Cloud Gemini does not acquire it; CPU rendering remains libx264.

## Inspect and establish quiescence

1. Prevent new execution and disable automatic relaunch. Identify actual API, worker, AI-engine, FFmpeg and Ollama process identities and their children; inspect BullMQ active work, video leases and the recorded GPU job. Do not terminate unrelated Node/Python applications.
2. Drain work, then gracefully stop all relevant ClipForge launchers. Confirm the executors/children are gone and Ollama `/api/ps` reports zero loaded models. Idle utilization alone is insufficient. Unknown execution means recovery remains blocked.
3. From `ai-engine`, run the inspection CLI against the configured endpoint (do not print credentials or put authenticated Redis URLs in shell history):

```powershell
.venv/Scripts/python.exe -m app.gpu_recovery
```

Privately retain the exact observed stored epoch, owner token if present, job, deadline and current Redis run ID. Investigate unexpected key types, container/volume identity, persistence or live state restoration before proceeding.

## Recover with exact evidence

With every executor still stopped, use the observed values, never copied example epochs:

```powershell
.venv/Scripts/python.exe -m app.gpu_recovery --recover --confirm-executors-stopped --expected-epoch <observed-stored-epoch> --expected-token <observed-dead-owner-token>
```

For an idle record without a token, omit `--expected-token`. For a genuinely new, inspected empty installation, omit both expected values only after establishing the same quiescence conditions. Do not use escape-hatch flags to work around uncertain ownership or an uninspectable Ollama instance.

The CLI verifies executor/model absence, watches both ownership and the live server epoch, fences concurrent changes, persists recovery synchronously and re-inspects idle state. It refuses snapshots above its 64 MiB memory budget. Larger Redis instances require a separately reviewed bounded offline persistence plan; do not weaken the guard.

If the CLI fails or times out, keep executors stopped. A client timeout does not prove Redis cancelled SAVE. Inspect the current state and persistence result before a guarded retry; a reported in-memory change alone is not durable acceptance. Never run a manual DEL/HSET fallback. No automatic repeated recovery is authorized by this runbook.

Only restore exactly one intended API, worker and engine after inspection reports idle and its epoch matches the current Redis run ID. Reconcile interrupted job/lease ownership separately; recovery does not authorize retries or modifications of owner Shorts. Keep persistent Redis volume identity and backups intact. A controlled restart durability test requires separate maintenance authorization and quiescence.
