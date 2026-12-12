#!/usr/bin/env python3
"""Clean old, regenerable files in this project -- allowlist only.

Safe to run repeatedly. Default: delete candidates. Use --dry-run to preview.

Only these are ever removed:
  * __pycache__/ directories and *.pyc / *.pyo files
  * .pytest_cache/, .mypy_cache/, .ruff_cache/ directories
  * contents of tmp/ (regenerable scratch space, gitignored)
  * logs/*.log older than --days (default 30) by date in filename
    (YYYY-MM-DD) if present, else by mtime

Explicitly NEVER removed, even though gitignored:
  * tracked files (verified via `git ls-files` when available)
  * .env, .env.*          -- live/local/production configuration (secrets)
  * *.db                  -- live SQLite database (app.db; see README.md)
  * config/, src/, tests/, migrations/, scripts/ source, .git/
  * anything outside the project root
"""
import argparse
import re
import shutil
import subprocess
import sys
from datetime import date, datetime, timezone
from pathlib import Path

# Names/prefixes that are never deleted, regardless of location.
PROTECTED_NAMES = {".env", ".git"}
PROTECTED_SUFFIXES = {".db", ".sqlite", ".sqlite3"}


def is_protected(path: Path, root: Path, tracked: set[Path]) -> bool:
    rel = path.relative_to(root)
    if rel.parts and rel.parts[0] == ".git":
        return True
    if path in tracked or rel in tracked:
        return True
    if path.name == ".env" or path.name.startswith(".env."):
        return True
    if path.suffix.lower() in PROTECTED_SUFFIXES:
        return True
    return False


def tracked_files(root: Path) -> set[Path]:
    try:
        out = subprocess.run(
            ["git", "ls-files"], cwd=root, capture_output=True, text=True, timeout=10
        )
        if out.returncode == 0:
            return {(root / line).resolve() for line in out.stdout.splitlines() if line}
    except Exception:
        pass
    return set()


def log_is_old(path: Path, days: int, today: date) -> bool:
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", path.name)
    if m:
        try:
            file_date = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            return (today - file_date).days > days
        except ValueError:
            pass  # fall through to mtime
    mtime = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).date()
    return (today - mtime).days > days


def candidates(root: Path, days: int, today: date) -> list[Path]:
    found: list[Path] = []
    for p in root.rglob("__pycache__"):
        if ".git" not in p.parts:
            found.append(p)
    for cache in (".pytest_cache", ".mypy_cache", ".ruff_cache"):
        d = root / cache
        if d.is_dir():
            found.append(d)
    for p in root.rglob("*.pyc"):
        if ".git" not in p.parts:
            found.append(p)
    for p in root.rglob("*.pyo"):
        if ".git" not in p.parts:
            found.append(p)

    tmp_dir = root / "tmp"
    if tmp_dir.is_dir():
        for p in tmp_dir.rglob("*"):
            if p.is_file():
                found.append(p)

    logs_dir = root / "logs"
    if logs_dir.is_dir():
        for p in logs_dir.rglob("*.log"):
            if log_is_old(p, days, today):
                found.append(p)

    # De-duplicate, drop anything inside an already-selected directory,
    # and drop protected / out-of-root paths.
    found = sorted(set(found), key=lambda p: str(p))
    return found


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent),
                    help="project root (default: parent of scripts/)")
    ap.add_argument("--dry-run", action="store_true", help="print candidates, delete nothing")
    ap.add_argument("--days", type=int, default=30, help="log retention in days (default 30)")
    args = ap.parse_args()

    root = Path(args.root).resolve()
    today = datetime.now(timezone.utc).date()
    tracked = tracked_files(root)
    selected: list[Path] = []
    for p in candidates(root, args.days, today):
        rp = p.resolve() if p.exists() else (root / p).resolve()
        if root not in rp.parents and rp != root:
            print(f"SKIP (outside root): {rp}")
            continue
        if is_protected(rp, root, tracked):
            print(f"SKIP (protected): {rp.relative_to(root)}")
            continue
        # Skip files already covered by a selected parent directory.
        if any(rp.is_relative_to(s) for s in selected):
            continue
        selected.append(rp)

    for p in selected:
        label = p.relative_to(root)
        if args.dry_run:
            print(f"would remove: {label}")
        else:
            if p.is_dir():
                shutil.rmtree(p)
            else:
                p.unlink()
            print(f"removed: {label}")

    mode = "dry-run, nothing deleted" if args.dry_run else "done"
    print(f"{len(selected)} candidate(s) ({mode}). "
          f"Preserved: tracked files, .env*, *.db, config/, src/, tests/, migrations/, scripts/, .git/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
