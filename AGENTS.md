# AGENTS.md - ClipForge AI (read this first, every session)

Project: ClipForge AI, a GTA 6-focused AI platform that turns long gaming videos into Shorts.
Locked specification: docs/CLIPFORGE_MASTER_SPEC.md (the ONLY spec; there is no copy in the root).
Progress log: docs/PROGRESS.md. Background research: docs/research/ (see rules below).

## How to work
1. Read only the spec sections named in the task card. Do not read the whole spec each time.
2. Do not read docs/research/ unless the task card says so.
3. Plan in at most 10 lines, then implement COMPLETE files. No TODOs or placeholders unless the card says "stub".
4. Never invent libraries, APIs, endpoints, CLI flags, model names or platform policies. Verify in official
   docs or the package registry; record the URL in docs/PROGRESS.md under Decisions.
5. Run the code and tests. Report the exact commands and results. If something cannot run here, say so.
6. Prefer small diffs. Do not rewrite or reformat files you do not need to change. Do not paste unchanged files.
7. Stop at the task boundary. Update docs/PROGRESS.md (max 10 lines). Wait for the next card.
8. Be concise: plan -> implementation -> commands + results -> 5-line summary.
9. Folders listed in the spec (section 5) are created by the task that needs them. Do not assume they exist
   before their task. Create them as you go.
10. Model names: use the model names shown in this Codex session. "Sol", "Astra" and "Luna" in the task cards
    are shorthand for the GPT-6 family tiers; if a name is missing, ask once and continue with the closest one.

## Research and facts (IMPORTANT)
- docs/research/ contains background notes written from web searches. They may be outdated, incomplete or
  wrong, and some sources disagreed (for example YouTube API quota, competitor pricing).
- Do not treat research notes as facts. Before using any platform, price, quota, policy or API detail,
  verify it in the official documentation and record the URL and date in docs/PROGRESS.md.
- Do not copy any competitor's code, UI text, logos or assets. Use research only for general ideas.

## Accuracy and labels (IMPORTANT)
- Event durations, scoring weights, layout presets and thresholds in the spec are STARTING VALUES, not
  measurements. Keep them in config files so they can be tuned.
- Do not claim accuracy, precision or recall for any detector until it is measured on the owner's validation
  set (spec section 17). Until then say "untested".
- AI output is always labelled AI SUGGESTED until the user confirms it.
- Analytics are labelled ACTUAL (from the platform API) or ESTIMATED (from our own model). Never mix them unlabelled.

## Hard rules
- Windows dev machine, RTX 3050 6GB, 16GB RAM: run ONE heavy GPU job at a time; use small models; use proxy
  files for analysis.
- Never build shell command strings. Use spawn/execFile with argument arrays. Validate every input.
- Scope every database query by userId. Never return another user's data.
- Permission gate: no URL import without attestation; no publishing when source permission is "none".
- Use only licensed, self-recorded or public-domain sample footage for development and tests.
- Do not add features that are not in the spec. If the spec conflicts with a request, ask the owner.
- Frontend is intentionally plain (Claude will redesign it later). Keep logic in services/hooks/store,
  keep components presentational, and keep colours only in styles/tokens.css.
- Never commit secrets. Only .env.example (names, no values) is committed.

## Definition of done
Code complete, lint passes, relevant tests pass (output shown), smoke check passed, docs/PROGRESS.md updated,
no secrets committed, and the spec's acceptance criteria for the touched page or module are met.
