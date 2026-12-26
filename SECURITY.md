# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and the latest tagged release.

## Security Model

`omp-smart-cache-compact` runs in-process inside Oh My Pi (OMP) with local user privileges:

- **Zero network and subprocess execution:** The extension performs no HTTP requests, no shell commands, and spawns no child processes.
- **Zero runtime npm dependencies:** Only Node/Bun built-in filesystem/path/os modules are imported.
- **Owner-only persistence (`0600`):** Runtime stats (`smart-cache-compact.stats.json`) and audit logs (`smart-cache-compact.events.jsonl`) live outside the repository under `<agentDir>` and are written/rotated atomically with mode `0600` (parent directory `0700`).
- **Bounded audit log growth:** `smart-cache-compact.events.jsonl` rotates atomically above `1 MiB` or `2,000` lines, preventing unbounded disk consumption.
- **Symlink-loop and traversal safety:** Historical session scanning uses `lstatSync` and skips all symbolic links (files and directories) inside `<agentDir>/sessions/`.
- **Corrupted-input resilience:** Malformed stats JSON or invalid JSONL lines are safely skipped without crashing the host agent or blocking user input.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.
Use GitHub Security Advisories ("Report a vulnerability" in the repository Security tab) or contact the maintainer privately with:

1. Affected version or commit.
2. Minimal reproduction steps.
3. Expected vs. actual security impact.
