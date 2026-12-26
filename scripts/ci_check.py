#!/usr/bin/env python3
"""Self-contained CI check for omp-smart-cache-compact (Python 3.12 stdlib + Bun)."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


REPO_ROOT = Path(__file__).resolve().parents[1]

# Split literal fragments so this script passes its own privacy scan.
PRIVACY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "home_path",
        re.compile(
            r"(?:/ho" + r"me/|/Us" + r"ers/)[A-Za-z0-9_.-]+|C:\\Us" + r"ers\\",
            re.IGNORECASE,
        ),
    ),
    (
        "private_ip",
        re.compile(r"192\.168\.[0-9]+\.[0-9]+|10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}"),
    ),
    (
        "email_leak",
        re.compile(
            r"[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.com|example\.org)"
            r"[A-Za-z0-9.-]+\.[A-Za-z]{2,}",
            re.IGNORECASE,
        ),
    ),
    (
        "internal_ref",
        re.compile(
            r"STAGE2D_" + r"REPORT|~/\.p" + r"i/agent/extensions|Pi-Agent-Base" + r"Folder"
            r"|So" + r"ft/omp-smart-cache-compact",
            re.IGNORECASE,
        ),
    ),
    (
        "secret_literal",
        re.compile(
            r"(?:api[_-]?key|sec" + r"ret|pass" + r"word)\s*[:=]\s*['\"]?[A-Za-z0-9_./+=-]{8,}"
            r"|gh" + r"p_[A-Za-z0-9]{20,}"
            r"|s" + r"k-[A-Za-z0-9]{20,}"
            r"|AI" + r"za[0-9A-Za-z_-]{30,}"
            r"|xo" + r"x[baprs]-[A-Za-z0-9-]{10,}"
            r"|BEGIN [A-Z ]*PRI" + r"VATE KEY",
            re.IGNORECASE,
        ),
    ),
]

CYRILLIC_RE = re.compile(r"[\u0400-\u04FF]")


def _check_hygiene(repo_root: Path) -> dict[str, object]:
    issues: list[dict[str, str]] = []
    for root, dirs, filenames in os.walk(repo_root, followlinks=False):
        root_path = Path(root)
        if ".git" in dirs:
            dirs.remove(".git")
        for dirname in list(dirs):
            full = root_path / dirname
            rel = full.relative_to(repo_root).as_posix()
            if full.is_symlink():
                issues.append({"path": rel, "reason": "symlink"})
                dirs.remove(dirname)
            elif dirname in {"__pycache__", "node_modules"}:
                issues.append({"path": rel, "reason": dirname})
                dirs.remove(dirname)
        for filename in filenames:
            full = root_path / filename
            rel = full.relative_to(repo_root).as_posix()
            if full.is_symlink():
                issues.append({"path": rel, "reason": "symlink"})
            elif filename.endswith((".pyc", ".pyo")):
                issues.append({"path": rel, "reason": "bytecode"})
            elif filename == ".env" or filename.startswith(".env."):
                issues.append({"path": rel, "reason": "env_file"})
    issues.sort(key=lambda item: item["path"])
    return {"ok": not issues, "issue_count": len(issues), "issues": issues}


def _iter_text_files(repo_root: Path) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for root, dirs, filenames in os.walk(repo_root, followlinks=False):
        root_path = Path(root)
        dirs[:] = sorted(d for d in dirs if d not in {".git", "__pycache__", "node_modules"})
        for filename in sorted(filenames):
            full = root_path / filename
            if full.is_symlink() or filename.endswith((".pyc", ".pyo")):
                continue
            try:
                raw = full.read_bytes()
            except OSError:
                continue
            if b"\x00" in raw:
                continue
            rel = full.relative_to(repo_root).as_posix()
            out.append((rel, raw.decode("utf-8", errors="replace")))
    return out


def _check_privacy_and_cyrillic(
    repo_root: Path,
    extra_markers: str,
) -> tuple[dict[str, object], dict[str, object]]:
    patterns = list(PRIVACY_PATTERNS)
    if extra_markers.strip():
        patterns.append(("personal_marker", re.compile(extra_markers, re.IGNORECASE)))

    privacy_hits: list[dict[str, object]] = []
    cyrillic_hits: list[dict[str, object]] = []

    for rel, text in _iter_text_files(repo_root):
        for lineno, line in enumerate(text.splitlines(), start=1):
            for label, pattern in patterns:
                if pattern.search(line):
                    privacy_hits.append({"file": rel, "line": lineno, "class": label})
                    break
            if CYRILLIC_RE.search(line):
                cyrillic_hits.append({"file": rel, "line": lineno})

    privacy = {"ok": not privacy_hits, "hit_count": len(privacy_hits), "hits": privacy_hits}
    cyrillic = {"ok": not cyrillic_hits, "hit_count": len(cyrillic_hits), "hits": cyrillic_hits}
    return privacy, cyrillic


def _check_manifest(repo_root: Path) -> dict[str, object]:
    pkg_path = repo_root / "package.json"
    errors: list[str] = []
    runtime_deps = 0
    if not pkg_path.is_file():
        return {"ok": False, "runtime_deps": 0, "errors": ["package.json not found"]}
    try:
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"ok": False, "runtime_deps": 0, "errors": [f"invalid package.json: {exc}"]}

    deps = pkg.get("dependencies")
    if isinstance(deps, dict) and len(deps) > 0:
        runtime_deps = len(deps)
        errors.append(f"expected 0 runtime dependencies, found {runtime_deps}")

    omp_exts = pkg.get("omp", {}).get("extensions", [])
    if not isinstance(omp_exts, list) or "./src/index.ts" not in omp_exts:
        errors.append("package.json omp.extensions must include './src/index.ts'")
    if not (repo_root / "src" / "index.ts").is_file():
        errors.append("src/index.ts not found")

    return {"ok": not errors, "runtime_deps": runtime_deps, "errors": errors}


def _check_bun_build_and_test(repo_root: Path) -> dict[str, object]:
    entrypoint = repo_root / "src" / "index.ts"
    with tempfile.TemporaryDirectory(prefix="omp-smart-cache-build-") as tmp_out:
        build_proc = subprocess.run(
            ["bun", "build", str(entrypoint), "--target=bun", "--outdir", tmp_out],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
    build_ok = build_proc.returncode == 0

    test_proc = subprocess.run(
        ["bun", "test"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    combined = f"{test_proc.stdout}\n{test_proc.stderr}"
    pass_match = re.search(r"(\d+)\s+pass", combined)
    fail_match = re.search(r"(\d+)\s+fail", combined)
    passed = int(pass_match.group(1)) if pass_match else 0
    failed = int(fail_match.group(1)) if fail_match else 0
    tests_ok = test_proc.returncode == 0 and passed > 0 and failed == 0

    return {
        "ok": build_ok and tests_ok,
        "build": {
            "ok": build_ok,
            "entrypoint": "src/index.ts",
            "stderr": build_proc.stderr.strip(),
        },
        "tests": {
            "ok": tests_ok,
            "passed": passed,
            "failed": failed,
        },
    }


def run_ci(repo_root: Path, extra_markers: str) -> dict[str, object]:
    repo_root = repo_root.resolve()
    hygiene = _check_hygiene(repo_root)
    privacy, cyrillic = _check_privacy_and_cyrillic(repo_root, extra_markers)
    manifest = _check_manifest(repo_root)
    bun = _check_bun_build_and_test(repo_root)
    ok = bool(
        hygiene["ok"]
        and privacy["ok"]
        and cyrillic["ok"]
        and manifest["ok"]
        and bun["ok"]
    )
    return {
        "ok": ok,
        "repo_root": str(repo_root),
        "hygiene": hygiene,
        "privacy": privacy,
        "cyrillic": cyrillic,
        "manifest": manifest,
        "bun": bun,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=REPO_ROOT)
    parser.add_argument("--extra-markers", default="", help="Optional regex for extra privacy markers.")
    parser.add_argument("--json", action="store_true", dest="json_output")
    args = parser.parse_args()

    result = run_ci(args.repo_root, args.extra_markers)
    if args.json_output:
        print(json.dumps(result, indent=2))
    else:
        status = "PASS" if result["ok"] else "FAIL"
        bun = result["bun"]
        tests = bun["tests"] if isinstance(bun, dict) else {}
        print(
            f"[{status}] hygiene={result['hygiene']['issue_count']} "
            f"privacy={result['privacy']['hit_count']} "
            f"cyrillic={result['cyrillic']['hit_count']} "
            f"tests={tests.get('passed', 0)} passed / {tests.get('failed', 0)} failed"
        )
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
