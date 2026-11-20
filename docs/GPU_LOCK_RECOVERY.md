# Offline GPU lock recovery

ClipForge uses one Redis instance, database 0 and hash `clipforge:gpu:0` for one physical GPU. All launchers must use the same Redis endpoint. The Lua protocol checks the current Redis server run ID on every operation. A held record has a random owner token, job ID and Redis-time deadline. Renewal is every 15 seconds with a 60-second deadline. Expiry seals the record for manual review. It has no key TTL.

Local Ollama requests may proceed only from an initialized idle state. A non-streaming response with `done: true` confirms generation ended. Cancellation or an ambiguous response can leave a held record even if the GPU subsequently becomes idle. Failed heartbeats and expired owners cannot release it. The Node wrapper is reserved for a future supervised NVENC executor. CPU analysis and remote Gemini work do not acquire the lock.

## Initialize or recover manually

1. Disable automatic relaunch and stop **all** ClipForge API, AI-engine, worker and render processes that could issue or resume GPU work. Identify the deployment's actual Redis endpoint and GPU host. Keep launchers stopped throughout recovery. Do not flush Redis or restart the BullMQ service.
2. On the GPU host, inspect the recorded job against process history. Stop Ollama and verify that its server and runner processes have exited. Verify that CUDA worker threads/processes and managed FFmpeg encoders have exited. Inspect the process list and GPU activity; idle utilization or an HTTP disconnect alone cannot establish termination. If any owner or executor is uncertain, leave the record alone.
3. In an authenticated, interactive `redis-cli` session on that endpoint, run `SELECT 0`, `INFO server`, `TYPE clipforge:gpu:0`, `HGETALL clipforge:gpu:0` (when it is a hash) and `PTTL clipforge:gpu:0`. Record the current `run_id`, prior epoch, state, job and deadline privately. Missing state, a restarted server, an expired deadline, and ambiguous ownership all require steps 1–2. Investigate an unexpected key type or external writer before proceeding.
4. With every launcher still stopped, enter `WATCH clipforge:gpu:0` and repeat the inspection. After confirming the state is the one reviewed, enter these commands in the **same connection**, substituting the exact current Redis run ID. This procedure also initializes an unused installation.

   ```text
   MULTI
   DEL clipforge:gpu:0
   HSET clipforge:gpu:0 epoch <current-run-id> state idle
   EXEC
   ```

5. If the transaction aborts, the connection drops, or Redis restarts, start inspection again. Verify `INFO server` still matches the hash epoch, the hash contains only `epoch` and `state idle`, and `PTTL` returns `-1`. Only then restart the intended launchers. Review interrupted jobs separately before retrying.

The lock coordinates cooperating ClipForge clients. Manual Ollama calls, external GPU applications, administrator key edits and live Redis restores can bypass its guarantees. Perform Redis restores offline with all executors stopped. CUDA transcription remains disabled. CPU-only Ollama controls and device placement remain unverified.

## Isolated protocol verification

From `ai-engine`, set `GPU_TEST_REDIS_SERVER` to an absolute path to a Redis server executable and `PYTHONPATH=.` for the test process. Run `.venv/Scripts/python tests/redis_contract.py`. It creates its own password, temporary data directory and loopback port, supervises its own server restart, and exercises both language clients with no GPU executor. It accepts no endpoint argument.
