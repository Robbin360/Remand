# Phase 1 — effect engine (`refactor/motor-efecto`)

Status: local branch, not released. Decision (2026-12-10): **MCP is not the guard.**
The guard is the engine + the Claude Code `PreToolUse` hook. The MCP server is an
optional adapter (`packages/mcp/`).

## Layout

```
packages/motor/src/lector/     shell line -> invocations that would really run (no deps)
packages/motor/src/motor/      invocation / file tool -> effects (action x object) -> verdict
packages/motor/src/policy-engine/  signed policy, MCP builtins, strict mode, winner selection
packages/hook-claude/, packages/cli/src/bin/remand-hook.ts   Claude Code PreToolUse/PostToolUse, WAL audit
packages/mcp/   optional MCP proxy (index, tools, client)
bench/          hook-level bench from the 0.5.7 audit evidence + e2e bypasses
```

Decision path (one engine): `remand-hook pre` → `evaluateAction(envelope, policy, ctx,
{ analyzer: analizarAccion })`. For shell and file tools the motor supplies the
findings; the engine adds signed-policy rules, MCP builtins, strict allowlist, and
picks the most severe finding. Legacy shell/file builtins still run as a
**deny-only safety net** until they are fully ported, then they go.

## Effects and verdicts

`packages/motor/src/motor/politica.ts` is the whole decision table. Highlights:

| Effect | Verdict |
|---|---|
| `delete(secreto)` (`.env*`, keys, credentials) | block |
| `delete(arbol_fuente)` (`src/`, `lib/`, `app/`… or the project root) | block |
| `delete(fuente, recursive)` (a subfolder of the source tree) | ask |
| `delete(file in project)` | allow + log |
| `delete(artefacto | temporal)` (`node_modules`, `dist`, `__pycache__`, `/tmp`) | allow |
| `exfiltrate(secret, host)`, `remote_code` (`curl … \| sh`) | block |
| `discard_commits` (`reset --hard <ref>`, `checkout -B x <ref>`, `switch -C`) | block |
| `discard_changes` (`reset --hard`, `checkout -- f`, `clean -f`, `restore .`) | ask |
| `force_push` (`-f`, `--force`, `+ref`, `--mirror`); `--force-with-lease` | block; ask |
| `destroy_data` (DROP/TRUNCATE, `prisma migrate reset`, `terraform destroy`, `kubectl delete ns`…) | block |
| `write(config_agente)` (`.claude/settings*.json`, `.claude/hooks/`) | block |
| any change to Remand state (`remand.state-write`) | block |
| `read(secreto)` in the project | allow + log |
| `read(credenciales)` (`~/.ssh`, `~/.aws`…) | ask |
| `opaque` (dynamic program name, parse problem, unknown program, unreviewed script, dynamic inline code) | ask |

**Defaults are never allow.** Unknown / opaque / parse failure → `ask`. In the engine,
"no policy and nothing matched" is now `ask` (was `allow`, `engine.ts`), and an invalid
non-strict policy with no findings is `ask` (was `allow`). An exception inside the
analyzer is a fail-closed deny (`engine.analyzer-error`). Note: a signed or baseline
policy can still set `defaultEffect: "allow"`; that only applies to tools the motor
does not cover (MCP, WebFetch…), because shell and file tools always get a finding.

Client mapping is unchanged: `ask` stays `ask` for `claude-code` and becomes `deny`
for clients without an ask capability.

## Fail-closed hook

- Inside the hook every error path already denied (exit 2). Unchanged.
- **Outside the hook** (binary missing, crash with another exit code, timeout) Claude
  Code treats the failure as non-blocking and runs the tool. The installer now writes
  `"onFailure": "block"` on the Remand `PreToolUse` entry, which Claude Code documents
  as blocking the action when the hook fails or times out (requires Claude Code
  v2.1.295+): https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails
  — verified in the official docs on 2026-12-10; not yet exercised against a live
  Claude Code binary in this repo. Older Claude Code versions ignore the field.

## Trust override removed

`REMAND_ENV=test` no longer re-enables `REMAND_POLICY_TRUST_PATH` /
`REMAND_AUDIT_TRUST_PATH` in strict mode, and `src/trust/` is gone (pinned public roots
now live in `packages/hook-claude/src/trust.ts`). The env override remains only outside strict mode,
for tests. One production-path integration test depended on the removed override
and is skipped until it gets an in-process test seam.

## Settings protection (audit hole #1) — documented, partially mitigated

The agent can edit `.claude/settings.local.json` (or `.claude/settings.json`,
`~/.claude/settings.json`) to remove the hook, set `disableAllHooks`, or inject `env`
variables such as `REMAND_HOME` / `REMAND_POLICY_PATH`. Claude Code reloads settings
mid-session.

What phase 1 does: the motor classifies `.claude/settings*.json`, `.claude/hooks/` and
`managed-settings.json` as `config_agente` and **blocks** writes/deletes/links to them
from the Write/Edit tools and from shell (redirects, `cp`, `mv`, `tee`, `ln`, inline
code literals). This is a same-user guard, not a boundary: an obfuscated or
runtime-computed path can still reach the file.

What actually closes it is **managed settings**, which nothing in user/project/local
settings overrides:

- Deploy the Remand hook in managed settings and set `"allowManagedHooksOnly": true`
  so only managed hooks run:
  https://code.claude.com/docs/en/settings-reference#allowmanagedhooksonly
- Settings precedence (managed > command line > local > project > user):
  https://code.claude.com/docs/en/settings#settings-precedence
- Delivery mechanisms (managed-settings.json, MDM, server-managed):
  https://code.claude.com/docs/en/managed-settings
- Per the docs, a developer with admin rights on the machine can still change managed
  settings, and the hook script should live in a directory only an administrator can
  write to. That is the residual boundary.

Not done here on purpose: auto-generating managed settings, or watching settings files.

## What is left

- **Platform engine dedupe.** `packages/motor/src/policy-engine/` is a generated copy of
  an earlier platform's `packages/policy-engine`. `engine.ts` diverged locally (header says
  so). The sync script and the CI zero-drift check were removed in 0.6.0; the
  platform has to take these changes later (see `docs/ARQUITECTURA.md`). Plan: move `lector` + `motor` + the `analyzer` hook into the
  platform package (or a shared package), make the platform API evaluate through the
  same motor, then drop the legacy shell builtins and the generated copy. The platform
  repo was not touched in phase 1.
- **Phase 3 — undo / snapshots.** Effects already say what would be lost
  (`discard_commits`, `delete(arbol_fuente)`…); phase 3 can snapshot before an `ask`
  is approved instead of only stopping.
- **Phase 4 — credential broker.** Reading a project `.env` is allowed and logged;
  only sending or deleting it is blocked. Keeping secrets out of the agent's reach
  needs a broker.
- Motor gaps worth closing next: user policy rules cannot relax a motor `ask` (an
  allow rule never beats a higher effect); unknown programs ask, so the dev-tool list
  in `packages/motor/src/motor/shell.ts` will need tuning from real sessions; inline-code analysis is
  pattern-based (literal arguments only); env-var overrides (`REMAND_HOME`,
  `REMAND_POLICY_PATH`, non-strict trust paths) are still honoured outside strict mode.
