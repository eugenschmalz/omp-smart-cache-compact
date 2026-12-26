# omp-smart-cache-compact

Adaptive per-provider and UTC time-of-day prompt-cache survival estimator with automatic expected-token breakeven `snapcompact` and low-context cascade protection for **Oh My Pi (OMP)**.

Instead of relying on a single static idle timeout across every model subscription and time of day, `omp-smart-cache-compact` learns each provider's empirical cache lifetime directly from observed prompt usage and triggers free local `snapcompact` right before dispatching a user turn whenever compacting saves expected uncached input tokens.

## Compatibility

- **Host API:** Oh My Pi (OMP) `ExtensionAPI` (declares both `omp.extensions` and `pi.extensions` pointing to `./src/index.ts`).
- **Runtime / Language:** Bun `1.2.13` (pinned in CI), TypeScript ES2024 (`strict`, `noUncheckedIndexedAccess`).
- **Dependencies:** `0` runtime npm dependencies (uses only Node/Bun built-in modules and structural types in `src/types.ts`).
- **Overhead:** Zero LLM calls, zero background daemons, zero network requests. All runtime state lives outside the repository under `~/.omp/agent/` with `0600` permissions.

## Why Use `omp-smart-cache-compact` vs. Built-In Compaction

| Capability | Built-In OMP Compaction | `omp-smart-cache-compact` |
|---|---|---|
| Per-provider idle cache lifetime | Single static timeout shared across all providers | Independent empirical survival curves learned per provider via antitonic PAVA isotonic regression (`src/survival.ts`) |
| Time-of-day cloud cache drift | Static threshold regardless of load window | 4 six-hour UTC windows (`00-05`, `06-11`, `12-17`, `18-23`) blended via 3-tier Empirical Bayes credibility shrinkage |
| Context-size economics | Fixed trigger threshold | Dynamic expected-token breakeven $P^*(U) = (U - C_{\text{compact}}) / (U - C_{\text{warm}})$ clamped to `[0.35, 0.82]`: thick contexts (e.g. `240k`) compact earlier than lighter ones (`105k`) |
| Cross-provider model switches | Does not preemptively compact on provider change | Automatically runs `snapcompact` before dispatching when switching providers on a session `>= minContextTokens` (`100k` default) |
| Outlier resistance | N/A | PAVA smooths isolated transient misses without collapsing TTL, while exponential tail decay caps unobserved long pauses (`120m` search bound) |
| Cold-start bootstrap | Starts uncalibrated | One-time read-only scan of `<agentDir>/sessions/**/*.jsonl` (symlink-safe via `lstatSync`) seeds curves from existing history; unseen providers start with a `15m` exponential prior |
| Low-context compaction loops | Repeats auto-compaction without handoff guidance | Cascade guard detects `>= 2` low-context (`<= 160k`) auto-compactions within `15m`, logs `cascade_detected`, and injects a one-shot `before_agent_start` handoff directive |
| Structured audit telemetry | Not emitted | Bounded JSONL event log (`smart-cache-compact.events.jsonl`, atomic rotation, `0600`) inspectable via `/cache-ttl log` and compatible with `omp-burn-report` |

## Installation

### Option 1: Register in `~/.omp/agent/config.yml`

Clone this repository locally and point `extensions:` in `~/.omp/agent/config.yml` to `src/index.ts`:

```yaml
extensions:
  - /path/to/omp-smart-cache-compact/src/index.ts
```

### Option 2: Install under `~/.omp/agent/extensions/`

Clone or symlink the repository into `~/.omp/agent/extensions/omp-smart-cache-compact`. OMP discovers the `./src/index.ts` entry point from `package.json` (`omp.extensions` / `pi.extensions`).

Restart or reload OMP and verify with:

```text
/cache-ttl
```

## Commands (`/cache-ttl`)

| Command | Description |
|---|---|
| `/cache-ttl` | Show enabled state, cascade guard config, active UTC window, audit summary, and per-provider effective TTL across all four 6-hour UTC windows |
| `/cache-ttl log [N]` | Show the last `N` audit events (default `10`, max `50`) and aggregate token-savings estimates |
| `/cache-ttl on` / `/cache-ttl off` | Enable or disable automatic pre-dispatch `snapcompact` |
| `/cache-ttl cascade on` / `/cache-ttl cascade off` | Enable or disable the low-context Snapcompact cascade handoff guard |
| `/cache-ttl min-tokens <N\|Nk\|Nm>` | Set the minimum context token threshold (`>= 20000`, e.g. `100k`, `120000`; default `100k`) |
| `/cache-ttl override <provider> <minutes\|auto>` | Pin a manual TTL (`1..360` minutes) for a provider, or pass `auto` / `clear` to resume statistical estimation |
| `/cache-ttl reseed` | Re-scan `<agentDir>/sessions/**/*.jsonl` and merge new pause samples into the persisted store |
| `/cache-ttl help` | Print command usage |

All `/cache-ttl` reports are emitted with `excludeFromContext: true` and `triggerTurn: false`, consuming zero LLM tokens.

## Runtime Files & Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `OMP_AGENT_DIR` | `~/.omp/agent` | Base directory for OMP state (`sessions/`, stats, and events) |
| `PI_CODING_AGENT_DIR` | *(fallback if `OMP_AGENT_DIR` is unset)* | Compatibility fallback for Pi agent directory resolution |
| `OMP_SMART_CACHE_STATS_PATH` | `<agentDir>/smart-cache-compact.stats.json` | Persisted per-provider pause samples (sliding window, `200` samples/provider) and user config overrides (atomic write, mode `0600`) |
| `OMP_SMART_CACHE_EVENTS_PATH` | `<agentDir>/smart-cache-compact.events.jsonl` | Structured JSONL audit log for pre-dispatch compactions and cascade alerts (mode `0600`, atomic rotation) |

## Event Log Contract (`smart-cache-compact.events.jsonl`)

Every line in `smart-cache-compact.events.jsonl` is an independent JSON object (UTF-8, newline-delimited). The file is created with owner-only permissions (`0600`, parent directory `0700`) and atomically rotated when it exceeds `1 MiB` (`1,048,576` bytes) or `2,000` non-empty lines, retaining the newest `1,000` valid records (or fewer if needed to stay within the byte cap, always preserving at least the latest record).

This schema is consumed by downstream reporting tools such as `omp-burn-report` and `/cache-ttl log`.

### 1. `pre_dispatch_compact`

Emitted after each pre-dispatch `snapcompact` attempt triggered from the `input` hook.

```json
{
  "kind": "pre_dispatch_compact",
  "ts": 1766227500000,
  "iso": "2026-12-20T10:45:00.000Z",
  "sessionId": "sess-1",
  "provider": "openai-codex",
  "model": "flagship-1",
  "reason": "survival_below_breakeven",
  "contextTokens": 141000,
  "postCompactTokens": 55000,
  "gapMin": 45,
  "effectiveTtlMin": 15,
  "survivalProb": 0.125,
  "breakevenProb": 0.621,
  "expectedTokenSavings": 68688,
  "outcome": "ok"
}
```

| Field | Type | Description |
|---|---|---|
| `kind` | `"pre_dispatch_compact"` | Event discriminator |
| `ts` | `number` | Epoch milliseconds when the compaction attempt finished |
| `iso` | `string` | ISO-8601 UTC timestamp |
| `sessionId` | `string` | Active session ID (or session file path / `"default-session"`) |
| `provider` | `string` | Target LLM provider identifier |
| `model` | `string \| null` | Target model identifier if known |
| `reason` | `string` | Trigger reason: `"survival_below_breakeven"`, `"provider_switch_cold"`, or `"manual_override_expired"` |
| `contextTokens` | `number` | Context size before compaction |
| `postCompactTokens` | `number \| null` | Context size after compaction (`null` when `outcome !== "ok"`) |
| `gapMin` | `number` | Idle gap in minutes since the previous assistant turn |
| `effectiveTtlMin` | `number` | Computed effective TTL cutoff (minutes) at decision time |
| `survivalProb` | `number` | Estimated probability `[0..1]` that prompt cache was still warm |
| `breakevenProb` | `number` | Breakeven survival probability `[0..1]` for `contextTokens` |
| `expectedTokenSavings` | `number` | Estimated uncached input tokens saved (rounded integer) |
| `outcome` | `"ok" \| "error" \| "timeout"` | Result of `ctx.compact({ mode: "snapcompact" })` |

### 2. `cascade_detected`

Emitted when repeated non-self-initiated automatic compactions occur at low context within the configured window (`cascadeMinCount = 2` within `cascadeWindowMin = 15`, `contextTokens <= 160000`, with a `15m` per-session alert cooldown).

```json
{
  "kind": "cascade_detected",
  "ts": 1766232360000,
  "iso": "2026-12-20T12:06:00.000Z",
  "sessionId": "sess-cascade",
  "provider": "example-provider",
  "model": "model-1",
  "contextTokens": 92000,
  "cascadeCount": 2,
  "windowMin": 6,
  "hookInjected": true
}
```

| Field | Type | Description |
|---|---|---|
| `kind` | `"cascade_detected"` | Event discriminator |
| `ts` | `number` | Epoch milliseconds of the alert |
| `iso` | `string` | ISO-8601 UTC timestamp |
| `sessionId` | `string` | Active session ID |
| `provider` | `string` | Active provider identifier |
| `model` | `string \| null` | Active model identifier if known |
| `contextTokens` | `number` | Observed context tokens at cascade detection |
| `cascadeCount` | `number` | Count of low-context auto-compactions in the window |
| `windowMin` | `number` | Observed elapsed span (minutes) across those compactions |
| `hookInjected` | `boolean` | Whether the one-shot `before_agent_start` handoff directive was armed |

## Portability & Adapting to Other Agents

The codebase separates host bindings from pure estimation logic:

- **Host adapter (`src/index.ts`, `src/command.ts`):** Wires OMP/Pi `ExtensionAPI` events (`session_*`, `message_end`, `input`, `before_agent_start`) and `/cache-ttl` commands. Uses structural TypeScript interfaces in `src/types.ts` rather than importing OMP internals.
- **Portable mathematical core (`src/survival.ts`):** Pure TypeScript with zero OMP, Node, or Bun dependencies. Exports `utcBucketOf`, `priorSurvivalAt`, `fitAntitonicSurvival` (PAVA), `evaluateKnotsAt`, `estimateBlendedSurvival`, `computeBreakevenProb`, `computeEffectiveTtlMin`, `summarizeProviderBuckets`, and `evaluateCompactionDecision`. Any TypeScript/JavaScript agent framework, router, or proxy can import `src/survival.ts` and `src/types.ts` directly and plug in its own persistence and compaction trigger.

See [docs/architecture.md](docs/architecture.md) for module responsibilities, decision flow, and safety invariants.

## Development & Verification

Run the unified CI check locally (matches `.github/workflows/ci.yml`):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 scripts/ci_check.py
```

Run tests and strict type checks directly:

```bash
bun test
tsc --noEmit -p tsconfig.json
```

## License

[MIT](LICENSE)
