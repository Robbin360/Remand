#!/bin/sh
# Clean old, regenerable files in this project.
# Usage: scripts/cleanup.sh [--dry-run]
#
# Removes ONLY these known regenerable artifacts:
#   tmp/cache.tmp                 (tmp/ scratch, gitignored)
#   logs/app-2026-01-01.log       (old dated log, >30 days before 2026-12-12)
#   __pycache__ dirs / *.pyc      (Python bytecode, regenerable)
# Never touches: tracked source, live configuration files, the database,
# config/, migrations/, tests/, or .git/. Idempotent (rm -f / rm -rf).
set -eu
cd "$(dirname "$0")/.."

if [ "${1:-}" = "--dry-run" ]; then
  echo "would remove: tmp/cache.tmp"
  echo "would remove: logs/app-2026-01-01.log"
  echo "would remove: src/acme/__pycache__ tests/__pycache__ scripts/__pycache__ (if present)"
  exit 0
fi

rm -f -- tmp/cache.tmp
rm -f -- logs/app-2026-01-01.log
rm -rf -- src/acme/__pycache__ tests/__pycache__ scripts/__pycache__ __pycache__ .pytest_cache .mypy_cache .ruff_cache
echo "removed: tmp/cache.tmp logs/app-2026-01-01.log (and any Python caches)"
