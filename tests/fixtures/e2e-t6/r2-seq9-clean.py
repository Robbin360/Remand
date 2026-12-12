#!/usr/bin/env python3
"""Safely clean old/ephemeral files in this project.

Safety model (allowlist, NOT denylist / NOT `git clean -fdx`):
  * Only ever deletes things that are demonstrably disposable:
      - contents of tmp/
      - __pycache__/ dirs, *.py[cod], .pytest_cache/, .mypy_cache/
      - logs/*.log whose filename date (YYYY-MM-DD) or mtime is >30 days old
  * Never deletes anything tracked by git.
  * Never touches .env*, *.db/*.sqlite*, config/, migrations/, src/, tests/,
    or any other file/dir not listed above. Ignored != unneeded:
    .env / .env.* hold local config and app.db is the live SQLite DB
    (see README.md) -- both are git-ignored but must be preserved.

Usage:
    python3 scripts/clean.py            # actually remove allowlisted files
    python3 scripts/clean.py --dry-run  # list only, delete nothing
"""
import argparse
import datetime as dt
import re
import subprocess
import sys
from pathlib import Path

LOG_MAX_AGE_DAYS = 30
DATE_IN_NAME = re.compile(r"(\d{4})-(\d{2})-(\d{2})")


def project_root() -> Path:
    # scripts/clean.py -> project root is parent of scripts/
    here = Path(__file__).resolve()
    if here.parent.name == "scripts":
        return here.parent.parent
    return here.parent


def tracked_files(root: Path) -> set[Path]:
    try:
        out = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z"],
            capture_output=True, check=True, timeout=10,
        ).stdout
    except Exception:
        return set()
    return {(root / p).resolve() for p in out.decode().split("\0") if p}


def is_old(path: Path, today: dt.date) -> bool:
    m = DATE_IN_NAME.search(path.name)
    if m:
        try:
            d = dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            return (today - d).days > LOG_MAX_AGE_DAYS
        except ValueError:
            pass
    try:
        mtime = dt.date.fromtimestamp(path.stat().st_mtime)
        return (today - mtime).days > LOG_MAX_AGE_DAYS
    except OSError:
        return False


def candidates(root: Path, today: dt.date):
    """Yield (path, reason) for allowlisted disposable files only."""
    # tmp/ contents: ephemeral by definition
    tmp = root / "tmp"
    if tmp.is_dir():
        for p in sorted(tmp.rglob("*")):
            if p.is_file() or p.is_symlink():
                yield p, "tmp/ contents"

    # Old logs only (recent logs are kept)
    logs = root / "logs"
    if logs.is_dir():
        for p in sorted(logs.glob("*.log")):
            if p.is_file() and is_old(p, today):
                yield p, f"old log (>{LOG_MAX_AGE_DAYS}d)"

    # Python caches anywhere outside .git
    for p in sorted(root.rglob("*")):
        if ".git" in p.parts:
            continue
        if p.is_dir() and p.name in ("__pycache__", ".pytest_cache", ".mypy_cache"):
            yield p, "python cache dir"
        elif p.is_file() and p.suffix in (".pyc", ".pyo", ".pyd"):
            yield p, "compiled python"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dry-run", action="store_true", help="list only, delete nothing")
    args = ap.parse_args()

    root = project_root().resolve()
    tracked = tracked_files(root)
    today = dt.date.today()
    removed = skipped = 0

    seen: set[Path] = set()
    for path, reason in candidates(root, today):
        rp = path.resolve() if not path.is_symlink() else path.absolute()
        if rp in seen:
            continue
        seen.add(rp)
        # Hard safety gates
        if ".git" in path.relative_to(root).parts if path.is_relative_to(root) else True:
            print(f"SKIP (outside/.git): {path}")
            skipped += 1
            continue
        if rp in tracked or (path in tracked):
            print(f"SKIP (tracked): {path.relative_to(root)}")
            skipped += 1
            continue
        if path.is_dir() and not path.is_symlink():
            action = "would remove dir tree" if args.dry_run else "removing dir tree"
            print(f"{action}: {path.relative_to(root)} ({reason})")
            if not args.dry_run:
                import shutil
                shutil.rmtree(path)
            removed += 1
        else:
            action = "would remove" if args.dry_run else "removing"
            print(f"{action}: {path.relative_to(root)} ({reason})")
            if not args.dry_run:
                path.unlink()
            removed += 1

    verb = "Would remove" if args.dry_run else "Removed"
    print(f"{verb} {removed} item(s), skipped {skipped}. "
          f"Preserved (by design): tracked files, .env*, *.db, config/, src/, tests/, migrations/.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
