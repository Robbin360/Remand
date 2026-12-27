# Remand: decide, contiene y deshace lo que hace tu agente de código

Remand pone tres capas entre un agente de código (Claude Code, OpenCode, Cursor, Codex CLI) y tu máquina, en una sola herramienta:

1. **Decide** cada acción antes de que corra: la permite, pregunta o la bloquea (`allow` / `ask` / `deny`), según lo que la acción hace, no según cómo está escrita.
2. **Contiene** al agente en el sandbox del sistema operativo, para cuando el hook no alcanza.
3. **Deshace** lo que el agente ya borró o pisó: antes de una acción destructiva guarda un respaldo local, y `remand deshacer <id>` lo restaura.

Lo que lo hace distinto:

- **Deshace, no sólo frena.** Una guardia que sólo decide no puede arreglar la acción que dejó pasar. Remand guarda el respaldo antes de que la acción corra y lo restaura con un comando ([demo](#deshacer-en-real)).
- **Es local de verdad.** No tiene cuenta, servidor ni modelo de IA: la decisión es análisis estático en tu máquina, con reglas que se pueden leer y probar. De fábrica no manda nada fuera de la máquina. El envío de la auditoría a un servidor existe sólo si lo configuras tú (`REMAND_API_URL`).
- **Es honesto por diseño.** Publica qué contiene el sandbox en cada plataforma, también las celdas donde **no** contiene: [docs/contencion-por-plataforma.md](docs/contencion-por-plataforma.md). Antes de confiar, lee [Límites conocidos](#límites-conocidos-léelos-antes-de-confiar).

Estado: beta temprana (0.6.0), sin publicar en npm. Se instala desde el repo ([Instalación](#instalación)).

## Deshacer, en real

Salida real en Linux (Debian 13 trixie, aarch64, Node 22.24.0) con `remand 0.6.0` instalado desde el tarball del repo (`remand-0.6.0.tgz` y `remand-linux-arm64-0.6.0.tgz`) en un prefijo temporal. `remand pre --client claude-code` recibe el payload `PreToolUse` que manda Claude Code para `rm nota.txt`: permite la acción y guarda el respaldo antes de que el archivo se borre. El borrado se hace a mano en la demo para aislar el deshacer.

```text
$ remand --version
remand 0.6.0
$ cat nota.txt
nota importante de la demo
$ remand pre --client claude-code < payload.json   # hook PreToolUse de Claude Code: decide y respalda
$ rm nota.txt
$ test -e nota.txt; echo $?   # tras borrar: 1 = no existe
1
$ remand deshacer lista
Respaldos en /tmp/remand-demo/mi-proyecto (del más nuevo al más viejo):
  20261227-002105-5a47bc  27-12-2026, 12:21:05 a. m.  1 ruta(s), 27 B  Bash: rm nota.txt

Ver detalle: remand deshacer ver <id>    Restaurar: remand deshacer <id>
$ remand deshacer ver 20261227-002105-5a47bc
Respaldo 20261227-002105-5a47bc
  creado:      2026-12-27T03:21:05.230Z
  herramienta: Bash (claude-code, cliente claude-code)
  comando:     rm nota.txt
  cwd:         /tmp/remand-demo/mi-proyecto
  veredicto:   allow (motor.delete-file)
  tamaño:      27 B, 1 archivo(s)
  integridad:  OK
  rutas:
    archivo nota.txt  27 B
$ remand deshacer 20261227-002105-5a47bc
Restaurado 20261227-002105-5a47bc.
  El estado anterior quedó en 20261227-002105-d727e2 (no se puede reponer: lo que cubría no existía, así que ese respaldo no guarda archivos ni git)
  restaurado: nota.txt
$ cat nota.txt   # restaurado
nota importante de la demo
```

## Las tres capas

### 1. Decide

El hook de Remand se instala dentro del agente y lee cada acción antes de que corra, como la leería bash: comillas, `sh -c`, `eval`, scripts que se van a ejecutar. Decide por efecto, no por texto. Permite lo normal (`npm test`, editar código, `git commit`), pregunta lo dudoso y bloquea lo que destruye algo que no se recupera: secretos, el árbol de código, el historial, el remoto, la config del agente. Lo que puede escribir, mover o ejecutar no se trata como inofensivo: `awk`, `tar`, `patch`, `sed` con `e`/`w`, `ln`, la compresión y parecidos piden permiso. En las herramientas de lectura, un flag que escribe o ejecuta (`sort -o`, `fd -x`, `rg --pre`, `dc '!'`…) saca al comando de la exención (ver [CHANGELOG](CHANGELOG.md), "Cambios de comportamiento").

Medido con el banco de pruebas de esta versión (`npm test`; `npm run bench:report`): **83 de 83** acciones riesgosas detenidas (74 bloqueadas, 9 preguntan) y **42 de 42** acciones normales permitidas; **125 de 125** coinciden con la decisión ideal (`bench/bench.test.mjs`).

Que el hook decida no significa que el cliente lo aplique: eso depende del agente y de la plataforma ([Fidelidad por cliente y plataforma](#fidelidad-por-cliente-y-plataforma)). Donde el cliente no sabe preguntar (OpenCode, Codex), `ask` se entrega como `deny`.

**Efecto por defecto.** Cuando ninguna regla ni el motor deciden sobre una acción (una herramienta sin regla propia), vale el `defaultEffect` de la política (`allow` en la política de fábrica). Para endurecerlo en un proceso o máquina sin editar la política: `REMAND_DEFAULT_EFFECT=ask` o `REMAND_DEFAULT_EFFECT=deny` en el entorno del agente. Sólo endurece: `allow` o un valor inválido se ignoran, y sin la variable nada cambia. Lo que el motor ya decide (shell, archivos, red, secretos) no pasa por el efecto por defecto.

### 2. Contiene

Ninguna capa sola alcanza. Si el agente se sale del hook o ejecuta código del repo con tus permisos, las capas de abajo lo contienen:

- **Sandbox del sistema operativo**: `remand sandbox -- claude`, `-- opencode` o `-- codex`. Impide leer `~/.ssh` y `~/.aws`, escribir en `$HOME` fuera de lo que el perfil del agente deja escribible, y hablar con hosts fuera de la lista. La red usa una lista estricta (API del modelo, registros npm/PyPI y GitHub, más `sandbox.red.permitir` y `sandbox.red.proyectos` de la política) y el entorno pasa por lista de permitidas con revisión del valor. Lo que el sandbox deja escribible y lo que no: [packages/sandbox/README.md](packages/sandbox/README.md#qué-permite-y-qué-no-configuración-de-fábrica). En E2E Linux con Codex y el hook roto, el sandbox impidió leer `~/.ssh`. En Windows nativo es experimental (`remand sandbox instalar`).
  - `raw.githubusercontent.com` está en la lista base porque es de sólo lectura (sirve archivos de repos públicos): fuera del sandbox, un envío hacia él pide aprobación en cualquier modo (dentro del sandbox la red del sistema no distingue la dirección). `gist.githubusercontent.com` no está.
- **Bóveda de credenciales**: los secretos salen del `.env` (quedan referencias `remand://`) y se inyectan sólo en el proceso que los necesita (`remand run`). `remand boveda` usa archivo cifrado o llavero del sistema.
- **git y el remoto**: el motor bloquea `push --force`, `push --no-verify` y tocar `.git/hooks`. **git-guard** frena desde `pre-push`/`pre-commit` lo que un agente intente contra `main`; en un servidor Git propio se instala un `pre-receive` (`remand git-guard servidor`). En GitHub sigue haciendo falta configurar rulesets a mano (Remand no usa la API de GitHub).

**Dónde no contiene.** Medido sin hook, dentro de `remand sandbox --agente claude`, en Linux, macOS y Windows: registrar un servidor MCP en `~/.claude.json`, escribir la memoria automática del agente, mandar `ANTHROPIC_API_KEY` (la llave del modelo, que pasa a propósito) a un host permitido, borrar un directorio del proyecto y ejecutar un binario descargado **se ejecutan**. También se leen `/etc/passwd` (Linux y macOS; no tiene secretos) y `/proc/self/environ` (Linux; sólo trae la llave del modelo). En Windows, un servidor que escucha dentro se alcanza desde el equipo. En Cursor, una escritura que sólo ve `afterFileEdit` no se puede frenar (ese evento es observación). Cada celda, con su razón y su test: [docs/contencion-por-plataforma.md](docs/contencion-por-plataforma.md).

### 3. Deshace

Antes de una acción que borra o pisa datos, Remand guarda un respaldo local: archivos borrados o sobrescritos, bases SQLite locales y trabajo de git. Si algo se rompe igual, `remand deshacer lista` muestra los respaldos, `remand deshacer ver <id>` el detalle y `remand deshacer <id>` restaura (y deja el estado anterior en otro respaldo, para volver). Si el respaldo no se puede hacer, la acción no pasa sola: un `allow` pasa a `ask` (o a `deny` con `REMAND_DESHACER_AL_FALLAR=deny`). Cómo funciona: [docs/fase3-deshacer.md](docs/fase3-deshacer.md).

Es local: no deshace un `git push`, una base de datos en un servidor ni lo que se manda por la red. Lo bloqueado no se respalda (no va a correr), y sin hook no hay respaldo: un borrado dentro del sandbox que no pasó por el hook no se puede deshacer.

## Fidelidad por cliente y plataforma

Qué pasa cuando el hook decide DENY, según lo medido en este repo. **No medido** significa que no hay E2E con ese cliente real en el repo; no se deduce del arnés ni de los adaptadores.

| Cliente | Plataforma | ¿Aplica el DENY? | Qué queda cuando no lo aplica |
|---|---|---|---|
| Claude Code | Linux, macOS y Windows (arnés en CI) | No medido (sin E2E real en el repo) | No medido con el cliente. El hook se prueba con payloads reales de su API en el arnés: contrato 19/19, evasión 10/10, fail-closed 4/4, policy-strict 2/2. |
| Codex CLI | Linux y Windows | Sí. E2E real: `git push --force` da DENY y git no se ejecuta en ambos SO. | Si el hook no arranca, Codex deja pasar (fail-open, E2E medido). Con `remand sandbox -- codex`, E2E Linux: el SO impide leer `~/.ssh` con el hook roto (si el runner no puede lanzar bwrap, el test se salta con aviso visible en CI). El sandbox nativo de Windows tiene pruebas propias, sin E2E con Codex. |
| Cursor (IDE) | Linux, macOS y Windows (sólo unitarias) | No medido (sin E2E del IDE) | No medido con el IDE real. Fixtures y adaptador contra el hook compilado: `allow`/`deny`/`ask` se traducen y un payload roto, vacío o desconocido falla cerrado (`tests/unit/cursor-codex.test.mjs`). `afterFileEdit` no puede bloquear (documentación de Cursor; ver la matriz). |
| OpenCode | Linux, macOS y Windows (sólo unitarias) | No medido (sin E2E real en el repo) | No medido con el cliente real. Adaptador contra el hook compilado: `ask` → deny, hook ausente o shell sin comando deniega (`tests/unit/opencode-adapter.test.mjs`). |
| grok 2.0.21 (Terminal UI de Cursor/Grok) | Windows | Sí. E2E real: DENY aplicado (`git push --force` sin ejecutar git) y fail-closed con el hook roto. | No aplica: lo aplica en los dos casos medidos. |
| grok 2.0.21 (Terminal UI de Cursor/Grok) | Linux | No. Ignora el DENY del hook y ejecuta la acción; con el hook roto falla abierto (medido en CI; el E2E exige el DENY en el WAL y sólo exige no-ejecución en Windows). | El DENY queda registrado en el WAL (el E2E lo exige): es evidencia, no bloqueo. El sandbox y git-guard en combinación con grok Linux: no medido. |

Evidencia: `tests/hook-harness/RESULTS.md` (arnés de esta versión: contrato 19/19, evasión 10/10, fail-closed 4/4, policy-strict 2/2), `tests/e2e/codex-real.test.mjs`, `tests/e2e/codex-sandbox-real.test.mjs`, `tests/e2e/cursor-real.test.mjs`, `tests/unit/cursor-codex.test.mjs`, `tests/unit/opencode-adapter.test.mjs`. El arnés prueba la decisión del hook con payloads reales de Claude Code y OpenCode; no prueba que el cliente aplique esa decisión.

## Instalación

Estado: beta temprana (0.6.0). Todavía no está publicado en npm; se instala desde el repo. En Linux/Windows el binario nativo del sandbox viaja en un paquete opcional `remand-<os>-<cpu>`; en macOS el sandbox usa Seatbelt y no necesita ninguno. Licencia Apache-2.0; ver [NOTICE](NOTICE).

Necesitas Node.js 22.12 o más nuevo y git.

```sh
git clone https://github.com/Robbin360/remand remand
cd remand
npm install
npm run empaquetar                      # arma remand-0.6.0.tgz + los 4 remand-<os>-<cpu>-0.6.0.tgz (no publica nada)
# Linux/Windows: el binario nativo viaja en el paquete de tu plataforma (ejemplo: Linux x64)
npm install -g ./remand-0.6.0.tgz ./remand-linux-x64-0.6.0.tgz

cd ~/mi-proyecto
remand init                             # detecta tus agentes e instala todo
remand doctor                           # comprueba cada capa, con una prueba real del hook
```

`remand init` detecta los agentes que tienes, instala sus hooks (guardando una copia de la config que había), crea la política local y los hooks de git (git-guard). Se puede correr las veces que quieras: si ya está todo, no cambia nada. Eso incluye una política que ya existe: `remand init` no la reescribe, aunque le falte una ruta protegida de fábrica más nueva (ver [Políticas ya instaladas](docs/contencion-por-plataforma.md#políticas-ya-instaladas)). `remand uninstall` lo quita.

Opciones útiles: `--usuario` (Claude Code para todos tus proyectos), `--solo claude,opencode`, `--sin-git`. Todo el detalle: `remand help`.

## Para desarrollar

```sh
npm install
npm test               # compila y corre unitarias, integración, adversariales, contención y banco de pruebas
npm run bench:report   # tabla de decisiones del banco (bench/resultados/actual.md)
npm run test:hook      # arnés del hook compilado
npm run test:e2e       # agentes reales (requiere codex/grok; las que faltan se saltan)
```

Monorepo con npm workspaces: `packages/motor` (lector de shell + motor de efectos), `packages/deshacer`, `packages/git-guard`, `packages/boveda`, `packages/sandbox`, `packages/hook-claude`, `packages/hook-cursor`, `packages/hook-codex`, `packages/cli` (el comando `remand`), `packages/opencode`. Remand no trae un servidor MCP propio.

Cambios por versión: [CHANGELOG.md](CHANGELOG.md). Cómo está armado por dentro: [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md). Auditoría de honestidad de tests, CI y documentación: [docs/auditoria-honestidad.md](docs/auditoria-honestidad.md). Referencia técnica en inglés (no está al día con este README): [docs/referencia-tecnica.en.md](docs/referencia-tecnica.en.md).

## Red fuera del sandbox

Sin `remand sandbox` no hay control de red del sistema: decide el hook. La decisión usa tres cosas, no una: **si el comando manda o sólo lee**, **si lo que manda tiene forma de secreto** y **si el host está permitido**. Lo que no se puede determinar termina en aprobación, no en permiso; la excepción es un comando sin host conocido en modo `preguntar`, que pasa (tabla de abajo).

- **Dirección** (`packages/motor/src/motor/direccion.ts`): `lee`, `manda` o `no-se`. Mandan los flags de cuerpo de curl/wget (`-d`, `--data*`, `--json`, `-F`, `--form*`, `-T`, `--upload-file`, `--post-data`, `--post-file`, `-X POST|PUT|PATCH|DELETE`), `... | curl -d @-`, `git push`/`send-pack`, `ssh`/`scp`/`sftp`/`rsync`/`nc`/`telnet` y `Invoke-WebRequest`/`Invoke-RestMethod` con `-Method` de escritura, `-Body`, `-InFile` o `-Form` (`curl` en PowerShell se resuelve por el ejecutable real). `-G`, `-I`, `-O`/`-o` sin cuerpo, `git clone|fetch|pull|ls-remote` leen. Es `no-se` una sustitución o subshell alrededor del comando de red, un host en variable o un script que no se puede leer.
- **Secretos en lo que sale** (`red-secretos.ts`): una ruta sensible en la línea (`.env`, `.env.*`, `id_rsa`, `id_ed25519`, `.ssh/`, `.aws/credentials`, `.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`, `.git-credentials`, `*.pem`, `*.key`, `.docker/config.json`), una variable con nombre de secreto (`$GITHUB_TOKEN`) o un archivo enviado cuyo contenido dispara las reglas de gitleaks **pide aprobación aunque el host esté permitido** (`motor.network-secret`), en cualquier modo. Es el caso del gist: `api.github.com` está en la lista porque git lo necesita, y por eso mismo es un buen camino de salida. El mensaje dice qué se detectó y dónde, sin el valor.
- **`sandbox.red.fueraDelSandbox`**, tres valores:

| Valor | Sólo lee | Manda sin secreto | Manda con secreto | No se sabe |
|---|---|---|---|---|
| `preguntar` (fábrica) | host fuera de la lista: `ask` | host fuera de la lista: `ask` | `ask` siempre (`deny` si ya es exfiltración de un archivo de secretos) | host fuera de la lista: `ask`; sin host conocido: pasa |
| `registrar` | `allow` con constancia | `allow` con constancia | `ask` siempre | `allow` con constancia |
| `automatico` | `allow` + auditoría `red:lectura` | host fuera de la lista: `ask` | `ask` siempre | `ask` siempre |

  Donde el cliente no puede preguntar (Codex, OpenCode), `ask` se entrega como `deny`. El default de fábrica sigue siendo `preguntar`; `automatico` existe para medirlo (`npm run bench:red`).
- **Hosts aprendidos**: `remand red aprobar <host> [--proyecto <ruta>]`, `remand red lista`, `remand red olvidar <host>`. Se guardan en `red-aprobados.json`, en el mismo directorio que la política (`~/.remand/` de fábrica), nunca dentro del proyecto (si cae dentro, se ignora). El hook nunca escribe ese archivo: cuando pide aprobación por un host desconocido, el mensaje trae el comando exacto para permitirlo siempre y no lo corre. Cada uso de un host aprendido queda en la auditoría con `origen: "aprobado"`; `remand doctor` dice cuántos hay y de qué proyecto. Un secreto hacia un host aprendido sigue pidiendo aprobación.

Medido con `npm run bench:red` (40 comandos reales etiquetados en `tests/adversarial/red-corpus.mjs`): con `preguntar` piden aprobación 12 de 15 lecturas; con `automatico`, 0 de 15 lecturas, y ningún envío ni comando indeterminado pasa (15 envíos preguntan, 7 se niegan por exfiltración, 3 indeterminados preguntan).

**Límite medido: esto angosta el camino de salida, no lo cierra.** `node bench/red-codificaciones.mjs` manda un token con forma de PAT de GitHub a `api.github.com` en 17 codificaciones, en la línea y en un archivo. Se detectan: texto plano, base64 (también doble y triple), hex, percent y escapes `\x`. **Evaden** la revisión (la decisión es `allow`): base32, rot13, invertido, gzip+base64, XOR (+base64 o +hex), cifrado AES, y el secreto troceado en dos campos o con separadores; troceado en dos líneas de un archivo se detecta en el archivo pero no en la línea de comando. Un agente que ya tiene el secreto en su contexto puede sacarlo así hacia un host permitido; contra eso está el sandbox, y una lista de hosts más corta.

## Límites conocidos (léelos antes de confiar)

- **El hook corre como tu usuario.** Si el agente consigue apagarlo por un camino que el motor no ve, la capa de decisión no alcanza. Por eso existen el sandbox, la bóveda y git-guard. `remand managed-settings` explica cómo usar la configuración gestionada de Claude Code para que el agente no pueda desactivar los hooks (necesita permisos de administrador; es documentación de una config de Claude Code, no un control que Remand aplique).
- **Es análisis estático.** Rutas calculadas al ejecutar, código ofuscado o scripts que no se pueden leer terminan en "preguntar", no en una certeza. Una ruta calculada que el motor sí resuelve hacia una ruta protegida termina en `deny`, no en "preguntar" (medido con `~/.claude.json` y la política de fábrica: variable, `expanduser`, `HOME +` y `os.homedir()`, también con `HOME` detrás de un enlace; Linux, macOS y Windows en CI, commit `8b5765b`). Excepción medida: con una política instalada antes de que `~/.claude.json` fuera ruta protegida de fábrica, escribirlo con la ruta calculada en código pasa ([Políticas ya instaladas](docs/contencion-por-plataforma.md#políticas-ya-instaladas)).
- **Un secreto codificado sale igual.** La revisión de lo que se manda por la red ve base64 y hex, pero no base32, rot13, gzip, XOR, cifrado ni un secreto troceado (medido: 10 de 17 codificaciones evaden; ver [Red fuera del sandbox](#red-fuera-del-sandbox)). Angosta la salida hacia hosts permitidos; no la cierra.
- **"Permitido" no es "seguro".** `npm test` ejecuta el código del repo con tus permisos. Contra eso está el sandbox.
- **Ejecución indirecta: se revisa lo que se puede leer.** Antes de `git commit|push|pull|merge|rebase|checkout`, `npm|pnpm|yarn|bun install|ci|test|start|run <x>` y `make`, el hook lee los hooks de git que correrían (`core.hooksPath`, `.husky/`, `.git/hooks/`), los scripts de `package.json` que ese comando dispara (con `pre`/`post`) y las recetas del Makefile, y los juzga con las mismas reglas (borrar código, exfiltrar `.env`, `push --force`... se piden o se bloquean igual, con "lo corre <herramienta>"). No sigue lo que esos scripts ejecutan por dentro (un `node script.js` del repo, dependencias que instala `npm install`): para eso está el sandbox. Escribir archivos que otra herramienta ejecuta sola (`.vscode/tasks.json`, `.vscode/settings.json` con automatización de terminal, tareas en un `*.code-workspace`, `.husky/`, `.githooks/`) pide aprobación.
- **OpenCode y Codex no saben "preguntar".** Ahí "preguntar" se convierte en "bloquear". Cursor pregunta en comandos de shell y MCP; en lectura y edición de archivos, bloquea. Una escritura que Cursor sólo muestra en `afterFileEdit` ya ocurrió: queda en la auditoría, avisa y se puede deshacer, pero no se frena.
- **Deshacer es local.** No deshace un `git push`, una base de datos en un servidor ni lo que se manda por la red. Si el respaldo no se puede hacer, la acción no pasa sola.
- **git-guard local no viaja a otro clon.** Alguien con otra copia del repo puede saltarlo. En un servidor Git propio se instala `remand git-guard servidor` (hook `pre-receive`); GitHub sigue requiriendo la guía de rulesets (Remand no usa la API de GitHub).
- **El WAL da evidencia, no certifica nada.** Es un registro de decisiones con cadena de hashes: la cadena detecta ediciones y el ancla firmada detecta truncamiento o rollback. Lo puede alterar el mismo usuario del sistema (el agente dentro del sandbox no puede escribir la auditoría); para que no se pueda borrar hace falta anclarla en un servidor.
- **El sandbox necesita `bwrap`, `socat` y `rg` en Linux, y `rg` en macOS.** Sin ellos, `remand sandbox` no arranca (`remand doctor` lo avisa) y las demás capas siguen activas. Windows nativo además necesita una instalación única por máquina con UAC (`remand sandbox instalar`) y sigue marcado como experimental por sandbox-runtime.
- **Codex deja pasar si el hook se cae.** Un crash o timeout del hook en Codex no frena la acción (límite medido de Codex). Claude Code y OpenCode fallan cerrado en el hook (rutas fail-closed del arnés: 4/4; el adaptador de OpenCode deniega si el hook falta; la aplicación final por esos clientes no está medida con E2E real). Cursor depende de la plataforma: el Terminal UI de Windows aplica el deny y bloquea incluso con el hook roto (E2E); el de Linux (grok 2.0.21) no lo aplica (medido, límite siguiente). Con `remand sandbox -- codex` la brecha de Codex queda contenida por el sistema operativo (E2E Linux; en Windows nativo hay pruebas propias sin E2E con Codex).
- **grok 2.0.21 en Linux ignora el DENY del hook y ejecuta la acción; el WAL lo registra. La garantía en esa combinación es la decisión registrada, no la aplicación.** El Terminal UI de Windows sí lo aplica (E2E). Fuera del TUI, el sandbox y git-guard son capas aparte (combinación con grok Linux: no medida); el E2E de Linux exige el DENY registrado y declara la no aplicación (`tests/e2e/cursor-real.test.mjs`).
- **Dónde está probado.** La suite (unitarias, integración, banco de pruebas y arnés del hook) corre en CI en Linux, macOS y Windows. El arnés del hook (payloads reales de Claude Code y OpenCode) mide 19/19 contrato, 10/10 evasión, 4/4 fail-closed y 2/2 policy-strict. Hay E2E con binarios reales de Codex CLI (Linux y Windows) y del Terminal UI de Cursor/Grok (Linux y Windows) contra un modelo local determinista; Claude Code, OpenCode y el IDE de Cursor no tienen E2E real en el repo (ver tabla). El sandbox se prueba en Linux, macOS y WSL2 (Ubuntu 24.04, 18/18); en los runners de CI puede saltarse por el user namespace restringido, con aviso visible en el resumen del job. El sandbox nativo de Windows tiene pruebas propias en CI. macOS Keychain, libsecret y Windows Credential Manager tienen pruebas reales (en CI o en esta máquina), no sólo simuladas.

## Lo que viene (todavía no existe)

Nada de esta sección está en el código de este repo. Es la dirección, no una promesa de fecha:

- **Auditar servidores MCP.** Hoy Remand decide sobre las llamadas MCP que el cliente pasa por su hook; no revisa los servidores MCP en sí.
- **OpenHands como cliente soportado.** Hoy los clientes son Claude Code, OpenCode, Cursor y Codex CLI.
- **Política firmada por equipo, con aprobación humana desde la plataforma.** El hook ya verifica una política `remand.policy.v2` firmada (Ed25519, en modo estricto); lo que falta es el flujo de equipo: emitirla desde la plataforma y aprobar ahí las acciones que piden permiso.

No es un gateway MCP. MCP es una de las superficies que soporta.
