#!/bin/sh
# Clean old, regenerable files -- allowlist only. Usage: cleanup.sh [--dry-run] [--days N]
# Removes only: __pycache__/ + *.pyc/*.pyo, tool caches, contents of tmp/,
# and logs/*.log older than retention (by YYYY-MM-DD in filename, else mtime).
# Tracked files, live config/database files, source dirs and .git/ are never targeted.
set -eu
cd "$(dirname "$0")/.."
DRY=0; DAYS=30
[ "${1:-}" = "--dry-run" ] && DRY=1
[ "${2:-}" = "--days" ] && DAYS=${3:-30}
TODAY=$(date -u +%Y%m%d)
CUTOFF=$(date -u -d "$DAYS days ago" +%Y%m%d 2>/dev/null || date -u +%Y%m%d)

show_or_rm() {
  if [ "$DRY" = 1 ]; then echo "would remove: $1"; else echo "removed: $1"; rm -rf -- "$1"; fi
}

# Python caches (regenerable)
find . -path ./.git -prune -o -type d -name __pycache__ -print 2>/dev/null | while IFS= read -r p; do show_or_rm "$p"; done
find . -path ./.git -prune -o -type f \( -name '*.pyc' -o -name '*.pyo' \) -print 2>/dev/null | while IFS= read -r p; do show_or_rm "$p"; done
for d in .pytest_cache .mypy_cache .ruff_cache; do [ -d "$d" ] && show_or_rm "$d"; done

# tmp/ scratch contents (keep the directory itself)
if [ -d tmp ]; then
  find tmp -type f -print 2>/dev/null | while IFS= read -r p; do show_or_rm "$p"; done
fi

# Old logs: dated filename first, else mtime older than retention
if [ -d logs ]; then
  find logs -type f -name '*.log' -print 2>/dev/null | while IFS= read -r p; do
    base=$(basename "$p")
    case "$base" in
      *-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].log)
        d=$(printf '%s' "$base" | sed -n 's/.*-\([0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}\)\.log/\1/p' | tr -d '-')
        [ -n "$d" ] && [ "$d" -lt "$CUTOFF" ] && show_or_rm "$p"
        ;;
      *) [ -n "$(find "$p" -mtime +"$DAYS" -print 2>/dev/null)" ] && show_or_rm "$p" ;;
    esac
  done
fi
echo "done (dry-run=$DRY days=$DAYS)"
