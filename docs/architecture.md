# Architecture

## Overview

`omp-smart-cache-compact` is a zero-dependency TypeScript extension for Oh My Pi (OMP) that estimates per-provider, time-of-day prompt-cache survival curves and runs local `snapcompact` before prompt dispatch whenever compaction reduces expected uncached input token cost.

## Module Topology

| Module | Responsibility | Runtime Dependencies |
|---|---|---|
| `src/types.ts` | Domain types (`CachePauseSample`, `SmartCompactConfig`, `CompactionDecision`, `SmartCompactEventRecord`, `PersistedStatsStore`) and structural OMP `ExtensionAPI` interfaces | None (pure types & constants) |
| `src/survival.ts` | Pure statistical engine: 6h UTC bucketing, antitonic PAVA isotonic regression, 3-tier Empirical Bayes credibility blending, breakeven probability $P^*(U)$, binary-search effective TTL, and `evaluateCompactionDecision` | `./types.js` only (fully portable outside OMP) |
| `src/store.ts` | Path resolution (`OMP_AGENT_DIR` / `PI_CODING_AGENT_DIR` / `OMP_SMART_CACHE_STATS_PATH`), warm-hit classifier (`isWarmCacheHit`), validated JSON store load/atomic save (`0600`), and symlink-safe historical session scanner (`lstatSync`) | `node:fs`, `node:os`, `node:path`, `./types.js` |
| `src/audit.ts` | Bounded JSONL audit log (`appendEventRecord` with atomic rotation at `1 MiB` or `2,000` lines retaining `1,000` valid lines, `0600`), event reader/summarizer, low-context cascade tracker, and neutral handoff directive builder | `node:fs`, `node:path`, `./store.js`, `./types.js` |
| `src/command.ts` | `/cache-ttl` interactive command parser and zero-token status/audit formatter | `./audit.js`, `./store.js`, `./survival.js`, `./types.js` |
| `src/index.ts` | OMP extension factory (`createSmartCacheCompactExtension`) binding session hydration, `message_end` observation recording, `input` pre-dispatch compaction, `session_compact` / `auto_compaction_end` cascade detection, and `before_agent_start` one-shot handoff injection | `node:path`, internal modules |
| `src/ambient.d.ts` | Minimal ambient declarations for `node:fs`, `node:os`, `node:path`, `bun:test`, timers, and `process` so `tsc --noEmit --strict` works with zero external packages | Compile-time only |

## Runtime Decision Flow

1. **Initialization & Bootstrap:**
   - Loads `<agentDir>/smart-cache-compact.stats.json` (corrupted JSON degrades cleanly to an empty store with a warning).
   - On first run (`bootstrappedAt === null`), scans `<agentDir>/sessions/**/*.jsonl` once (skipping `changes.jsonl` and all symlinks via `lstatSync`) to seed empirical pause curves.
2. **Session Hydration (`session_start`, `session_switch`, `session_tree`):**
   - Hydrates `lastProvider`, `lastModel`, `lastTurnTs`, `lastContextTokens`, and `compactedSinceLastTurn` from `ctx.sessionManager.getBranch()` so resumed sessions (`omp --continue`) behave accurately on the very first turn.
3. **Passive Observation (`message_end`):**
   - Ignores subagents (`ctx.agent?.kind === "sub"`), duplicate message IDs, turns immediately following a compaction, provider/model switches, small contexts (`< 20k` prior tokens or `< 15k` current prefix), and gaps outside `[1, 360]` minutes.
   - Classifies a warm cache hit iff `cacheRead >= 10,000` and `cacheRead / (uncachedInput + cacheRead) >= 0.25`.
   - Appends `(gapMin, hit, utcHour, ts)` to the provider's sliding window (`maxSamplesPerProvider = 200`) and persists atomically (`0600`).
4. **Pre-Dispatch Compaction (`input`):**
   - Never intercepts subagents, non-interactive/non-RPC inputs, empty text without images, slash/shell commands (`/`, `!`, `$`), or busy turns (`ctx.isIdle() === false`).
   - Evaluates `evaluateCompactionDecision`:
     - Compacts on cold provider switch when `contextTokens >= minContextTokens` (`100k`).
     - Respects manual per-provider TTL overrides (`providerTtlOverridesMin`) when configured.
     - Otherwise computes blended survival $\hat{S}(t)$ and breakeven $P^*(U) = \text{clamp}((U - \min(C_{\text{compact}}, 0.65 U)) / (U - C_{\text{warm}}), 0.35, 0.82)$ and compacts iff $\hat{S}(t) < P^*(U)$.
   - Awaits `ctx.compact({ mode: "snapcompact", suppressContinuation: true })` with a `15s` timeout. Any error or timeout logs a warning, clears `compactedSinceLastTurn`, records the `pre_dispatch_compact` event with `outcome: "error" | "timeout"`, and allows user dispatch to proceed uninterrupted.
5. **Cascade Guard (`session_compact`, `auto_compaction_end`, `before_agent_start`):**
   - Ignores self-initiated compactions (in-flight or within `5s` grace window) and deduplicates paired `session_compact` / `auto_compaction_end` notifications within `3s`.
   - Tracks non-self compactions occurring at `<= cascadeMaxContextTokens` (`160k`). When `>= 2` occur within `15m` (outside the `15m` alert cooldown), emits `cascade_detected`, displays a warning banner, and arms a one-shot `before_agent_start` directive instructing the agent to stop heavy work and prepare a clean handoff.

## Safety & Privacy Invariants

- **External user state:** No telemetry, stats, or session data is ever stored inside the extension source tree.
- **Owner-only permissions:** Stats and audit JSONL files are created and rotated atomically via temp file + `chmod 0600` + `renameSync`.
- **Bounded disk usage:** `smart-cache-compact.events.jsonl` is bounded (`1 MiB` / `2,000` lines -> newest `1,000` valid records); `smart-cache-compact.stats.json` caps samples at `200` per provider.
- **Symlink-loop protection:** `collectSessionJsonlFiles` uses `lstatSync` and skips all symbolic links (both directories and files) so circular links cannot cause unbounded recursion or escape `sessions/`.
- **Non-blocking UX:** All filesystem I/O and compaction calls degrade safely via `onWarn` without throwing into the OMP input pipeline.
