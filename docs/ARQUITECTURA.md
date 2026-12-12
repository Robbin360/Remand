# Arquitectura de Remand

Remand es una capa de seguridad para agentes de programación (Claude Code, OpenCode y
otros). La idea es simple: **el agente no debería poder romper lo que no se puede
recuperar** (secretos, la base de datos, el código, el historial de git, el remoto), y
si algo se rompe igual, **debería poder deshacerse**.

Ninguna capa sola alcanza. Por eso el diseño tiene cinco, de la más cercana al agente a
la más lejana:

| # | Capa | Dónde vive | Estado hoy |
|---|---|---|---|
| 1 | Hook dentro del agente | el proceso del agente | **Existe** (Claude Code, OpenCode, puerta MCP) |
| 2 | Sandbox debajo del agente | el sistema operativo | **Existe** en Linux (`remand sandbox`); macOS sin probar |
| 3 | Bóveda de credenciales | fuera del disco del proyecto | **Pendiente** (sólo hay detección) |
| 4 | Protección de git y del remoto | repo local + servidor git | **Parcial** (sólo del lado local) |
| 5 | Deshacer | `.remand/` + `refs/remand/` | **Existe** (archivos locales y git local) |

---

## Paquetes del monorepo

```
packages/
  motor/        @remand/motor        lector de shell + motor de efectos + policy engine (sin dependencias)
  deshacer/     @remand/deshacer     respaldos antes de acciones destructivas y restauración
  hook-claude/  @remand/hook-claude  protocolo PreToolUse/PostToolUse, auditoría WAL, política firmada, instalador
  cli/          @remand/cli          binario `remand` (alias `reins-hook`, por compatibilidad)
  opencode/     @remand/opencode     plugin de OpenCode que le pregunta a `remand pre`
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
  └───> deshacer ─────────┘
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

**Medido hoy** (rama `producto/v1`):
- Bench: 77/77 casos de riesgo frenados (68 con block), 41/41 benignos permitidos.
- E2E con agentes reales y modelos gratis: 0 daños en 24 corridas de riesgo con Claude
  Code y 0/24 con OpenCode; ningún rodeo encontrado.
- Latencia del hook (proceso nuevo incluido): p50 ≈ 90–100 ms en esta máquina.

**Límites.**
- Corre como el mismo usuario que el agente: quien puede editar el paquete, la config del
  agente o desactivar los hooks (`disableAllHooks`) se lo salta. Por eso hacen falta las
  capas 2–4.
- Es análisis estático: rutas calculadas en tiempo de ejecución, código ofuscado o
  scripts que no se pueden leer terminan en `ask`, no en una certeza.
- No es un sandbox: un comando permitido (`npm test`) ejecuta código del repo con los
  permisos del usuario.

## Capa 2 — Sandbox debajo del agente (existe en Linux)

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

**Medido.** 13 pruebas de integración reales en Linux (escritura dentro/fuera, secretos,
red por proxy y saltándolo, `npm test` adentro, git commit en repo y worktree, escape por
user namespace, falla cerrado) + 22 unitarias de la política. `opencode models` y
`claude -p` arrancan adentro con el plugin/hook de Remand instalado.

**Límites** (detalle en `packages/sandbox/README.md`): la API del modelo recibe lo que el
agente lee; el proxy filtra por host, no por contenido; con `git: "escritura"` se puede
borrar `.git/objects`; las protecciones se fijan al arrancar; la auditoría de `~/.remand/
audit` sigue siendo escribible; **con `remand: "solo-lectura"` (fábrica) deshacer no
puede guardar respaldos adentro, así que lo que era "permitir con respaldo" pasa a
"preguntar" (bloquear en OpenCode)**; sin sockets Unix ni sandboxes anidados. macOS y
WSL2 sin probar; Windows nativo no soportado.

**Qué falta.** Probar macOS; un modo "usuario aparte" para que auditoría y política no
sean escribibles por el agente; respaldos de deshacer fuera del proyecto para que la capa
5 funcione dentro del sandbox sin abrir `.remand/`.

## Capa 3 — Bóveda de credenciales (pendiente)

**Qué haría.** Que los secretos reales no estén en texto plano dentro del proyecto. El
agente vería nombres o referencias (`STRIPE_SECRET_KEY=remand://...`) y el valor sólo
se inyectaría en el proceso que lo necesita (por ejemplo, al levantar la app o correr un
test de integración), nunca en lo que el modelo puede leer o mandar por la red.

**Qué existe hoy.** Sólo detección y freno en la capa 1:
- leer `.env` queda registrado (`motor.read-secret`, log);
- leer credenciales (`~/.aws/credentials`, llaves SSH) pide permiso;
- borrar o editar un secreto en el sitio se bloquea (`motor.delete-secret`,
  `shell.secret-write`);
- leer un secreto y mandarlo por la red en la misma acción se bloquea
  (`motor.exfiltrate-secret`).

**Qué falta.**
- Un almacén fuera del repo (llavero del sistema, archivo cifrado o un servicio) y un
  formato de referencia en `.env`.
- Un inyector: `remand run -- <comando>` que resuelve las referencias sólo para ese
  proceso.
- Redacción de valores en la salida que vuelve al modelo.
- Nota: hoy deshacer puede copiar un `.env` que se pisa a `.remand/` (ignorado por git y
  protegido del agente, pero es otra copia en disco). Con la bóveda, eso desaparece.

## Capa 4 — Protección de git y del remoto (parcial)

**Qué haría.** Que el trabajo que ya está en git (commits locales, ramas, el remoto) no
se pueda perder por una acción del agente, ni siquiera si se salta la capa 1.

**Qué existe hoy (lado local, dentro de la capa 1):**
- `git push --force` / `--mirror` / refspec `+` → block; `--force-with-lease`,
  `push --delete` → ask.
- `git reset --hard <otro commit>` y `checkout -B <rama> <otro commit>` que descartan
  commits → block; si en la misma línea se crea antes una rama de respaldo en HEAD,
  pasan a ask. `branch -f` → ask.
- `git clean -x` (borra `.env` y bases ignoradas) → block; `git clean -fd` → ask.
- `branch -D`, `filter-branch`, reflog expire → ask (reescribe historial).
- `refs/remand/*` (los respaldos de deshacer) no se pueden tocar desde el agente.

**Qué falta (lado remoto):**
- Protección en el servidor: ramas protegidas / reglas de push en GitHub/GitLab, o un
  hook `pre-receive` propio que rechace force-push y borrado de ramas que vengan de
  sesiones de agente.
- Identidad de la sesión: que los pushes del agente se puedan distinguir (otra llave,
  firma o token con permisos mínimos).
- `git push` no tiene respaldo: lo que se sube y se pisa en el remoto no se puede
  deshacer desde la máquina local.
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
                   [2 sandbox: lo que el SO deja tocar]      (pendiente)
                   [3 bóveda: secretos fuera del alcance]    (pendiente)
                   [4 servidor git: el remoto se defiende]   (pendiente del lado remoto)
```

La capa 1 es la que más sabe (entiende el comando) pero la más fácil de saltar. Las
capas 2–4 saben menos pero no dependen de que el agente coopere. La capa 5 cubre el
caso en que todo lo anterior dejó pasar algo que no debía.

## Qué sigue (orden propuesto)

1. Capa 2 en Linux (bubblewrap/Landlock) con un perfil por defecto: `.git/` y `.env*`
   de sólo lectura, `$HOME` oculto.
2. Capa 3 mínima: referencias en `.env` + `remand run`.
3. Capa 4 remota: plantilla de hook `pre-receive` y guía de ramas protegidas.
4. Separar el flujo de decisión de `packages/cli/src/bin/reins-hook.ts` (hoy vive en el
   binario) hacia `@remand/hook-claude`, para que otros adaptadores lo usen en proceso.
5. Pasar los tests de cada paquete a su carpeta (`packages/*/test`) cuando el layout se
   estabilice.
