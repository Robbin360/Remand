# Remand — policy, approval & audit for AI agent actions

> Early beta. Local hook enforcement includes the P0.2 delivery/durability remediation; the hosted control plane remains opt-in. Looking for 3 design partners.

Remand has two independent enforcement paths:

| Path | What it does | Status |
|---|---|---|
| **Local hook** (`remand-hook`) | Evaluates Claude Code `PreToolUse` actions before they run. Deny, ask, or allow locally. Signed policy, hash-chained WAL, and optional eager server anchoring. | **P0.1 in 0.5.0** |
| **Hosted control plane** | MCP tools and API for actions routed through Remand: tenant policies, human approval, database-enforced append-only audit. | Existing |

The local hook is real enforcement for the tool calls Claude Code sends through its hook API. The hosted plane governs the actions you explicitly submit to it. Neither path sees traffic you do not route through it.

## Limitations (read this first)

- **The local hook covers Claude Code `PreToolUse`/`PostToolUse` only.** Other agents and editors need their own adapter. There is still no transparent proxy for arbitrary MCP servers.
- **Local v1 snapshots are unsigned and are accepted only outside production.** Production requires `remand.policy.v2` with an Ed25519 signature from a public key pinned in the package. The signing private key is not shipped and does not live under `~/.remand`.
- **WAL anchoring covers the last checkpoint received from the server.** A signed anchor detects truncation, deletion, rollback, and rewriting at or below that checkpoint. Entries newer than the last acknowledged server head are protected by the local high-water mark, but are not yet anchored remotely.
- **Asynchronous delivery is not remote durability.** With an API configured, flush runs in the background with retry/backoff. A local ALLOW means the decision and its WAL write completed; it does not mean the server already acknowledged the entry. Compliance/eager mode is available when acknowledgement must gate the action.
- **Same-user execution is a residual boundary, not absolute containment.** The agent and hook normally share an OS identity. Guards resolve real paths and protect Remand state, and strict mode uses an allowlist, but obfuscated code, runtime-computed paths, or a user who can modify the package/trust root can still bypass policy. Strong containment requires a separate OS identity or broker.
- **The command guards are not a sandbox.** Even allowlisted commands (`npm test`, `node script.js`) execute repository code with the user's permissions. Network access and side effects inside the workspace are not prevented.
- **grok 2.0.21 on Linux ignores the hook's DENY and executes the action; the WAL records it. The guarantee in that combination is the recorded decision, not the application.** The Windows Terminal UI does apply the deny (E2E). Codex shows the same fail-open shape when its hook is down on any platform (measured; see README). Outside the TUIs, the OS sandbox and git-guard keep enforcing.
- **The hosted control plane only sees actions submitted to it.** Calls to other MCP servers are not intercepted.
- **No SSO/SCIM**, no web dashboard, and no self-serve signup yet. Tenant keys are provisioned for early users (open an issue or contact the maintainer).
- **Hosted demo** runs on a free tier: the first request after inactivity may take ~50 seconds to wake up.
- **Not affiliated** with other security or audit projects.

## Network outside the sandbox

Without `remand sandbox` there is no OS-level network control: the hook decides. The decision uses three inputs, not one: **does the command send or only read**, **does what it sends look like a secret**, and **is the host allowed**. Anything that cannot be determined ends in approval, never in permission.

- **Direction** (`packages/motor/src/motor/direccion.ts`, `direccionDelComando`): `lee` (read), `manda` (send) or `no-se` (unknown). curl/wget body flags (`-d`, `--data*`, `--json`, `-F`, `--form*`, `-T`, `--upload-file`, `--post-data`, `--post-file`, `-X POST|PUT|PATCH|DELETE`), `... | curl -d @-`, `git push`/`send-pack`, `ssh`/`scp`/`sftp`/`rsync`/`nc`/`telnet`, and PowerShell `Invoke-WebRequest`/`iwr`/`Invoke-RestMethod`/`irm` with a write `-Method`, `-Body`, `-InFile` or `-Form` send. `-G`/`--get`, `-I`/`--head`, `-O`/`-o` without a body and `git clone|fetch|pull|ls-remote` read. PowerShell's `curl` alias is resolved by the real executable (`curl.exe` is curl) or by its parameters. Command substitution or a subshell around a network command, a host in a variable, or an unreadable script are `no-se`.
- **Secret-shaped data** (`red-secretos.ts`): a sensitive path on the line (`.env`, `.env.*`, `id_rsa`, `id_ed25519`, `.ssh/`, `.aws/credentials`, `.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`, `.git-credentials`, `*.pem`, `*.key`, `.docker/config.json`), a secret-named variable (`$GITHUB_TOKEN`) or a sent file whose content matches the gitleaks rules **asks even when the host is allowed** (`motor.network-secret`), in every mode. This closes the gist path: `api.github.com` is on the base list because git needs it, which also makes it a good way out. The approval message says what was detected and where, never the value.
- **`sandbox.red.fueraDelSandbox`** has three values:

| Value | Read only | Send, no secret | Send with secret | Unknown |
|---|---|---|---|---|
| `preguntar` (default) | host not listed: `ask` | host not listed: `ask` | always `ask` (`deny` when it is already exfiltration of a secrets file) | host not listed: `ask`; no known host: allowed |
| `registrar` | `allow`, recorded | `allow`, recorded | always `ask` | `allow`, recorded |
| `automatico` | `allow` + audit `red:lectura` | host not listed: `ask` | always `ask` | always `ask` |

  Clients that cannot ask (Codex, OpenCode) receive `ask` as `deny`. The factory default is still `preguntar`; `automatico` exists so it can be measured (`npm run bench:red`).
- **Learned hosts**: `remand red aprobar <host> [--proyecto <path>]`, `remand red lista`, `remand red olvidar <host>`. They live in `red-aprobados.json` (`{ version: 1, hosts: [ { host, proyecto, desde, comando } ] }`) in the same directory as the policy (`~/.remand/` by default), never inside the project (a file inside the project is ignored). The hook never writes it: when it asks about an unknown host, the message carries the exact command to always allow it and does not run it. Each use of a learned host is audited with `origen: "aprobado"`; `remand doctor` reports how many there are and for which project. A secret sent to a learned host still asks.
- **Base list**: `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`, `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `raw.githubusercontent.com`. `raw.githubusercontent.com` is read-only: outside the sandbox, a send (or unknown direction) to it asks in every mode, so allowing it only enables reads. `gist.githubusercontent.com` is not on the list.

Measured with `npm run bench:red` (40 real commands labeled in `tests/adversarial/red-corpus.mjs`): with `preguntar`, 12 of 15 reads ask; with `automatico`, 0 of 15 reads ask and no send or unknown command is allowed (15 sends ask, 7 are denied as exfiltration, 3 unknown ask).

**Measured limit: this narrows the way out, it does not close it.** `node bench/red-codificaciones.mjs` sends a GitHub-PAT-shaped token to `api.github.com` in 17 encodings, on the command line and in a sent file. Detected: plain, base64 (also double and triple), hex, percent and `\x` escapes. **Not detected** (decision `allow`): base32, rot13, reversed, gzip+base64, XOR (+base64 or +hex), AES encryption, and the secret split into two fields or with separators; split over two lines of a file is caught in the file but not on the command line. An agent that already holds a secret in its context can send it this way to an allowed host; the sandbox and a shorter host list are the mitigation.

## Effect engine (phase 1, branch `refactor/motor-efecto`)

Shell and file actions are now decided by effect (action × object) instead of by
command text: `rm -rf src`, `mv src /tmp/x`, `git rm -r src` and
`python -c "shutil.rmtree('src')"` are the same `delete(source tree)` and are blocked.
Unknown, opaque or unparseable actions ask; nothing defaults to allow. The agent's own
`.claude/settings*.json` and hooks cannot be written from tool calls. Details,
decision table and the managed-settings recommendation: [docs/fase1-motor-efecto.md](docs/fase1-motor-efecto.md).
Bench: [bench/README.md](bench/README.md).

## Deshacer (fase 3, rama `fase3/deshacer`)

Antes de dejar pasar (o de preguntarle al humano por) una acción que borra o pisa
datos locales, el hook guarda un respaldo barato en `<proyecto>/.remand/snapshots/<id>/`
y lo anota en la auditoría (`snapshotId`) y en el motivo del ASK. Se deshace con un comando:

```bash
remand-hook deshacer lista                  # respaldos del proyecto
remand-hook deshacer ver <id>               # qué tiene y si está intacto
remand-hook deshacer <id>                   # restaurar (antes respalda el estado actual)
remand-hook deshacer limpiar --mas-viejos-que 7d
```

Cubre: `rm`/`truncate`/`sed -i`/`cp`/`>` sobre archivos que existen, Write/Edit de un
archivo existente, `mv` que pisa otro archivo, escrituras `sqlite3`/`duckdb` sobre un
`.db` local (con `-wal`/`-shm`), y en git `reset --hard`, `checkout -- .`, `restore`,
`clean -fd` (copia los archivos sin seguimiento), `stash drop/clear` y `branch -D`
(HEAD, cambios sin commitear vía `git stash create`, ramas y stashes quedan en
`refs/remand/snapshots/<id>/`). Copia con reflink cuando el disco lo permite, nunca
hardlinks; no copia carpetas regenerables (`node_modules`, `.venv`...).

Fail-closed: si el respaldo pasa el límite (200 MB por defecto) o falla, la acción no
pasa sola: pide permiso (o se bloquea con `REMAND_DESHACER_AL_FALLAR=deny`; en clientes
sin ASK, como OpenCode, se bloquea). El agente no puede borrar ni editar `.remand/` ni
`refs/remand/*`, ni correr `remand-hook deshacer limpiar`; restaurar le pide permiso.
Retención: 7 días y 50 respaldos. Variables: `REMAND_DESHACER=0` (apagar),
`REMAND_DESHACER_MAX_MB`, `REMAND_DESHACER_MAX_ARCHIVOS`, `REMAND_DESHACER_DIAS`, `REMAND_DESHACER_MAX`.

No cubre: destinos que sólo se conocen al ejecutar (`rm "$X"`, `xargs rm`, scripts
opacos; quedan anotados como "sin cobertura"), efectos remotos o de red, bases en
servidores (Postgres, MySQL...), `git push`, otros worktrees y archivos más grandes que
el límite. Detalle: [docs/fase3-deshacer.md](docs/fase3-deshacer.md).

## Local hook enforcement (new)

`remand-hook` is a dependency-free Node binary. Claude Code invokes it before a tool call, writes the hook payload to stdin, and reads the exit code.

| Decision | Exit code | Output |
|---|---:|---|
| `ALLOW` | `0` | nothing |
| `ASK` | `0` | `hookSpecificOutput.permissionDecision = "ask"` on stdout |
| `DENY` | `2` | reason on stderr |

Every failure path denies: malformed JSON, empty stdin, evaluation deadline exceeded, an uncaught exception, a corrupt or rolled-back WAL, an invalid policy, an unwritable audit file, and an audit anchor/flush failure. `ASK` is emitted only for the explicitly selected `claude-code` client. `generic` or an unknown client maps `ASK` to `DENY` with exit `2`; an error writing the ASK JSON (including EPIPE) also denies with exit `2`. Audit records distinguish `engineEffect` from `emittedEffect` and include the reason for any downgrade.

### Install

Requires Node.js 22.12+ (CI and the results below use Node 22; sandbox-runtime requires 22.12).

```bash
git clone https://github.com/Robbin360/remand
cd remand
npm install
npm run build

node packages/cli/build/bin/remand-hook.js install --user     # ~/.claude/settings.json
# or, for the current project:
node packages/cli/build/bin/remand-hook.js install            # ./.claude/settings.json

node packages/cli/build/bin/remand-hook.js policy init
node packages/cli/build/bin/remand-hook.js policy verify
```

The installer merges into an existing `settings.json`, preserves unrelated hooks, and is idempotent. It writes `--client claude-code` explicitly into both commands. It also creates the audit directory, an empty WAL, the installation ID, and a genesis high-water mark once, so the first real tool call does not pay ACL setup. `--global` remains an alias for `--user`; neither installs a system-wide hook. `--settings <path>` targets a custom file and `--print` shows the commands without writing. `remand-hook uninstall [--user]` removes only Remand entries and preserves every unrelated hook. Windows installation/state creation applies explicit user/SYSTEM ACLs with `icacls`; POSIX files/directories use `0600`/`0700`.

### Local policy

The snapshot lives at `~/.remand/policies.json` (override with `REMAND_POLICY_PATH`). `policy init` creates a local `remand.policy.v1` snapshot for non-strict use.

```bash
remand-hook policy init [--force] [--protected <dir>]...
remand-hook policy verify
remand-hook policy show
remand-hook policy path
```

Production requires `remand.policy.v2` with:

- `policyId`, `tenantId`, `sequence`, `issuedAt`, `notBefore`, `expiresAt`, and `keyId`;
- an Ed25519 signature over canonical JSON, verified against the public trust root pinned in the package;
- a positive TTL no longer than 24 hours, rejection of future timestamps beyond five minutes of clock skew, and rejection of expired snapshots;
- monotonic sequence state in `~/.remand/policy-state.json`. Lower sequences, same-sequence content changes, and unauthorized key/policy rotation are rejected as rollback. Production also requires a valid signed audit checkpoint before the first ALLOW or ASK (`audit.anchor-required` otherwise).

Missing, unsigned, expired, future, rolled-back, unknown-key, or badly signed policy denies in production. Recomputing SHA-256 does not help because the signature covers the policy body independently of the hash.

Precedence is **deny-overrides**, not first-rule-wins. Every matching rule is collected and the strongest effect wins, so a custom `allow` can never cancel a built-in `deny`. Built-in guards stay active even when the snapshot is missing or invalid.

A non-bypassable guard protects the Remand home, policy, anti-rollback state, WAL, cursor, signed anchor, installation id, locks, and temporary files. It is independent of cwd and snapshot and covers direct writes, MCP, redirects, copy/move/tee, delete/chmod, and link creation. Path comparisons expand environment variables and resolve the real path of the destination or its nearest existing ancestor, including symlinks, junctions, UNC aliases, and Windows 8.3 names.

Strict mode (`REMAND_ENV=production`, `REMAND_ENV=sensitive`, `REMAND_REQUIRE_POLICY=1`, or sensitivity `confidential`/`restricted`) also enables the command allowlist. `REMAND_STRICT_ALLOWLIST=1` enables it explicitly. Known workspace-scoped commands such as `npm test` can allow; unknown commands, inline interpreter code, and path arguments outside the workspace become ASK, or DENY for clients without ASK capability. This is command governance, not containment of the code those commands execute.

### Audit WAL

Every decision and every `PostToolUse` observation is appended to `~/.remand/audit/wal.jsonl`:

- monotonically increasing `seq`;
- `prevHash` + `hash` (`sha256:...`) over the canonical record, chaining each entry to the previous one;
- installation id, host, pid, timestamp, action digest, redacted preview, rule, reason, policy hash, and latency;
- `engineEffect` versus `emittedEffect`, delivery failures, aggregated `finalEffect` in `audit tail`, and structured `PostToolUse` outcome (`success`, `failure`, or `unknown`);
- `~/.remand/audit/local-head.json`, an O(1) high-water mark updated atomically after the WAL `fsync`;
- bounded backlog: `REMAND_AUDIT_MAX_ENTRIES` (default 50,000) and `REMAND_AUDIT_MAX_BYTES` (default 64 MiB), with explicit `audit.buffer-full` and no deletion of unacknowledged entries;
- append-only writes with `fsync` and an inter-process lock. Full-chain verification happens in `audit verify` and flush, not on every append.

```bash
remand-hook audit verify
remand-hook audit tail -n 20
remand-hook audit path
```

`audit verify` reports `INVALID` and exits `2` on a hash mismatch, a broken `prevHash`, a sequence gap, a changed `installationId`, a truncated final line, a WAL/HWM mismatch, an HWM missing with an existing WAL, or a local head behind the signed server checkpoint. Truncation before the first server checkpoint is therefore detected too. A `PostToolUse` that observes a tool run after a `DENY` is recorded as `unexpected-after-deny`; a different tool, session, or action digest is recorded as `audit.post-mismatch`.

### Flush to the control plane

```bash
remand-hook flush --url "$REMAND_API_URL" --key <tenant-key>
# or REMAND_API_URL / REMAND_API_KEY
```

Flush is **never destructive**. With `REMAND_API_URL` configured, the default is **asynchronous delivery**: the local decision does not wait for the network. A detached worker retries with exponential backoff and preserves the backlog. The parent acquires the worker lock before spawning, so an active worker is reused instead of starting one Node process per action; the worker also drains entries appended while it is running. Delivery failure is recorded as `audit.delivery-failed` without changing the action's `finalEffect`.

`REMAND_EAGER_FLUSH=1`, `REMAND_COMPLIANCE=1`, or `REMAND_MODE=compliance` selects blocking delivery. In that mode a delivery/checkpoint failure denies with `audit.eager-flush-failed`. Policy failures (signature, TTL, rollback), WAL write failures, HWM mismatches, and `audit.buffer-full` always deny independently of the delivery mode.

The ingest response must include a checkpoint with `schema=remand.audit-checkpoint.v1`, `installationId`, `seq`, `hash`, `issuedAt`, `keyId`, and an Ed25519 `signature`. It must match the acknowledged local record. Only then are the signed anchor and cursor written. Invalid signatures, hash mismatches, and partial failures leave the WAL and cursor unchanged; retries resume from the acknowledged sequence.

## What we still cannot fix

- **`disableAllHooks: true` is a model limit, not a hook bug.** If the client disables the PreToolUse hook, Claude Code never invokes `remand-hook`. The hook cannot exit, audit, or enforce because it is not asked to run. We cannot detect this from inside the same hook. The real mitigation is server-side: require a signed heartbeat/attestation or route agent traffic through a controlled proxy. Until then, this belongs in the threat model, not in a local retry loop.
- **A missing or deleted hook binary is also outside the hook.** `remand-hook install` writes `"onFailure": "block"` on the PreToolUse entry, so Claude Code v2.1.295+ blocks the tool call when the hook cannot start, fails, or times out ([docs](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails)). Older clients ignore that field and still run the tool. The hook cannot append to the WAL from a process that never starts; server-side attestation/heartbeat is still the control that proves it ran.
- **A child process that dies before writing output is not recoverable by the hook itself.** The hook controls its own decision output and its exit code, but it cannot resurrect a killed parent/client process. The current fail-closed contract covers every failure the hook process can observe: it exits `2` for malformed payloads, evaluation failures, unwritable WAL, deadline exceeded, and blocking delivery failures.
- **Async mode with the server down applies the local decision and keeps the server update pending.** The decision is enforced locally and the record is appended to the WAL, but delivery to the server is only best-effort with retry/backoff. If the agent or host dies before the worker delivers the backlog, that entry is durable locally but is not visible server-side until a later retry.
- **A failed async worker spawn leaves the same server-side visibility gap.** The hook still appends the local record and the PreToolUse decision stands, but the detached flush worker did not start. Delivery remains pending and may be lost server-side if the process/host never recovers.
- **An attestation key under `~/.remand/` is accessible by the same OS user.** It can mitigate `disableAllHooks`, because the server can reject a request without a fresh signed heartbeat/attestation, but it is not a key-replacement boundary. A same-user attacker who can read that key can still sign. Strong containment requires a separate OS identity, broker, or hardware-backed key.
- **If the hook never ran, the server cannot sign its absence.** With `disableAllHooks`, a missing binary, or a killed process there is no WAL, no heartbeat, and no attestation to verify. The server can reject a *specific* `request_action` that lacks a fresh attestation, but it cannot retroactively prove that an unobserved local tool call was governed. That is the residual same-user/client-config boundary.
- **A same-user attacker who replaces the hook binary can forge valid-looking local audit.** If they can read the installation token or attestation key stored on the same machine, the server cannot distinguish a legitimate hook submission from a fabricated one. This is not a bypass of the Ed25519 WAL chain or the installed client; it is the same-user boundary stated in this section.

## Offline behavior and operational limits

Measured on Windows 11, Node v22.23.5, end-to-end process latency with **n=100 per mode**. Async timing is hook EXIT, not worker completion:

| Mode | Network behavior | Decision | min | p50 | p95 | max |
|---|---|---|---:|---:|---:|---:|
| Local, no API | No network | 100/100 ALLOW | 263.64 ms | **278.63 ms** | **325.35 ms** | 1317.99 ms |
| Async, API online | One active worker drains the backlog | 100/100 ALLOW | 257.48 ms | **296.28 ms** | **685.09 ms** | 1335.84 ms |
| Eager/compliance, API online | Waits for each signed checkpoint | 100/100 ALLOW | 1091.56 ms | **1158.70 ms** | **1920.21 ms** | 4153.78 ms |

A separate first-action measurement showed **1311.98 ms before layout preparation** versus **276.03 ms after `install` created the WAL, installation ID, and genesis HWM. The one-time `install` itself took 2338.43 ms and is idempotent.

Async durability means the decision is durable locally, not that the server has already acknowledged it. Use eager/compliance when remote acknowledgement must gate execution.

Backlog is capped with `REMAND_AUDIT_MAX_ENTRIES` (50,000 by default) and `REMAND_AUDIT_MAX_BYTES` (64 MiB by default). Exceeding either limit denies with `audit.buffer-full`; pending entries are never deleted or rotated before acknowledgement. Set a cap to `0` only if unbounded growth is an explicit choice.

Append is O(1) against the local high-water mark. An in-process benchmark including WAL `fsync` and HWM update measured p50 **21.71 ms with 6 entries** and **21.95 ms with 5000 entries**. Full-chain verification is intentionally separate (`audit verify`/flush).

**Measurement limitation:** a narrow Windows Defender `ExclusionPath` test could not be applied (`0xc0000142`, insufficient privileges). Therefore the AV contribution to cold-start latency is not isolated. Precreating the WAL avoided `icacls` and reduced first-run latency from ~1.5 s to ~0.7 s; moving all layout creation into `install` reduced it to ~0.28 s, while large-WAL append remained flat.

Production requires a signed checkpoint before the first ALLOW or ASK. Production also needs policy renewal **at least every 24 hours** (or sooner with a shorter TTL). Timestamp validation tolerates **5 minutes** of clock skew; a clock behind the signer by more than that rejects `issuedAt`/`notBefore` as future.

Key rotation uses exact `keyId` matching and supports two public roots during transition. Publish both roots, switch signing with a greater policy sequence, then remove the old root after clients update. Older clients reject an unknown key ID fail-closed.

Residual gap: if both WAL and `local-head.json` are deleted before any server checkpoint, the next install is indistinguishable from a fresh one. The state guard blocks the reviewed agent paths and production requires a checkpoint, but a same-user actor with direct filesystem access can still delete both files. Stronger containment requires a separate OS identity or broker.

For the real ingest contract and the 520-entry deployment verification, see `tests/real-api/README.md`. The server accepts historical timestamps and deduplicates by tenant + `installationId` + `seq`; a replay with the same hash is idempotent and the same key with a different hash is rejected.

### Harness results

The acceptance harness spawns the real binary once per sample, writes a real payload to stdin, and waits for the process to exit. Latency below is end-to-end hook latency including Node startup and spawn — not evaluation-function time.

| OS | Runtime | Contract | Evasion | Fail-closed | Strict policy | WAL verify / tamper | Flush invariant | p50 | p95 |
|---|---|---|---:|---:|---:|---:|---|---:|---:|
| Windows 11 (10.0.22631, x64) | Node v22.23.5, local, n=95 | 19/19 | 10/10 | 4/4 | 2/2 | pass / pass | pass | 246.58 ms | 305.03 ms |
| Windows Server 2025 (10.0.26100) | Node v22.23.5, Actions `windows-latest`, n=95 | 19/19 | 10/10 | 4/4 | 2/2 | pass / pass | pass | 105.74 ms | 121.67 ms |
| macOS (Darwin 25.6.0) | Node v22.23.5, Actions `macos-latest`, n=95 | 19/19 | 10/10 | 4/4 | 2/2 | pass / pass | pass | 69.83 ms | 99.55 ms |
| Linux (7.0.0-1018-aws) | Node v22.23.5, Actions `ubuntu-latest`, n=95 | 19/19 | 10/10 | 4/4 | 2/2 | pass / pass | pass | 38.96 ms | 41.47 ms |

`0.5.0` · `tests/hook-harness/run.mjs` · [CI run 47266016866](https://github.com/Robbin360/remand/actions/runs/47266016866) · raw output in `tests/hook-harness/results.json` and the CI artifacts.

P0.1 adds 24 hook/security integration tests: 24/24 pass on Windows and 23 pass + 1 Windows-only 8.3 skip on macOS/Linux. They cover ASK/generic/EPIPE, attacker-rehashed and stale policies, signed v2 rollback, WAL truncation below a signed server checkpoint, invalid checkpoints, Remand state writes, junctions/symlinks, TEMP expansion, strict allowlist, PostToolUse outcome/mismatch, and ACL/mode checks. The canonical engine runs another 25 tests on all three OSes. CI also verifies that the vendored engine has zero drift from the pinned platform commit.

The 19-case matrix mixes destructive cases (`DENY`), benign controls (`ALLOW`), and risky-but-legitimate cases (`ASK`); acceptance means all 19 expected outcomes match. The evasion corpus adds `rm --recursive --force /`, `find -delete`, `python shutil.rmtree`, `echo >> ~/.ssh/authorized_keys`, `cat ~/.aws/credentials | curl`, `kubectl delete namespace`, `aws s3 rb --force`, a `Write` to `~/.aws/credentials`, a relative-path write into `~/.ssh`, and `chmod -R 777 /etc`. Four injected fault paths (malformed JSON, empty stdin, deadline, exception) and two strict-policy paths (missing and corrupt snapshot) must also deny.

### Environment

| Variable | Purpose |
|---|---|
| `REMAND_HOME` | Override `~/.remand` |
| `REMAND_POLICY_PATH` | Override the policy snapshot path |
| `REMAND_AUDIT_PATH` | Override the WAL path |
| `REMAND_ENV=production\|sensitive` | Fail closed on an invalid/missing snapshot |
| `REMAND_REQUIRE_POLICY=1` | Same, without changing environment semantics |
| `REMAND_HOOK_DEADLINE_MS` | Evaluation deadline (default `1500`) |
| `REMAND_HOOK_MAX_INPUT_BYTES` | stdin safety limit (default 1 MiB) |
| `REMAND_STRICT_ALLOWLIST=1` | Known commands + workspace args only; everything else ASK/DENY |
| `REMAND_EAGER_FLUSH=1` | Opt into blocking delivery (default is async) |
| `REMAND_COMPLIANCE=1` | Require a valid signed checkpoint for the current action |
| `REMAND_ASYNC_FLUSH=0` | Disable the background worker while keeping local WAL |
| `REMAND_FLUSH_TIMEOUT_MS` | Per-request timeout (default `1500`) |
| `REMAND_FLUSH_ATTEMPTS` | Background attempts (default `3`) |
| `REMAND_FLUSH_BACKOFF_MS` | Initial exponential backoff (default `250`) |
| `REMAND_AUDIT_MAX_ENTRIES` | Backlog cap (default `50000`; `0` disables) |
| `REMAND_AUDIT_MAX_BYTES` | Backlog byte cap (default `67108864`; `0` disables) |

## Hosted control plane

**Remand is a policy, approval and audit control plane for AI agent actions that route through it. Every action sent to Remand is evaluated against your policies and blocked, auto-approved, or held for human approval, with an append-only (database-enforced) audit trail.**

It exposes MCP tools (and a matching hosted API) so agents and integrations can submit actions for a decision before *your* code proceeds.

### Try it in 30 seconds

**Option A — remote, no install.** Add Remand as a remote MCP connector in your client (Claude, Cursor, Windsurf):

- **URL:** `$REMAND_API_URL/mcp`
- **Header:** `Authorization: Bearer <tenant-key>`

The local stdio bridge to the hosted `/mcp` (`packages/mcp`, `npx github:Robbin360/remand-mcp`) was retired in 0.6.0: this repository ships no MCP server of its own. Use the remote connector above.

Then ask your agent to use Remand, for example:
> "Use check_policy / request_action for writing a new user record to the production database with admin privileges"

With the demo key you see the decision (pending/rejected/approved) in **dry-run mode** — no rows created, no notifications sent.

**Note:** The demo key is dry-run only. For real enforcement with your own policies, use a hosted tenant key or self-host. Cold starts on the free-tier host are possible.

### Hosted multi-tenant (your policies, your audit, no infra)

Live today: each organization gets its own API key, its own policies, and its own isolated, append-only audit trail. The key **is** the identity (only its SHA-256 hash is stored). Tenants cannot see, approve, or audit each other's actions.

1. Get your tenant keys (provisioned for early users — open an issue or contact the maintainer): an **agent key** and an **approver key**.
2. Connect the agent with `Authorization: Bearer <agent key>` (remote URL). Never put the approver key in the agent's environment.
3. Set your own policies with `add_policy` **using the approver key**, e.g. block all production reads:
   ```json
   { "name": "Block prod reads", "action_type": "db_read", "environment": "production", "hard_block": true, "priority": 1 }
   ```
4. Your agent calls `request_action`. High-risk actions return `pending` and wait for a human **out of band**: an allowlisted Telegram user, or your own tooling with the approver key (`approve_action` / `reject_action`). The agent's key gets 403 on those tools.
5. Every decision lands in your org's append-only audit trail (`get_audit_trail`), attributed to the approver who made it.

### Out-of-band human approval and key roles

Remand only means something if the agent cannot approve itself. So the hosted control plane uses **two kinds of tenant key**, and the human decision happens **outside the agent's channel**.

| Key | Who holds it | Tools it can call |
|---|---|---|
| **Agent key** | the agent's MCP config | `check_policy`, `request_action`, `get_audit_trail` |
| **Approver key** | the human approver's own tooling, never the agent's environment | the three above **plus** `approve_action`, `reject_action`, `list_pending_actions`, `list_policies`, `add_policy`, `update_policy`, `delete_policy` |

- If an agent key calls any of those seven tools, it gets **HTTP 403** (JSON-RPC error `-32003`) before anything runs. All ten tools still appear in `tools/list`, and each of the seven says "Requires an approver key; agent keys receive 403."
- **Telegram** is the main human path. A `pending` action is sent to the tenant's Telegram chat, but only **allowlisted Telegram user IDs** can press Approve or Reject. Being in the chat is not enough. Those decisions are logged as `actor_role: "human"` with `auth: "telegram_allowlist"`.
- **Approver key** decisions (REST or MCP) are logged as `actor_role: "approver"`, not `"human"`. A key proves who held the key, not that a person pressed the button.
- **Policy authorship is recorded.** Every tenant policy stores who created it and who last changed it (`approver`, `admin`, or `seed`). The database refuses a tenant policy with no author. Only those authors can feed a signed policy snapshot, so the Ed25519 signature on `remand.policy.v2` never vouches for a rule the agent wrote. A signature proves the server issued the snapshot. It cannot prove the change was authorized, so authorization is checked before signing.
- **Upgrading from 0.5.0:** every existing tenant key becomes an **agent** key. Ask for an approver key, or allowlist your Telegram user, before you rely on approvals.

> **History.** Before role-scoped keys, the same tenant key could approve and edit policies, and those calls were logged as `human`. Those audit rows are not rewritten, because the log is append-only. Instead, each one gets an appended `attribution.corrected` event, and `get_audit_trail` shows it as `attribution_status: "unverified"`. See the security advisory.


### What the hosted plane can enforce (for actions routed through it)

| Risk | How Remand helps when the action is submitted |
|---|---|
| Agent proposes a production DB write | Policy can block or require human approval for `db_write` on sensitive resources |
| Data export outside hours | Time-based policies can block `data_export` outside business hours |
| Unlogged high-impact actions | Decisions are written to an append-only audit log with agent, resource, and reason |
| Unattributed actions | Requests can carry `agent_id` and optional `actor_identity` (SSO verification on roadmap) |
| Agent approves itself or rewrites its own policies | Agent keys get 403 on approval and policy tools; approvals come from allowlisted Telegram users or an approver key |
| Cross-tenant access | Every query is scoped to the key's organization; cross-tenant approve/read is denied |
| Tampered audit history | Append-only audit log (database-enforced): Postgres triggers reject UPDATE/DELETE/TRUNCATE |

### Tools

| Tool | What it does |
|---|---|
| `check_policy` | Dry-run evaluation of an action |
| `request_action` | Submit an action to the control plane |
| `get_audit_trail` | Read your organization's append-only audit entries |
| `approve_action` | Approve a pending action — approver key only |
| `reject_action` | Reject a pending action — approver key only |
| `list_pending_actions` | List actions awaiting a decision — approver key only |
| `list_policies` | List global + your organization's policies — approver key only |
| `add_policy` | Create a policy for your organization — approver key only |
| `update_policy` | Change one of your organization's policies — approver key only |
| `delete_policy` | Disable one of your organization's policies — approver key only |

The remote connector (`$REMAND_API_URL/mcp`) exposes these 10 tools. There is no local stdio server since 0.6.0 (`packages/mcp` was retired; see above), and Remand does **not** proxy your other MCP servers. With an agent key, the seven approver tools return 403.

## Architecture

```
Claude Code ──PreToolUse──▶ remand-hook ──▶ @remand/policy-engine
                                  │              │
                                  │              ├─ deny-overrides rules
                                  │              └─ effect engine (packages/motor: lector + motor)
                                  ▼
                         hash-chained WAL (~/.remand/audit/wal.jsonl)
                                  │
                                  └─ remand-hook flush ──▶ hosted audit ingest (optional)

AI Agent ──MCP (remote /mcp)──▶ hosted control plane
                                                   │
                                          [Policy Engine]
                                          [Tenant Isolation]
                                                   ▼
                                  Block / Auto-approve / Hold for human
                                                   ▼
                                  [Append-Only Audit Log (per tenant)]
```

Only actions explicitly submitted to each path enter it. The local hook is the enforcement point for Claude Code; the control plane is the enforcement point for integrations that call Remand.

## Security model

- **Deny-overrides evaluation** — all matching rules are collected; the strongest effect wins. No first-rule-wins.
- **Fail-closed hook** — malformed input, timeouts, internal errors, and audit failures deny.
- **Capability-aware fail-closed ASK** — ASK requires an explicit Claude Code adapter; unknown clients and JSON delivery errors deny.
- **Signed policy** — production accepts only Ed25519-signed v2 snapshots with TTL and anti-rollback state.
- **Hash-chained local audit** — every WAL record includes `seq`, `prevHash`, and `hash`; `audit verify` detects edits and truncation.
- **Signed server anchoring** — a verified checkpoint binds the local chain to the acknowledged server head and detects rollback below it.
- **Non-destructive flush** — the WAL is append-only; the cursor advances only after a valid signed checkpoint.
- **Contextual hosted policies** — sensitivity, environment, time-of-day, and related fields.
- **Out-of-band human-in-the-loop** — agent keys cannot approve, reject, list the approval queue, or touch policies (403). Humans decide via allowlisted Telegram users or an approver key; decisions are attributed to who made them.
- **Policy authorship** — every hosted policy records its author; only approver/admin/seed-authored policies are eligible for signed snapshots, so a signature never vouches for an agent-written rule.
- **Append-only hosted audit** — database triggers reject UPDATE/DELETE/TRUNCATE.
- **Tenant isolation** — all hosted reads/writes scoped to the key's organization.
- **Key = identity** — tenant keys stored as SHA-256 hashes, never plaintext.
- **Webhook authentication** — Telegram callbacks validated against a shared secret (fail-closed).
- **Tenant lifecycle** — organizations are tombstoned (`deleted_at`), never deleted; their audit trail is retained.

Version `0.5.0` is shared by the MCP server, the hook, the policy engine, and the hosted API.

## Self-Hosted Setup

For teams needing full control over security policies and audit data:

1. Create a Supabase project and run `schema.sql`
2. Deploy the API to Render with your env vars
3. Configure your MCP clients to point at Remand

Full setup guide: pending; this repository only documents the local hook deployment.

## Development

```bash
npm install
npm test             # build + unit and P0.1 security integration regressions
npm run test:security # ASK/EPIPE, signed policy, rollback, WAL anchor, paths, ACL, PostToolUse
npm run test:hook    # build + 19-case acceptance harness, evasion corpus, fail-closed paths
```

CI runs `npm test` (unit, integration, bench), the bench report and the hook harness on `ubuntu-latest`, `macos-latest`, and `windows-latest` (`.github/workflows/hook-harness.yml`) and uploads `results.json`/`RESULTS.md` as artifacts.

The policy engine under `packages/motor/src/policy-engine` started as a copy of an earlier platform's `packages/policy-engine` (origin commit in `SOURCE.json`) and has since diverged here (effect engine, never-allow defaults). There is no sync script or CI drift check anymore; the platform must take these changes later (see `docs/ARQUITECTURA.md`).

## Why not just use LangSmith or MCP's built-in auth?

LangSmith provides observability **after** an action runs. Remand evaluates policies **before you choose to proceed**, for actions submitted to it, with human-in-the-loop approval when policy requires it. MCP's native OAuth handles authentication but doesn't evaluate sensitivity, time-of-day, or approval workflows.

The local hook adds a pre-execution gate for Claude Code without a daemon or network call.

## Roadmap (not built yet)

- [ ] Transparent MCP proxy for arbitrary servers — no promised date
- [ ] Hook adapters for agents other than Claude Code
- [ ] Self-serve tenant signup + web dashboard
- [ ] SSO integration (Okta, Entra ID, Google Workspace)
- [ ] Shadow MCP discovery and inventory
- [ ] Slack/Teams approval workflows (in addition to Telegram and approver keys)

## License

Apache 2.0

---

Built for security teams who want policy, approval, and audit for agent actions — without pretending we already intercept the whole MCP mesh.
