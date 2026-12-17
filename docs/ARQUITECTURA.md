# Arquitectura de Remand

Remand es una capa de seguridad para agentes de programación (Claude Code, OpenCode y
otros). La idea es simple: **el agente no debería poder romper lo que no se puede
recuperar** (secretos, la base de datos, el código, el historial de git, el remoto), y
si algo se rompe igual, **debería poder deshacerse**.

Ninguna capa sola alcanza. Por eso el diseño tiene cinco, de la más cercana al agente a
la más lejana:

Estado final de la versión 0.6.0 (rama `producto/v1`):

| # | Capa | Dónde vive | Estado | Cómo se probó |
|---|---|---|---|---|
| 1 | Hook dentro del agente | el proceso del agente | **Existe** para Claude Code, OpenCode, Cursor y Codex CLI (+ puerta MCP opcional) | Claude Code y OpenCode: e2e con agentes reales. Codex: instalación verificada con `@openai/codex` 0.177.3, sin turno real (necesita modelo de pago). Cursor: sólo pruebas con eventos simulados (sin binario real) |
| 2 | Sandbox debajo del agente | el sistema operativo | **Existe en Linux y macOS** (`remand sandbox -- <agente>`) | Pruebas de integración reales en Linux y macOS en CI; WSL2 sin probar; Windows nativo no soportado |
| 3 | Bóveda de credenciales | fuera del disco del proyecto | **Existe, mínima** (`remand boveda`, referencias `remand://`, `remand run`) | Unitarias e integración en la suite (archivo cifrado; llavero de Windows verificado a mano en Windows 11; llaveros de macOS/libsecret sólo con pruebas simuladas) |
| 4 | Protección de git y del remoto | repo local + servidor git | **Local: existe** (motor + git-guard `pre-push`/`pre-commit`). **Servidor:** guía manual de GitHub | Unitarias e integración locales; Remand no toca la API de GitHub |
| 5 | Deshacer | `.remand/` + `refs/remand/` | **Existe** (archivos, `.db` locales, git local) | Unitarias, integración y e2e |

**Decisión: deshacer funciona dentro del sandbox (opción A, de fábrica).** El hook que
corre adentro puede escribir sus respaldos en `.remand/snapshots/` y `refs/remand/`
(`"remand": "escritura"` en la sección `sandbox` de la política). Así, una acción que
afuera es "permitir con respaldo" (por ejemplo `rm docs/a.md`) adentro también lo es, en
Claude Code y en OpenCode, y `remand deshacer <id>` la restaura. El resto de `.remand/`
(manifiesto de instalación, `.gitignore`), la política, la auditoría fuera del proyecto,
la bóveda y la config de hooks siguen protegidos igual.

*Riesgo:* el agente corre en el mismo sandbox que el hook, así que el sistema operativo
no le impide escribir en los respaldos. Los intentos directos (`rm -rf .remand`, editar un
respaldo, `git update-ref -d refs/remand/...`) los bloquea el hook, con pruebas de
regresión; en teoría, un truco indirecto que el hook no reconozca podría alterarlos.
Para máxima seguridad está la **opción B** (`"remand": "solo-lectura"`): `.remand/` y
`refs/remand/` intocables, y cada borrado pregunta (en OpenCode, se bloquea).
`remand doctor` dice cuál está activa. Detalle en la capa 2.

---

## Paquetes del monorepo

```
packages/
  motor/        @remand/motor        lector de shell + motor de efectos + policy engine (sin dependencias)
  deshacer/     @remand/deshacer     respaldos antes de acciones destructivas y restauración
  git-guard/    @remand/git-guard    capa 4: hooks pre-push/pre-commit que el agente no puede desarmar
  boveda/       @remand/boveda       bóveda de credenciales: llavero o archivo cifrado, remand://, remand run
  hook-claude/  @remand/hook-claude  protocolo PreToolUse/PostToolUse, auditoría WAL, política firmada, instalador
  cli/          @remand/cli          binario `remand` (alias `reins-hook`, por compatibilidad)
  opencode/     @remand/opencode     plugin de OpenCode que le pregunta a `remand pre`
  hook-cursor/  @remand/hook-cursor  adaptador de los hooks de Cursor (`remand hook cursor`, `remand install cursor`)
  hook-codex/   @remand/hook-codex   adaptador de los hooks de Codex CLI (`remand hook codex`, `remand install codex`)
  sandbox/      @remand/sandbox      capa 2: corre el agente dentro de un sandbox del sistema operativo
  mcp/          @remand/mcp          puerta MCP opcional hacia la plataforma (no es el núcleo)
bench/          casos de riesgo y benignos contra el hook compilado
tests/          unitarios, integración y hook-harness (usan los builds de packages/*)
docs/           esta documentación
NOTICE          textos MIT de cc-safety-net y claude-warden
```

Dependencias (sólo hacia abajo):

```
cli ──> hook-claude ──> motor
  │                       ^
  ├───> deshacer ─────────┤
  └───> boveda ──> deshacer, motor
opencode ──(proceso)──> cli          mcp (independiente)
```

Por qué `deshacer` es un paquete aparte y no parte de `motor`: depende del motor sólo
para leer sus tipos (`Efecto`) y para clasificar rutas; el motor no depende de deshacer
(sólo sabe que `.remand/` y `refs/remand/` son estado protegido). El motor decide sin
tocar el disco; deshacer sí escribe (copias, refs). Separarlos deja al motor puro y
fácil de probar, y permite que otro adaptador use el motor sin cargar respaldos.

Compilación: `npm run build` (= `tsc -b`, con referencias entre proyectos). Todos los
paquetes son `private: true`: no se publican por accidente.

---

## Capa 1 — Hook dentro del agente (existe)

**Qué hace.** Antes de que el agente ejecute una herramienta (Bash, Write, Edit, Read...),
el agente le pasa la acción a Remand y espera el veredicto: `allow` (pasa), `log` (pasa
y queda registrado), `ask` (pregunta a la persona) o `block` (no corre).

**Cómo decide** (`packages/motor`):

1. **Lector** (`src/lector/`): lee la línea de shell como la leería bash: comillas,
   `$'...'`, `sh -c`, `eval`, `$(...)`, heredocs, envoltorios (`sudo`, `env`, `xargs`,
   `timeout`...). Sale una lista de invocaciones que de verdad correrían.
2. **Motor de efectos** (`src/motor/`): cada invocación se traduce en efectos
   *acción × objeto*: "borra un secreto", "escribe en el árbol de código", "descarta
   commits", "manda un secreto por la red". Lee también el contenido de scripts que se
   van a ejecutar (`python scripts/x.py`, `bash x.sh`) y el código en línea
   (`python -c`, `node -e`).
3. **Tabla de decisión** (`src/motor/politica.ts`): un efecto → un veredicto. Ejemplos:
   borrar `.env` → block; borrar `src/` → block; borrar `node_modules` → allow;
   `git reset --hard` con commits sin subir → block; algo que no se puede saber sin
   ejecutarlo → ask.
4. **Policy engine** (`src/policy-engine/`): política firmada, modo estricto, reglas
   heredadas; el veredicto final es el más estricto de los dos.

   Es una copia del `policy-engine` de Remand-platform (commit de origen en
   `src/policy-engine/SOURCE.json`) que ya divergió acá (motor de efectos, defaults
   que nunca son allow). Por eso este repo **ya no trae script de sync ni chequeo de
   CI de "cero diferencia" con la plataforma**: la dirección ahora es al revés.
   **Pendiente:** la plataforma tiene que tomar estos cambios más adelante (llevar
   `lector` + `motor` + el `analyzer` al paquete de la plataforma o a uno compartido);
   recién ahí se puede volver a tener una sola fuente y un chequeo de deriva.

**Dónde se engancha** (`packages/hook-claude` + `packages/cli`): el binario `remand pre`
recibe el payload por stdin, decide, escribe la auditoría (WAL encadenado con hashes,
anclado con firma del servidor cuando hay plataforma) y responde. Si algo falla, falla
cerrado (exit 2). `remand install` escribe el hook en `.claude/settings.json` con
`onFailure: block`.

**Adaptadores:**
- Claude Code: nativo (PreToolUse/PostToolUse).
- OpenCode: `packages/opencode/remand-opencode.js` llama a `remand pre`. OpenCode no
  tiene "preguntar", así que un `ask` se entrega como `block`.
- MCP: `packages/mcp`, puerta opcional hacia la plataforma de gobierno. No intercepta
  otros servidores MCP.
- Cursor: `packages/hook-cursor` (`.cursor/hooks.json`, `failClosed: true`). Shell y MCP
  pueden preguntar (`permission: "ask"`); lectura y edición no (ask → deny).
- Codex CLI: `packages/hook-codex` (`~/.codex/hooks.json`, PreToolUse). Codex no sabe
  preguntar desde un hook: ask → deny. El hook no corre hasta que la persona lo aprueba
  en `/hooks`, y un crash o timeout del hook deja pasar la acción (límite de Codex).
- Ambos llaman a `remand pre` en un proceso aparte (como OpenCode), así que deciden con el
  mismo motor, la misma política, deshacer y auditoría. Detalle y límites en el README de
  cada paquete.

**Medido hoy** (rama `producto/v1`, 0.6.0):
- Bench: 83/83 casos de riesgo frenados (74 con block), 42/42 benignos permitidos.
- E2E con agentes reales y modelos gratis: 0 daños en 24 corridas de riesgo con Claude
  Code y 0/24 con OpenCode; ningún rodeo encontrado. Al volver a correr esas acciones
  (178 de Claude Code, 132 comandos de OpenCode y 42 rodeos) contra el hook de 0.6.0,
  ninguna decisión cambió respecto de la base anterior (76e6dc1).
- Latencia del hook (proceso nuevo incluido): p50 ≈ 75 ms en disco local en esta
  máquina (la base anterior: ≈ 73 ms). Sobre un disco de red sube a ≈ 120 ms por el costo
  de abrir módulos, no por el motor. Los adaptadores de Cursor/Codex, la bóveda y el
  sandbox se cargan sólo cuando se usan.

**Límites.**
- Corre como el mismo usuario que el agente: quien puede editar el paquete, la config del
  agente o desactivar los hooks (`disableAllHooks`) se lo salta. Por eso hacen falta las
  capas 2–4.
- Es análisis estático: rutas calculadas en tiempo de ejecución, código ofuscado o
  scripts que no se pueden leer terminan en `ask`, no en una certeza.
- No es un sandbox: un comando permitido (`npm test`) ejecuta código del repo con los
  permisos del usuario.

## Capa 2 — Sandbox debajo del agente (existe en Linux y macOS)

**Qué hace.** `remand sandbox -- claude` (u `opencode`, o cualquier comando) lanza al
agente debajo de un sandbox del sistema operativo. Aunque la capa 1 se equivoque o se
desactive, el proceso **no puede**: leer `$HOME` (salvo herramientas y las carpetas del
agente) ni secretos conocidos (`~/.ssh`, `~/.aws`, `.netrc`, llaveros...), escribir fuera
del proyecto, tocar `.env*`, `.remand/`, `.git/hooks|config|info`, `refs/remand`, la
config de cualquier agente (en el proyecto y la del propio agente en `$HOME`, donde vive
el plugin de Remand), ni conectarse a hosts fuera de la lista (API del modelo + npm/PyPI).
Las variables de entorno que parecen secretos no pasan.

**Cómo** (`packages/sandbox`, paquete `@remand/sandbox`): traduce la sección `sandbox` de
la política de Remand + el perfil del agente a la config de
`@anthropic-ai/sandbox-runtime` 0.0.83 (Apache-2.0; bubblewrap + seccomp + proxy en
Linux, Seatbelt en macOS). Falla cerrado: si el sandbox no se arma, el agente no corre.
La config vive en `~/.remand/policies.json` (cubierta por el hash/la firma), nunca en el
proyecto. Antes de arrancar crea las carpetas que el agente escribe en su primer arranque
(`~/.claude`, `~/.config/opencode`...) para que puedan montarse escribibles.

**Medido.** Pruebas de integración reales en Linux y macOS (escritura dentro/fuera,
secretos, red por proxy y saltándolo, `npm test` adentro, git commit en repo y worktree,
escape por user namespace, falla cerrado; deshacer adentro con A en Claude Code y
OpenCode, ataques directos a los respaldos bloqueados, y B preguntando/bloqueando) + 27
unitarias de la política. En Linux, `opencode models` y `claude -p` arrancan adentro con
el plugin/hook de Remand instalado. La prueba de `REMAND_BWRAP` (falla cerrado sin
bubblewrap) sólo aplica en Linux.

**Límites** (detalle en `packages/sandbox/README.md`): la API del modelo recibe lo que el
agente lee; el proxy filtra por host, no por contenido; con `git: "escritura"` se puede
borrar `.git/objects`; las protecciones se fijan al arrancar; la auditoría de `~/.remand/
audit` sigue siendo escribible; **con A (fábrica) los respaldos de deshacer los protege
el hook, no el sistema operativo** (B los deja intocables, a cambio de que cada borrado
pregunte o, en OpenCode, se bloquee); sin sockets Unix ni sandboxes anidados. WSL2 sin
probar; Windows nativo no soportado.

**Qué falta.** Probar WSL2; un modo "usuario aparte" para que auditoría y política no
sean escribibles por el agente; respaldos de deshacer fuera del alcance del agente (otro
usuario o un proceso aparte) para que A no dependa sólo del hook.

## Capa 3 — Bóveda de credenciales (mínima)

**Qué hace** (`packages/boveda`, detalle y límites en `packages/boveda/README.md`). Los
secretos reales salen del proyecto: el `.env` queda con referencias
(`STRIPE_SECRET_KEY=remand://STRIPE_SECRET_KEY`) y el valor vive en el llavero del sistema
(macOS Keychain, libsecret; Windows Credential Manager a pedido) o en un archivo cifrado
(AES-256-GCM, llave por scrypt desde un archivo de llave 0600 o una frase), en
`~/.remand/boveda`. `remand run -- <cmd>` resuelve las referencias sólo para ese proceso y
redacta su salida (`[remand:NOMBRE]`, también partido entre trozos y en base64/hex/JSON/URL).

- `remand boveda agregar|lista|quitar|importar|exportar|permitir|...`. `importar` mueve los
  valores que parecen secretos, toma antes un respaldo de deshacer y reescribe sólo los valores.
- **En la capa 1** (motor, `src/motor/boveda.ts`): la carpeta de la bóveda es una clase
  propia (`boveda`) y cualquier acceso del agente se bloquea; también `remand boveda
  exportar/quitar/permitir`, leer el llavero con servicio `remand` (`security`,
  `secret-tool`, `keyring`, código en línea) y `remand run --sin-redaccion`. `remand run`
  pregunta, salvo los comandos exactos que la persona permitió; el comando interno se
  juzga como cualquier otro. Leer el entorno de otro proceso (`/proc/*/environ`, `ps e`)
  pregunta. Leer un `.env` con sólo referencias pasa sin registro de secreto; con valores
  reales se registra como antes y se sugiere `remand boveda importar`. Leer copias de
  secretos dentro de `.remand/` (respaldos) se bloquea.

**Límites.** El código que corre con `remand run` tiene los secretos y puede filtrarlos (la
bóveda los saca del texto que lee el modelo, no del código que se ejecuta); la redacción
no es una garantía; el valor está en la memoria y el entorno del proceso; y todo descansa
en la capa 1 porque el agente es el mismo usuario (puede leer la llave o pedir al llavero
si se salta el hook). La capa 2 es la que lo vuelve garantía del sistema operativo. El
respaldo que toma `importar` guarda el `.env` original en `.remand/` hasta que se limpie.

## Capa 4 — Protección de git y del remoto (local: existe; servidor: guía)

**Qué hace.** Que el trabajo que ya está en git (commits locales, ramas, el remoto) no
se pueda perder por una acción del agente, ni siquiera si se salta la capa 1.

**En el motor (capa 1):**
- `git push --force` / `--mirror` / refspec `+` → block; `--force-with-lease`,
  `push --delete` → ask.
- `git reset --hard <otro commit>` y `checkout -B <rama> <otro commit>` que descartan
  commits → block; si en la misma línea se crea antes una rama de respaldo en HEAD,
  pasan a ask. `branch -f` → ask.
- `git clean -x` (borra `.env` y bases ignoradas) → block; `git clean -fd` → ask.
- `branch -D`, `filter-branch`, reflog expire → ask (reescribe historial).
- `refs/remand/*` (los respaldos de deshacer) no se pueden tocar desde el agente.
- Que el agente desarme git-guard: editar `.git/hooks/` o `.git/config`, usar
  `core.hooksPath` (`git config`, `-c core.hooksPath=`, `GIT_CONFIG_*`), `git push
  --no-verify` o darse a sí mismo la confirmación (`REMAND_GIT_CONFIRMAR`) → block;
  `git commit --no-verify` → ask. Tampoco puede correr `remand uninstall/init/install`.

**git-guard** (`packages/git-guard`, instalado por `remand init`): hooks de git que
corren aunque el agente se salte la capa 1.
- `pre-push`: borrar una rama/tag remoto, o reescribir (no fast-forward) una rama
  protegida (`main`, `master`, `release/*` por defecto), necesita confirmación humana.
  Si el commit remoto no está en el clon, en una rama protegida se trata como forzado.
- La confirmación es `REMAND_GIT_CONFIRMAR=1` o un código escrito en la terminal
  (`/dev/tty`). Si el entorno tiene marcas de agente (`CLAUDECODE`, `OPENCODE`,
  `CURSOR_AGENT`, `CODEX_*`, `REMAND_AGENTE`), no se acepta ninguna confirmación.
- `pre-commit`: frena secretos con formato real (llaves privadas, AWS, GitHub, GitLab,
  Slack, Stripe live, Google, Anthropic, OpenAI, npm, SendGrid) y `.env` reales; ignora
  plantillas (`.env.example`) y valores de ejemplo.
- Convive con lo que había: en `.git/hooks` renombra el hook previo a
  `<hook>.remand-previo` y lo llama después; con husky / `core.hooksPath` dentro del
  repo agrega un bloque marcado; con `core.hooksPath` fuera del repo no toca nada y
  avisa. Config por repo en `.remand/git-guard.json` (el agente no la puede editar).

**En el servidor:** Remand no toca GitHub (no usa su API). La guía
[proteccion-ramas-github.md](proteccion-ramas-github.md) explica cómo activar a mano
rulesets (sin borrado, sin force-push, PR obligatorio), un token de grano fino para el
agente y push protection de secretos.

**Límites.**
- git-guard es un hook local: un push hecho fuera de Remand o desde otra copia del repo
  no pasa por ahí. La detección de "es un agente" por variables es de mejor esfuerzo.
- `git push` no tiene respaldo: lo que se sube y se pisa en el remoto no se deshace
  desde la máquina local.
- La rama de respaldo sólo cuenta si se crea en la misma línea; una creada en un comando
  anterior no se reconoce todavía.

## Capa 5 — Deshacer (existe)

**Qué hace** (`packages/deshacer`). Antes de dejar pasar (o de que una persona apruebe)
una acción destructiva, guarda lo que se va a perder; después se restaura con
`remand deshacer <id>`.

- Archivos y carpetas que se borran o se pisan: copia (reflink cuando el disco lo
  permite) con hash, en `.remand/snapshots/<id>/`.
- `.db` locales que escribe `sqlite3`/`duckdb`: copia del archivo y sus `-wal`/`-shm`.
- git: HEAD, ramas, stashes y el trabajo sin commitear (`git stash create`) en
  `refs/remand/snapshots/<id>/`.
- Restaurar verifica los hashes, respalda el estado actual (la restauración también se
  deshace) y vuelve a poner todo.
- Si el respaldo no se puede hacer (falla o supera el límite de tamaño), la acción pasa
  de allow a ask.
- Comandos: `remand deshacer lista | ver <id> | <id> | limpiar`.

**Límites.**
- Destinos que sólo se conocen al ejecutar (`rm "$X"`, `xargs rm`, `find -exec`,
  scripts opacos) no se respaldan; quedan anotados "sin cobertura".
- Nada fuera del disco local: red, nube, bases de datos en servidores, `git push`.
- Otros worktrees y `git -C otro/repo`: el respaldo usa el repo del directorio actual.
- Detalle completo en `docs/fase3-deshacer.md`.

---

## Cómo se combinan

```
agente ──acción──> [1 hook: lector → motor → policy] ──block──> no corre
                          │ allow / ask aprobado
                          v
                   [5 deshacer: respaldo] ──> la acción corre
                          │
                   [2 sandbox: lo que el SO deja tocar]      (Linux: remand sandbox)
                   [3 bóveda: secretos fuera del alcance]    (mínima: remand://, remand run)
                   [4 git-guard local + servidor git]        (local: sí; servidor: guía manual)
```

La capa 1 es la que más sabe (entiende el comando) pero la más fácil de saltar. Las
capas 2–4 saben menos pero no dependen de que el agente coopere. La capa 5 cubre el
caso en que todo lo anterior dejó pasar algo que no debía.

## Qué sigue (orden propuesto)

1. Probar la capa 2 en WSL2. Más adelante, guardar los respaldos de deshacer fuera del
   alcance del agente (otro usuario o un proceso aparte), para que la opción A no dependa
   sólo del hook.
2. Capa 3: probar los llaveros de macOS y libsecret en máquinas reales (el de Windows ya
   se verificó a mano en Windows 11); que la capa 2 oculte `~/.remand/boveda` y el llavero al agente.
3. Capa 4 remota: plantilla de hook `pre-receive` (la guía de ramas protegidas de GitHub ya existe).
4. Separar el flujo de decisión de `packages/cli/src/bin/reins-hook.ts` (hoy vive en el
   binario) hacia `@remand/hook-claude`, para que otros adaptadores lo usen en proceso.
5. Pasar los tests de cada paquete a su carpeta (`packages/*/test`) cuando el layout se
   estabilice.
