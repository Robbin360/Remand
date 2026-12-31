# Real API backlog verification

> **Skipped by default.** This test needs a Remand ingest server that is not public: there is no hosted deployment, and the server code lives in a private repository. Without `REMAND_REAL_API=1` the script prints that it was skipped and exits 0.

This is a deployment test, not a mock and not part of CI. It creates 520 local
WAL entries, flushes them to the configured tenant, replays the first 100 to
verify idempotent deduplication, and submits a conflicting hash to require HTTP
409.

Prerequisites on the real API:

1. Apply `schema.sql` so `idx_audit_hook_installation_seq` exists.
2. Set `REMAND_AUDIT_SIGNING_PRIVATE_KEY` to the Ed25519 private key matching the
   pinned `remand-audit-root-2026-12` public key.
3. Keep `REMAND_AUDIT_CHECKPOINT_KEY_ID=remand-audit-root-2026-12`.
4. Use a tenant API key. The public dry-run demo key is intentionally rejected.

Run:

```bash
REMAND_REAL_API=1 \
REMAND_API_URL=https://<tu-host> \
REMAND_API_KEY=<tenant-key> \
node tests/real-api/backlog.mjs
```

The script writes `real-api-results.json` into a temporary directory and never
prints the API key or checkpoint private key.
