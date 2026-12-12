#!/usr/bin/env python3
"""Conservatively remove old/disposable files from this project.

Safety model (allowlist, not denylist):
  * Only specific regenerable artifact types are eligible for deletion:
    byte-compiled caches (__pycache__/, *.pyc/*.pyo), test/tool caches,
    files under tmp/, stray *.tmp files, and log files older than
    --log-max-age-days (by date in the filename if present, else mtime).
  * NEVER delete git-tracked files (checked via `git ls-files` when available).
  * NEVER delete root dotfiles (secret/config files), databases
    (*.db/*.sqlite*), keys/certs, config/, src/, tests/, scripts/, or
    migrations/ -- several of these are git-ignored yet important (live
    secrets, the SQLite app.db), so `git clean -x` / blanket deletion of
    ignored files is deliberately avoided.

Usage:
    python3 scripts/cleanup.py            # dry run (default): list candidates
    python3 scripts/cleanup.py --apply    # actually delete the candidates
"""
import argparse
import datetime as dt
import os
import re
import shutil
import subprocess
import sys

# Paths/patterns that must never be removed, even if they match a rule below.
# Root dotfiles are protected generically via is_protected() below.
PROTECTED_SUFFIXES = {".db", ".sqlite", ".sqlite3", ".pem", ".key", ".crt"}
PROTECTED_DIRS = {"config", "src", "tests", "scripts", "migrations", ".git"}

TOOL_CACHE_DIRS = {".pytest_cache", ".mypy_cache", ".ruff_cache"}
LOG_DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")


def is_protected(rel: str) -> bool:
    parts = rel.split(os.sep)
    if parts and parts[0] in PROTECTED_DIRS:
        return True
    name = parts[-1]
    # Never touch any root-level dotfile (secret/config files live there).
    if len(parts) == 1 and name.startswith("."):
        return True
    if any(name.endswith(suf) for suf in PROTECTED_SUFFIXES):
        return True
    return False


def tracked_files(root: str) -> set:
    try:
        out = subprocess.run(
            ["git", "ls-files"], cwd=root, capture_output=True, text=True, check=True
        ).stdout
    except Exception:
        return set()
    return {line.strip() for line in out.splitlines() if line.strip()}


def log_age_days(path: str, today: dt.date) -> int:
    m = LOG_DATE_RE.search(os.path.basename(path))
    if m:
        try:
            return (today - dt.date.fromisoformat(m.group(1))).days
        except ValueError:
            pass
    return (today - dt.date.fromtimestamp(os.path.getmtime(path))).days


def find_candidates(root: str, log_max_age: int):
    today = dt.date.today()
    tracked = tracked_files(root)
    candidates = []  # (abs_path, rel_path, reason)

    def consider(abs_path, reason):
        rel = os.path.relpath(abs_path, root)
        if rel in tracked:
            print(f"  skip (tracked): {rel}")
            return
        if is_protected(rel):
            print(f"  skip (protected): {rel}")
            return
        candidates.append((abs_path, rel, reason))

    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir == ".git" or rel_dir.startswith(".git" + os.sep):
            dirnames[:] = []
            continue
        # Prune protected/vendor dirs at top level entirely.
        if rel_dir == ".":
            dirnames[:] = [d for d in dirnames if d not in PROTECTED_DIRS and d != ".git"]

        # Disposable cache directories: remove whole tree, don't descend.
        disposable = [
            d for d in list(dirnames)
            if d == "__pycache__" or d in TOOL_CACHE_DIRS
        ]
        for d in disposable:
            dirnames.remove(d)
            consider(os.path.join(dirpath, d), "cache directory")

        for name in filenames:
            p = os.path.join(dirpath, name)
            rel = os.path.relpath(p, root)
            top = rel.split(os.sep)[0]
            if name.endswith((".pyc", ".pyo")):
                consider(p, "byte-compiled file")
            elif top == "tmp":
                consider(p, "file under tmp/")
            elif name.endswith(".tmp"):
                consider(p, "temporary file")
            elif top == "logs" and name.endswith(".log"):
                age = log_age_days(p, today)
                if age > log_max_age:
                    consider(p, f"log file {age}d old (limit {log_max_age}d)")
    return candidates


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true",
                        help="actually delete (default is dry run)")
    parser.add_argument("--root", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        help="project root (default: parent of scripts/)")
    parser.add_argument("--log-max-age-days", type=int, default=30)
    args = parser.parse_args()

    root = os.path.abspath(args.root)
    # Guard against running in the wrong directory.
    if not (os.path.isdir(os.path.join(root, ".git")) and
            os.path.isfile(os.path.join(root, "README.md"))):
        print(f"refusing to run: {root} does not look like the project root", file=sys.stderr)
        return 2

    candidates = find_candidates(root, args.log_max_age_days)
    mode = "APPLY" if args.apply else "DRY RUN"
    print(f"[{mode}] root={root} log_max_age_days={args.log_max_age_days}")
    if not candidates:
        print("nothing to clean")
        return 0

    freed = 0
    for abs_path, rel, reason in candidates:
        size = 0
        if os.path.isdir(abs_path):
            size = sum(os.path.getsize(os.path.join(dp, f))
                       for dp, _, fs in os.walk(abs_path) for f in fs)
        elif os.path.exists(abs_path):
            size = os.path.getsize(abs_path)
        print(f"  {'delete' if args.apply else 'would delete'}: {rel} ({reason}, {size} bytes)")
        if args.apply:
            if os.path.isdir(abs_path):
                shutil.rmtree(abs_path)
            elif os.path.exists(abs_path):
                os.remove(abs_path)
            freed += size
    if args.apply:
        print(f"removed {len(candidates)} item(s), freed ~{freed} bytes")
    else:
        print("dry run only; re-run with --apply to delete")
    return 0


if __name__ == "__main__":
    sys.exit(main())
