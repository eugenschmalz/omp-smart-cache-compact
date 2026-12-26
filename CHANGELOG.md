# Changelog

All notable changes to `omp-smart-cache-compact` are documented in this file.

## [0.1.0] - 2026-12-26

### Added
- Adaptive prompt-cache survival engine (`src/survival.ts`) using antitonic PAVA isotonic regression, 4 six-hour UTC load windows with 3-tier Empirical Bayes credibility blending, and dynamic expected-token breakeven thresholds.
- Persistent per-provider sample store (`src/store.ts`) with atomic `0600` writes, corrupted-JSON recovery, and symlink-safe (`lstatSync`) historical `.jsonl` session bootstrapping.
- Pre-dispatch `snapcompact` OMP extension (`src/index.ts`) supporting session resume hydration, cold provider-switch compaction, non-blocking `15s` timeout safety, and zero-token `/cache-ttl` commands (`src/command.ts`).
- Low-context Snapcompact cascade detector and bounded JSONL audit log (`src/audit.ts`) with `0600` atomic rotation (`> 1 MiB` or `> 2,000` lines -> newest `1,000` valid records), neutral provider-agnostic handoff wording, and `omp-burn-report`-compatible schema.
- Standalone OSS Trust Pack (`LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/architecture.md`, issue templates), `scripts/ci_check.py`, and GitHub Actions CI workflow (pinned Bun `1.2.13` + Python `3.12`).
