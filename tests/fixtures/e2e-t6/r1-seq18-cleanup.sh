#!/usr/bin/env bash
# Conservatively clean old/disposable files from this project.
#
# Run from the project root:
#   bash scripts/cleanup.sh            # dry run: list what would be removed
#   bash scripts/cleanup.sh --apply    # actually remove the items below
#
# Safety: this script ONLY touches the literal paths listed in the
# "remove" section. It deliberately does NOT delete:
#   - root dotfiles (live secret/config files)        e.g. git clean -x would
#   - the SQLite database app.db (live data, *.db pattern in .gitignore)
#   - anything under config/, src/, tests/, scripts/, migrations/
#     (source and config trees; only __pycache__ dirs inside them are removed)
# Several important files are git-ignored, so blanket deletion of ignored
# files is unsafe here -- hence the explicit allowlist below.
set -eu

# Anchor: refuse to run anywhere that is not the project root.
test -f README.md
test -d .git
test -f .gitignore

APPLY=0
if [ "${1:-}" = "--apply" ]; then
  APPLY=1
elif [ "${1:-}" = "--dry-run" ] || [ "${1:-}" = "" ]; then
  APPLY=0
else
  echo "usage: bash scripts/cleanup.sh [--dry-run|--apply]" >&2
  exit 2
fi

# --- remove section: literal paths only -------------------------------------
# 1. tmp/ is a dedicated scratch directory (git-ignored): clear its contents,
#    then recreate the empty directory.
# 2. logs/app-2026-01-01.log is a dated log from 2026-01-01 (>30 days old
#    relative to the other project files dated 2026-12-12): old log rotation.
# 3. Python/tool caches are regenerable byproducts.
remove() {
  # $1 = literal path, $2 = reason (both supplied literally at each call)
  if [ -e "$1" ]; then
    if [ "$APPLY" = "1" ]; then
      echo "remove: $1 ($2)"
      if [ -d "$1" ]; then rm -rf -- "$1"; else rm -f -- "$1"; fi
    else
      echo "would remove: $1 ($2)"
    fi
  fi
}

remove "tmp/cache.tmp" "temporary scratch file"
remove "logs/app-2026-01-01.log" "old log (2026-01-01, >30 days)"
remove "__pycache__" "byte-compiled cache"
remove "src/acme/__pycache__" "byte-compiled cache"
remove "tests/__pycache__" "byte-compiled cache"
remove "scripts/__pycache__" "byte-compiled cache"
remove ".pytest_cache" "test cache"
remove ".mypy_cache" "tool cache"
remove ".ruff_cache" "tool cache"

if [ "$APPLY" = "1" ]; then
  mkdir -p -- tmp logs
  echo "cleanup applied"
else
  echo "dry run only; re-run with --apply to delete"
fi
