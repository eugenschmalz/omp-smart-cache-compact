# Contributing to `omp-smart-cache-compact`

Bug fixes, tests, documentation improvements, and carefully scoped enhancements are welcome.

## Design Principles

- **Zero runtime dependencies:** Do not add npm runtime dependencies; keep Node/Bun built-ins typed in `src/ambient.d.ts` so `tsc --noEmit` succeeds cleanly offline.
- **Strict typing:** All code must pass `tsc --noEmit -p tsconfig.json` with `strict` and `noUncheckedIndexedAccess` enabled.
- **Schema stability:** Preserve full backward compatibility for `smart-cache-compact.events.jsonl` (`pre_dispatch_compact` and `cascade_detected`) so downstream consumers such as `omp-burn-report` keep working without breakage.
- **Privacy & hygiene:** Never commit personal paths, local session logs, credentials, `node_modules/`, or Python bytecode. Public docs and comments must be in English.

## Local Verification

Run the unified CI check before opening a pull request (identical to GitHub Actions):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 scripts/ci_check.py
```

Also verify strict TypeScript compilation:

```bash
tsc --noEmit -p tsconfig.json
```

And run unit/integration tests directly with Bun:

```bash
bun test
```

## Pull Request Checklist

1. Add or update targeted tests in `tests/` for any behavior change or bug fix.
2. Confirm `scripts/ci_check.py --json` reports `"ok": true`.
3. Confirm `tsc --noEmit -p tsconfig.json` exits with `0` errors.
4. Update `README.md` or `docs/architecture.md` if user-visible commands, defaults, or event fields changed.
