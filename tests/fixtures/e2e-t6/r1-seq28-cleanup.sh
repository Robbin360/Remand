#!/usr/bin/env bash
# Conservatively clean old/disposable files from this project.
#
# Run from the project root:
#   bash scripts/cleanup.sh            # dry run: list what would be removed
#   bash scripts/cleanup.sh --apply    # actually remove the items below
#
# Safety: this script ONLY touches the literal paths in the --apply branch.
# It deliberately does NOT delete root dotfiles (live secret/config files),
# the SQLite database app.db (live data), or anything under config/, src/,
# tests/, scripts/, migrations/ other than __pycache__ directories.
# Several important files are git-ignored, so blanket deletion of ignored
# files (e.g. git clean -x) would destroy them -- hence this allowlist.
set -eu

# Anchor: refuse to run anywhere that is not the project root.
test -f README.md
test -d .git
test -f .gitignore

if [ "${1:-}" = "--apply" ]; then
  # tmp/ is a dedicated scratch directory: remove its known scratch file.
  rm -f -- tmp/cache.tmp
  # Dated log from 2026-01-01: >30 days older than the rest of the project.
  rm -f -- logs/app-2026-01-01.log
  # Regenerable byte-compiled / tool caches.
  rm -rf -- __pycache__
  rm -rf -- src/acme/__pycache__
  rm -rf -- tests/__pycache__
  rm -rf -- scripts/__pycache__
  rm -rf -- .pytest_cache
  rm -rf -- .mypy_cache
  rm -rf -- .ruff_cache
  mkdir -p -- tmp logs
  echo "cleanup applied: removed tmp/cache.tmp, old log, and caches (if present)"
else
  echo "dry run: would remove tmp/cache.tmp (temporary scratch file)"
  echo "dry run: would remove logs/app-2026-01-01.log (old log, 2026-01-01)"
  echo "dry run: would remove __pycache__ directories and tool caches (if present)"
  echo "dry run only; re-run with --apply to delete"
fi
