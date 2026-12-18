# Auditoría de honestidad de tests, CI y documentación (2026-12-18)

Auditoría de la preparación para publicación: mapa de skips, visibilidad en CI,
límites medidos y tabla de afirmaciones contra tests. Los números de línea de la
sección 1 corresponden a `main` en `6fd1e41`, salvo la fila 9, actualizada en
`e144739`; los de la sección 2 son los que tenía la tabla al redactarse y no se
re-verificaron en esta pasada.

## 1. Mapa de skips

Convención:

- **Por diseño**: el skip cubre una diferencia de plataforma de la matriz; otra pierna
  de CI o una prueba dedicada cubre ese comportamiento. No se imprime aviso.
- **Brecha**: el skip depende del entorno y puede ocurrir en CI, dejando una capa sin
  probar en un job verde. Estas se hacen visibles en el resumen del step (tarea 2).

La tabla tiene **17 filas**: 16 skips declarados en tests más el `|| true` del sysctl
de CI. No se cuentan los `t.skip` internos que saltan un caso dentro de un test ya
iniciado (`tests/integration/security.test.mjs:361,377`; `tests/unit/deshacer.test.mjs:146`).

| # | Archivo | Línea | Condición del skip | ¿Ocurre en CI? | Tipo |
|---|---|---|---|---|---|
| 1 | tests/unit/sandbox-politica.test.mjs | 315 | `process.platform === 'win32'` (`citarWindows` se prueba en la suite de Windows) | sí, pierna Windows | por diseño |
| 2 | tests/unit/boveda-almacen.test.mjs | 77 | `!posix` (permisos de archivo) | sí, pierna Windows | por diseño |
| 3 | tests/unit/boveda-almacen.test.mjs | 205 | `!posix` (auto + D-Bus) | sí, pierna Windows | por diseño |
| 4 | tests/unit/boveda-almacen.test.mjs | 220 | `!posix \|\| platform !== 'linux'` (secret-tool falso) | sí, macOS/Windows | por diseño |
| 5 | tests/integration/security.test.mjs | 371 | `platform !== 'win32'` (alias 8.3 de Windows) | sí, ubuntu/macos | por diseño |
| 6 | tests/integration/sandbox.test.mjs | 257 | `platform !== 'linux'` (`REMAND_BWRAP` sólo Linux) | sí, macOS/Windows | por diseño |
| 7 | tests/integration/git-guard.test.mjs | 212 | `platform !== 'linux'` (pty con `script(1)`) | sí, macOS/Windows | por diseño |
| 8 | tests/integration/sandbox-windows.test.mjs | 32–38 | `platform !== 'win32'` **y** `verificar != 0` | la primera parte sí (por diseño); la segunda es brecha con aviso (`sandbox-windows.test.mjs:41`) | mixto |
| 9 | tests/integration/boveda-llavero-real.test.mjs | 40–42 | llavero no disponible, **sólo sin** `REMAND_TEST_LLAVERO_REAL=1`; con la variable el test corre y falla en `assert.fail` (líneas 46 y 70) | sí, en el paso `npm test` de Linux (sin D-Bus y sin variable) | por diseño (corregido en `e144739`): el skip ya no oculta el fallo cuando se pide el llavero real |
| 10 | tests/integration/sandbox.test.mjs | 65–85 | en Linux, `verificar` falla **o** el lanzamiento real de bwrap falla (userns restringido) | **sí** en ubuntu: las deps se instalan en `ci.yml:45–50` (`ripgrep socat bubblewrap` en la línea 49), pero el runner ejecuta el job dentro de un userns restringido y bwrap falla al lanzar (`apply-seccomp ... setgroups`, medido) | brecha → aviso (`aviso-ci.mjs`) |
| 11 | tests/integration/sandbox.test.mjs | 138–144 | además del MOTIVO, sin red hacia `registry.npmjs.org` | posible (red del runner) | brecha menor → aviso (línea 142) |
| 12 | tests/integration/sandbox-boveda-run.test.mjs | 33–42 | `verificar` falla **o** el lanzamiento real falla | **sí** en ubuntu (misma causa que 10) | brecha → aviso (línea 42) |
| 13 | tests/integration/boveda-sandbox-llavero.test.mjs | 39–68 | llavero del sistema no disponible, no responde (probe `pruebaLlavero`), `verificar` falla **o** el lanzamiento real falla | **sí**: el Credential Manager del runner de Windows tardó >20 s y no respondía (medido en run 50223093301); en ubuntu, userns restringido | brecha → aviso (línea 68) |
| 14 | tests/e2e/codex-sandbox-real.test.mjs | 36–45 | falta CODEX_BIN, `verificar` falla o el lanzamiento de bwrap falla (`apply-seccomp ... Permission denied`, medido en run 50219120298) | **sí** en ubuntu | brecha → aviso (línea 45) |
| 15 | tests/e2e/codex-real.test.mjs | 18 | falta CODEX_BIN | improbable: el paso de instalación del job E2E es fail-fast (`set -euo` + `codex --version`) | red de seguridad → aviso en CI |
| 16 | tests/e2e/cursor-real.test.mjs | 17 | falta GROK_BIN | improbable (instalación fail-fast + `grok version`) | red de seguridad → aviso en CI |
| 17 | .github/workflows/ci.yml | 50 | sysctl con `\|\| true` (mismo patrón en `publish.yml:60`) | medido: en los runners ubuntu de GitHub Actions el job vive dentro de un user namespace restringido y bwrap falla con `apply-seccomp ... setgroups ... Permission denied` aun con el sysctl; el gate de lanzamiento (fila 10) salta con aviso | sí | brecha → aviso visible |

Notas:

- El aviso de las filas 8 y 10–16 se escribe en `$GITHUB_STEP_SUMMARY` cuando
  `GITHUB_ACTIONS` está definido (helper `tests/helpers/aviso-ci.mjs`), para que un job
  verde no pueda ocultar una capa entera sin probar.
- Durante el diagnóstico de esta auditoría existió un paso temporal que publicaba el log
  de fallo en las ramas `ci-diagnostico/fallo-*` (los logs del runner no son públicos sin
  sesión). Cumplió su función (filas 10, 12, 13, 14 y el lock de la bóveda) y se retiró;
  las ramas desechables pueden borrarse desde la UI de GitHub.
- La fila 9 quedó corregida en `e144739`: el skip sólo aplica sin
  `REMAND_TEST_LLAVERO_REAL=1`; con la variable el test corre y falla en el
  `assert.fail` del cuerpo (medido: llavero inaccesible + variable → `# fail 2`;
  llavero disponible + variable → `# pass 2`; sin variable → `# skipped 2`).
- Las filas 10–14 usan el aviso visible (`aviso-ci.mjs`), que sí se escribe aunque el
  test se salte.

## 2. Afirmaciones de seguridad contra tests

Convención: **HUÉRFANA** = la afirmación aparece en README.md o docs/ pero ningún test
la verifica. Las líneas son de los archivos citados.

| # | Fuente (línea) | Afirmación | Test que la verifica | Estado |
|---|---|---|---|---|
| 1 | README.md 60, 86–93 | El hook decide por efecto: `rm -rf src`, exfiltración de secretos, force-push y escritura sobre la config del agente se bloquean | tests/unit/motor.test.mjs:50,65,84,91; bench/bench.test.mjs:13–27; tests/integration/security.test.mjs:331 | verificada |
| 2 | README.md 61 | El SO impide leer `~/.ssh`, escribir fuera del proyecto y hablar con hosts no permitidos aunque el hook falle | tests/integration/sandbox.test.mjs:74,84,93,112; sandbox-windows.test.mjs:48,57,65; e2e/codex-sandbox-real.test.mjs:107 | verificada (con gate de skips visible, filas 10–14) |
| 3 | README.md 62 | Los secretos del `.env` quedan como `remand://` y sólo se inyectan en el proceso que los necesita (`remand run`) | tests/integration/sandbox-boveda-run.test.mjs:41–53 | verificada |
| 4 | README.md 63 | El motor bloquea `push --force`/`--no-verify`/tocar `.git/hooks`; git-guard frena `pre-push`/`pre-commit` y `pre-receive` en servidor propio | tests/unit/motor-git-guard.test.mjs:42,56; tests/integration/git-guard.test.mjs:152,316,341,354 | verificada |
| 5 | README.md 64, 91 | Respaldo antes de borrar o pisar datos; `remand deshacer <id>` restaura | tests/unit/deshacer.test.mjs:156–472 | verificada |
| 6 | README.md 73–81 | Dentro del sandbox `.remand/`, `refs/remand/` y `~/.remand/audit/` son de sólo lectura; modo B sin respaldos | tests/integration/sandbox-windows.test.mjs:71–84; tests/unit/deshacer.test.mjs:333 | verificada |
| 7 | README.md 95–96 | 83 de 83 acciones riesgosas frenadas y 42 de 42 normales | bench/bench.test.mjs:13–27 sobre bench/casos.mjs (conteo verificado con `node -e`: riesgo=83, benigno=42) | verificada |
| 8 | README.md 97–98 | E2E con agentes reales (Claude Code y OpenCode con modelos gratis): cero daños | e2e/codex-real.test.mjs, e2e/cursor-real.test.mjs (CI verde); E2E Claude/OpenCode: ver fila 9 | verificada para Codex/Cursor; Claude/OpenCode en fila 9 |
| 9 | README.md 68–71, 97 | Claude Code y OpenCode tienen E2E real de punta a punta | tests/hook-harness/run.mjs (arnés con payloads reales de ambos) + tests/unit/cursor-codex.test.mjs para adaptadores | **parcial**: el arnés es la cobertura; el E2E "punta a punta con agentes reales" de Claude/OpenCode no existe como test en el repo (se hizo en etapa anterior) → HUÉRFANA |
| 10 | README.md 98 | El hook tarda ~75 ms por acción | ninguna aserción automática; el arnés registra latencia en tests/hook-harness/RESULTS.md (informativo) | informativa (no es afirmación de seguridad) |
| 11 | README.md 105–109 | `remand managed-settings` explica cómo evitar que el agente apague los hooks (Claude Code gestionado) | ningún test (es documentación de una config de Claude; Remand no la aplica) | **HUÉRFANA** (documentación, no control) |
| 12 | README.md 121–123 | La cadena de hashes detecta ediciones de la auditoría | tests/integration/security.test.mjs:281 (ancla firmada: truncamiento/rollback) | verificada |
| 13 | README.md 124–127 | El sandbox necesita bwrap/socat/rg (Linux) y rg (macOS); `remand doctor` lo avisa | tests/integration/sandbox.test.mjs:67–71 (gate), tests/integration/cli-init.test.mjs:170–225 y sandbox.test.mjs:359–364 (doctor) | verificada |
| 14 | README.md 128–129 | Codex deja pasar si el hook se cae (fail-open medido) | tests/e2e/codex-real.test.mjs:140 | verificada (medida) |
| 15 | README.md 129–133 | Claude Code y OpenCode falla cerrado; Cursor depende de la plataforma (Windows aplica, Linux no) | tests/hook-harness/run.mjs (rutas fail-closed); security.test.mjs:189,399; tests/unit/cursor-codex.test.mjs:98,204; e2e/cursor-real.test.mjs:116–140 | verificada por plataforma |
| 16 | README.md 134–138 | grok 2.0.21 en Linux ignora el DENY; la garantía es la decisión registrada | e2e/cursor-real.test.mjs:116–140 (exige DENY registrado; aplica sólo en Windows) + medición CI runs 50219120298/50223093301 | verificada (límite declarado) |
| 17 | README.md 139–145 | Dónde está probado: suite en 3 SO, E2E en Linux y Windows, sandbox en Linux/macOS/WSL2, llaveros reales | .github/workflows/ci.yml (matriz) + jobs verdes runs 4205cb6/34c2263 | verificada |
| 18 | docs/referencia-tecnica.en.md 16 | El hook local es enforcement real para los tool calls que el cliente manda por su hook API | tests/hook-harness/run.mjs; tests/unit/cursor-codex.test.mjs:66–244 | verificada |
| 19 | docs/referencia-tecnica.en.md 17 | Producción exige política v2 firmada Ed25519 con root pineada | tests/integration/security.test.mjs:213,236,256 | verificada |
| 20 | docs/referencia-tecnica.en.md 18 | El ancla firmada detecta truncamiento/borrado/rollback del WAL | tests/integration/security.test.mjs:281 | verificada |
| 21 | docs/referencia-tecnica.en.md 19 | La entrega asíncrona no es durabilidad remota | tests/integration/security.test.mjs:309 | verificada |
| 22 | docs/referencia-tecnica.en.md 20 | Misma identidad de SO es frontera residual (no contención absoluta) | tests/integration/security.test.mjs:331,355,371; docs lo declaran como límite | verificada (declarada) |
| 23 | docs/referencia-tecnica.en.md 215 | Matriz de 19 casos + corpus de evasión + 4 rutas de fallo deben deny | tests/hook-harness/run.mjs:372 (corpus) + 19 casos en el arnés | verificada |
| 24 | docs/ARQUITECTURA.md 111 | Payload malformado → exit 2 (fail-closed) | tests/integration/security.test.mjs:189; hook-harness | verificada |
| 25 | docs/ARQUITECTURA.md 163 | Si el sandbox no se arma, el agente no corre (falla cerrado) | tests/integration/sandbox.test.mjs:241 | verificada |
| 26 | docs/ARQUITECTURA.md 170 | Escape por user namespace queda cerrado | tests/integration/sandbox.test.mjs:218 | verificada |
| 27 | docs/fase1-motor-efecto.md 49 | El analizador que falla es deny fail-closed (`engine.analyzer-error`) | p02.test.mjs:313 sólo cablea el analizador; no hay aserción del deny por analyzer-error | **HUÉRFANA** |
| 28 | docs/proteccion-ramas-github.md | GitHub requiere rulesets manuales (Remand no usa la API) | ningún test (guía explícita, no control) | **HUÉRFANA** (por diseño declarado) |

HUÉRFANAS: 9 (parte Claude/OpenCode "punta a punta"), 11, 27, 28. Las filas 11 y 28 son
documentación de configs externas, no controles que Remand aplique; quedan listadas por
completitud. La fila 9 marca la única afirmación de producto sin test equivalente.

## 3. Publicación (`publish.yml`)

La afirmación "ya no se puede publicar sin E2E" es casi cierta: `publish.yml` corre
`npm test` (líneas 47–48) y los E2E de agentes reales (líneas 70–75) antes de armar el
tarball, con `set -euo pipefail`. Falta la salvedad: `codex-sandbox-real` puede saltarse
si bwrap no lanza. El propio YAML lo declara en las líneas 52–53 ("Si el runner no puede
lanzar bwrap, codex-sandbox-real se salta con aviso visible en el resumen"); el test
decide el salto en `tests/e2e/codex-sandbox-real.test.mjs:36–45` y el aviso lo escribe
`tests/helpers/aviso-ci.mjs:10–22` en stderr y en `$GITHUB_STEP_SUMMARY`. Con ese salto
el step de E2E queda verde: no se publica sin que el step haya corrido, pero sí con
`codex-sandbox-real` saltado y avisado. `publish.yml` no se ha ejecutado (publicaría en
npm).