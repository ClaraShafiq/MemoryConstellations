# Memory Constellations

[中文](README.md) | [English](README.en.md)

A local-first, verifiable **long-term companion memory engine & interactive constellation starmap** (Node.js + SQLite WAL + ChromaDB + Starlight Vault Collection UI).

Built around **verbatim quote grounding, zero ungrounded fabrication, and deterministic-first maintenance**:

```text
Raw Messages
  └─▶ Scribe: exact quote anchoring, active-horizon deduplication, structured projections
        └─▶ Fragment-first Evidence Ledger & Constellation Engine: seed graduation, stem dedup, 1-hop event grouping
              └─▶ Profile Distillation (3-month Facts Merge + Zero-LLM deterministic Status + optional subjective Judgment)
                    └─▶ Hybrid Recall (SQLite FTS5 + Vector fusion + Possessions + Collections + 520-token Continuity Packet)
```

---

## Highlights (v128 · Modern Pipeline)

- **Modern Pipeline Enabled by Default (`pipeline.mode = "modern"`)**: Runs the controlled fragment-first evidence pipeline while remaining configurable.
- **Blank When Unconfigured, 4-Tier Pluggable Reviewer Chain**: Ships with zero hardcoded vendors or API keys. Once your LLM endpoint is configured, the maintenance runner resolves reviewers in strict priority order:
  1. Caller-supplied `options.maintenanceBackend`;
  2. External module `MEMORY_MAINTENANCE_BACKEND` (custom router, AGY, or external agent host);
  3. Codex CLI (`ALLOW_MEMORY_CODEX_CLI=1`);
  4. **Built-in lightweight HTTP reviewer fallback** ([services/memoryDefaultLlmBackend.js](services/memoryDefaultLlmBackend.js)), automatically active when a default `api_configs` row exists via `setup:llm` (opt out via `MEMORY_MAINTENANCE_ALLOW_DEFAULT_LLM=0`).
- **Scribe Quality Guardrails**:
  - Brainstorm convergence (drops superseded drafts, keeps finalized decisions), filters transient news/appearance chatter and ephemeral mode/device commands.
  - Truncated sentence & unclosed delimiter guards, fabricated book/work title stripping (`brokenSyntax` check), and third-party assistant speculation leak rejection.
  - Zero-LLM `memoryActiveHorizon` injection for pre-write deduplication and open follow-ups.
- **Episode & Story Thread Composition**:
  - 1-hop entity/time bounded neighborhood expansion with 10-minute settling window (fast-tracks on `>= 3` fragments or `>= 2` with lifecycle transitions).
  - Canonical `append_to` / `merge_episode_ids` event lifecycle, relaxed `in_progress + completed` temporal checks, and `memory_story_threads` grouping excluding core identities.
  - Global `attempts >= 5` circuit breaker -> `needs_review` with live-lane isolation.
- **Constellations & Objective Profiles**:
  - Automatic Seed graduation (`approved >= 3 && distinct_days >= 2` or event threshold) and periodic cross-day cluster discovery.
  - Single-track incremental **Facts Merge** ("three-month test" metabolism, long-baseline shrink guard, 7-day / delta debounce) + **Zero-LLM deterministic Status recompute** + Judgment auto-queuing.
- **Live State, Fragment-First Corrections, Possessions & Collections**:
  - `update_current_state` tool with `match_text` resolution, `delete`, `schedule`, modern queue-aware `update_overview`, and 48h fallback expiry.
  - Exclusive active possession tracking (`memory_possessions`) with retirement/replacement lineage and 5-retry circuit breaker.
  - Structured Collections & Working Items (`memory_collections`, `memberships`, `state_events`, `memory_working_items`) with 5 states (`considering`, `ordered`, `in_transit`, `owned`, `removed`), chat tools (`update_collection_member`, `browse_collection`), and `/api/recall` collapsed 520-token continuity injection.
- **Refined Observatory & Starlight Vault UI (`memory.html`)**:
  - Minimalist docked glass pill bar at bottom-left (`Current State` · `Intuition Memory` · `Active Possessions` · `Observatory Log`), opening one spacious glass drawer at a time with full mobile responsiveness.
  - 3-way constellation detail tabs (`Facts` · `Status` · `Reflections`), subtle golden planetary star rings rendered around collection-backed constellations on the canvas, and the **✦ Starlight Vault** modal featuring both searchable grid view (with transition timelines & linked fragments) and concentric **Orbital Star-Ring View**.

---

## Quick Start (3 Steps)

```bash
git clone https://github.com/ClaraShafiq/MemoryConstellations.git
cd MemoryConstellations
bash scripts/setup.sh
npm start
```

`bash scripts/setup.sh` handles cold-start setup automatically:
1. Copies `.env`, `memory_config.json`, and `core-prompt.txt` templates and auto-generates 64-char hex `SANCTUARY_ENCRYPTION_KEY` and `SESSION_SECRET`;
2. Prompts interactively for `LOGIN_PASSWORD` and your LLM endpoint (`openai_compatible` or `gemini`, or reads them cleanly from pre-filled `.env` vars);
3. Migrates SQLite to schema v128, enables modern semantic maintenance when a default model is saved, and runs `npm run doctor`.

Open `http://127.0.0.1:3000/memory.html` after startup. Run `npm run doctor` anytime to inspect readiness; see [OSS_SETUP.md](OSS_SETUP.md) and [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for advanced tuning.

---

## Documentation Index

- [Setup Guide (OSS_SETUP.md)](OSS_SETUP.md)
- [Memory Architecture & Pipeline (docs/MEMORY_ARCHITECTURE.md)](docs/MEMORY_ARCHITECTURE.md)
- [Configuration & Pluggable Adapters (docs/CONFIGURATION.md)](docs/CONFIGURATION.md)
- [Database Migrations v104–v128 (docs/MIGRATIONS.md)](docs/MIGRATIONS.md)
- [Testing Guide (docs/TESTING.md)](docs/TESTING.md)
- [Cost & Budget Controls (docs/COST.md)](docs/COST.md)
- [Troubleshooting (docs/TROUBLESHOOTING.md)](docs/TROUBLESHOOTING.md)
- [Porting Status (docs/PORTING_STATUS.md)](docs/PORTING_STATUS.md)
- [Known Engineering Pitfalls (docs/MEMORY_PITFALLS.md)](docs/MEMORY_PITFALLS.md)
- [Contributors & Attribution (CONTRIBUTORS.md)](CONTRIBUTORS.md)

---

## Verification

```bash
PATH="/usr/bin:$PATH" SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) node tests/memory_v128_sync.js
npm run test:contracts
npm run check:docs
npm run check:privacy
```
