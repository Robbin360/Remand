# Auditoría de honestidad de tests, CI y documentación (2026-12-18)

Auditoría de la preparación para publicación: mapa de skips, visibilidad en CI,
límites medidos y tabla de afirmaciones contra tests. Los números de línea
corresponden a `main` en el commit que crea este archivo.

## 1. Mapa de skips

Convención:

- **Por diseño**: el skip cubre una diferencia de plataforma de la matriz; otra pierna
  de CI o una prueba dedicada cubre ese comportamiento. No se imprime aviso.
- **Brecha**: el skip depende del entorno y puede ocurrir en CI, dejando una capa sin
  probar en un job verde. Estas se hacen visibles en el resumen del step (tarea 2).

| # | Archivo | Línea | Condición del skip | ¿Ocurre en CI? | Tipo |
|---|---|---|---|---|---|
| 1 | tests/unit/sandbox-politica.test.mjs | 315 | `process.platform === 'win32'` (`citarWindows` se prueba en la suite de Windows) | sí, pierna Windows | por diseño |
| 2 | tests/unit/boveda-almacen.test.mjs | 77 | `!posix` (permisos de archivo) | sí, pierna Windows | por diseño |
| 3 | tests/unit/boveda-almacen.test.mjs | 205 | `!posix` (auto + D-Bus) | sí, pierna Windows | por diseño |
| 4 | tests/unit/boveda-almacen.test.mjs | 220 | `!posix \|\| platform !== 'linux'` (secret-tool falso) | sí, macOS/Windows | por diseño |
| 5 | tests/integration/security.test.mjs | 371 | `platform !== 'win32'` (alias 8.3 de Windows) | sí, ubuntu/macos | por diseño |
| 6 | tests/integration/sandbox.test.mjs | 241 | `platform !== 'linux'` (`REMAND_BWRAP` sólo Linux) | sí, macOS/Windows | por diseño |
| 7 | tests/integration/git-guard.test.mjs | 212 | `platform !== 'linux'` (pty con `script(1)`) | sí, macOS/Windows | por diseño |
| 8 | tests/integration/sandbox-windows.test.mjs | 32–36 | `platform !== 'win32'` **y** `verificar != 0` | la primera parte sí (por diseño); la segunda es brecha → fila 12 | mixto |
| 9 | tests/integration/boveda-llavero-real.test.mjs | 23 | llavero no disponible y sin `REMAND_TEST_LLAVERO_REAL=1` | sí, en el paso `npm test` de Linux (sin D-Bus) | por diseño: el paso dedicado "Vault with real OS keychain" fija `REMAND_TEST_LLAVERO_REAL=1` y entonces el salto se convierte en fallo (líneas 21–27) |
| 10 | tests/integration/sandbox.test.mjs | 67–72 | en Linux, `sandbox verificar` falla (falta bwrap/socat/rg o el kernel no permite userns) | **sí**: el runner de ubuntu restringe userns vía AppArmor y el job principal no instala esas deps | brecha → tarea 2 |
| 11 | tests/integration/sandbox.test.mjs | 128 | además del MOTIVO, sin red hacia `registry.npmjs.org` | posible (red del runner) | brecha menor → tarea 2 (aviso) |
| 12 | tests/integration/sandbox-boveda-run.test.mjs | 33 | `sandbox verificar` falla | **sí** en ubuntu (misma causa que 10) | brecha → tarea 2 |
| 13 | tests/integration/boveda-sandbox-llavero.test.mjs | 48–57 | llavero del sistema no disponible, no responde (probe `pruebaLlavero`) o `verificar` falla | **sí**: el Credential Manager del runner de Windows tardó >20 s y no respondía (medido en run 50223093301) | brecha → tarea 2 |
| 14 | tests/e2e/codex-sandbox-real.test.mjs | 36–45 | falta CODEX_BIN, `verificar` falla o el lanzamiento de bwrap falla (`apply-seccomp ... Permission denied`, medido en run 50219120298) | **sí** en ubuntu | brecha → tarea 2 (deps+sysctl ya en el job E2E; aviso adicional) |
| 15 | tests/e2e/codex-real.test.mjs | 17 | falta CODEX_BIN | improbable: el paso de instalación del job E2E es fail-fast (`set -euo` + `codex --version`) | red de seguridad → aviso en CI |
| 16 | tests/e2e/cursor-real.test.mjs | 16 | falta GROK_BIN | improbable (instalación fail-fast + `grok version`) | red de seguridad → aviso en CI |
| 17 | .github/workflows/ci.yml | sysctl con `\|\| true` | si el runner no tiene el knob `kernel.apparmor_restrict_unprivileged_userns`, bwrap sigue fallando | posible | se cubre con el aviso de las filas 10 y 14 |

Notas:

- El aviso de las filas 10–16 se escribe en `$GITHUB_STEP_SUMMARY` cuando
  `GITHUB_ACTIONS` está definido (helper `tests/helpers/aviso-ci.mjs`), para que un job
  verde no pueda ocultar una capa entera sin probar.
- La fila 9 es el patrón correcto ya presente en el repo: con `REMAND_TEST_LLAVERO_REAL=1`
  el salto se convierte en fallo. Las filas 10–14 siguen el mismo principio sólo donde
  CI *debería* poder correr la capa (se agregan deps y sysctl); donde el entorno no lo
  permite (p. ej. Credential Manager del runner), el aviso la deja visible.