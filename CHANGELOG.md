# Cambios

## 0.6.0 (sin publicar)

Primera versión con el nombre **Remand** y las cinco capas. Sigue sin publicarse en npm:
se instala desde el repositorio con `npm run empaquetar`.

### Cambios de comportamiento (rompen a quien dependía del default anterior)

Estos ajustes cierran agujeros reales; si un flujo legítimo tuyo ahora se detiene, es
el cambio buscado. Ajusta con una regla de política o permite el comando concreto.

- **Red con lista de hosts permitidos (hook y sandbox).** Lista base: `registry.npmjs.org`,
  `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`, `github.com`,
  `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, más
  `sandbox.red.permitir` y `sandbox.red.proyectos`. Fuera del sandbox, un comando de shell
  a otro host pasa de `allow` (registrado) a `ask`; `sandbox.red.fueraDelSandbox:
  "registrar"` vuelve a lo anterior. Dentro del sandbox, `deny` (srt con
  `strictAllowlist`). Mandar `$VARIABLE_CON_NOMBRE_DE_SECRETO` a un host que sólo se
  conoce al ejecutar pide aprobación; usar `REMAND_BROKER_*` desde la shell se niega.
- **Entorno del sandbox por lista de permitidas.** Con `entorno: "filtrar"` sólo pasan
  variables conocidas (más las del agente y `entornoPermitir`), y además se quita
  cualquier variable cuyo valor parezca una credencial (reglas de gitleaks). Una
  variable propia que antes pasaba (`MI_VAR`) ahora hay que ponerla en `entornoPermitir`.
- **`~/.claude.json` es ruta protegida de fábrica** (`workspace.protectedPaths`): escribirlo
  da `deny` (`motor.write-critical`), también con la ruta calculada en código. Sólo en
  políticas creadas desde este cambio: una ya instalada no trae la ruta, `remand init` no
  la reescribe ni avisa, y el motor da `ask` con la ruta literal y `allow` con la
  calculada. Avisar en `remand init` es un requisito pendiente; no hay migración. Ver
  [Políticas ya instaladas](docs/contencion-por-plataforma.md#políticas-ya-instaladas).
- **`@anthropic-ai/sandbox-runtime` 0.0.84** (antes 0.0.83).
- **Cursor: el contenido de `Write`/`Edit`/`MultiEdit` se escanea** (antes sólo la ruta).
  Nuevo evento `afterFileEdit` en `.cursor/hooks.json`: revisa el archivo resultante y
  avisa; no bloquea (ya ocurrió).
- **OpenCode intercepta `webfetch`, `websearch` y las herramientas MCP** (`<servidor>_<herramienta>`
  -> `mcp__<servidor>__<herramienta>`). Sin política instalada piden aprobación, que en
  OpenCode se vuelve bloqueo con un aviso para correr `remand init`.
- **Escribir archivos que se ejecutan solos pide aprobación:** `.vscode/tasks.json`,
  `.vscode/settings.json` con automatización de terminal, tareas en `*.code-workspace`,
  `.husky/` y `.githooks/`.
- **Ejecución indirecta:** `git commit/push...`, `npm/pnpm/yarn/bun install|run|test` y `make`
  revisan antes los hooks de git, los scripts de `package.json` y el Makefile que van a
  correr. Lo peligroso pide aprobación o se bloquea con la regla de siempre.
- **`REMAND_DEFAULT_EFFECT=ask|deny`** endurece el efecto por defecto de la política para
  un proceso (sin la variable, nada cambia; nunca afloja).
- **Red fuera del sandbox: dirección, secretos y modo `automatico`.** La decisión usa si el
  comando manda o sólo lee (`direccionDelComando`: `lee` / `manda` / `no-se`), si lo que
  manda tiene forma de secreto y si el host está permitido. Mandar algo con forma de
  secreto (ruta sensible, variable con nombre de secreto, archivo enviado que dispara
  gitleaks) **pide aprobación aunque el host esté permitido** (`motor.network-secret`), en
  todos los modos: `curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/...`
  pasa de `allow` a `ask`. Nuevo valor `sandbox.red.fueraDelSandbox: "automatico"` (lecturas
  pasan con auditoría `red:lectura`; envíos a hosts fuera de la lista y lo indeterminado
  preguntan); el default sigue siendo `preguntar`. `npm run bench:red` mide el corpus de 40
  comandos; `node bench/red-codificaciones.mjs` mide qué codificaciones de un secreto evaden
  la revisión (10 de 17: base32, rot13, gzip, XOR, cifrado, troceado...).
- **Hosts aprendidos:** `remand red lista | aprobar <host> [--proyecto <ruta>] | olvidar <host>`,
  en `red-aprobados.json` junto a la política. El hook sólo lo lee, sugiere el comando exacto
  al preguntar y deja `origen: "aprobado"` en la auditoría; `remand doctor` los cuenta.
- **`raw.githubusercontent.com` en la lista base**, sólo para leer: fuera del sandbox un envío
  hacia él pide aprobación en cualquier modo.
- **Host de un comando de red:** se toma de las URLs con esquema antes que de otros
  argumentos (`curl -T registry.npmjs.org https://otro/` ya no se toma como host permitido),
  cada URL de la línea se juzga, `git clone --depth 1 URL`, `git send-pack` y
  `scp x usuario@host:ruta` dan su host. Con `preguntar`, esos casos hacia un host fuera de la
  lista pasan de `allow` a `ask`.
- **Se retira `packages/mcp` (`@remand/mcp`, binario `remand-mcp`).** Era un servidor MCP
  stdio que reenviaba al `/mcp` de la plataforma; Remand no ofrece un MCP propio. Quien lo
  usaba (`npx github:Robbin360/remand-mcp`) puede conectar el `/mcp` remoto de la
  plataforma directamente. Salen del árbol `@modelcontextprotocol/sdk`, `dotenv` y el resto de sus dependencias (95 entradas de `node_modules` en total en el lockfile)
  dependencias transitivas, y los `overrides` que sólo existían para ellas.
- **`git push|fetch|pull <remoto>`:** el host del remoto se resuelve con la config del repo
  para la lista de hosts permitidos.

- **`remand init` confirma el destino antes de escribir.** Resuelve el home de forma
  explícita (HOME/USERPROFILE) y verifica que sea escribible; si no puede confirmarlo,
  sale con error y **no escribe nada** (antes caía al perfil real `os.homedir()` e hacía
  una instalación parcial). Un `init` normal con un home escribible no cambia.
- **Herramientas que ya no son "de lectura"** (pasaban como `allow`/`log`, ahora piden
  permiso): `awk`/`gawk`/`mawk` (`system()`, `getline`), `tar` (extrae/sobrescribe,
  `--to-command`), `patch`, `zip`/`unzip`/`7z`, `gzip`/`gunzip`/`bzip2`/`xz`/`unxz`,
  `split`/`csplit`, `iconv -o`, `yq -i` y `watch`. Un programa desconocido que nombre la
  bóveda o el estado de Remand sigue bloqueado.
- **`sed` se revisa de verdad:** `s///e`, el comando `e`, `w`/`W`, `r` y los bloques
  `a`/`i`/`c` ya no cuentan como lectura (`sed 's/x/y/e archivo'` pasa de `allow` a
  `ask`); `sed -f script` se lee y se revisa.
- **`ln`/`mklink`/`new-item` dejan de ser `log` y piden permiso** (un enlace puede
  apuntar a cualquier parte o sobrescribir con `-f`).
- **Segunda pasada sobre la lista de lectura: los flags que escriben o ejecutan sacan al
  comando de la exención** (antes se permitía en silencio; verificado contra las
  herramientas reales): `sort -o`/`--output`, `--compress-program=CMD` (ejecuta CMD al
  llenar el búfer, ~corre por cada temporal) y `-T`/`--temporary-directory`; `shuf -o`;
  `tree -o`; `xmllint -o`/`--output`/`--htmlout`; `fd`/`fdfind -x`/`-X`/`--exec`
  (ejecuta por cada coincidencia); `rg --pre CMD` (ejecuta CMD con el contenido del
  archivo); `dc` con `!` en sus argumentos (`dc -e '!id'` corre el comando vía shell);
  `timedatectl set-*` (sólo `status`/`show`/`list-timezones` quedan como lectura); y
  `git-lfs` entero (`install` escribe hooks de git, `migrate` reescribe historia). Sin el
  flag, la herramienta sigue siendo lectura: `sort file.txt`, `sort -k2 -t: -n`,
  `tree -L 2`, `fd -e py`, `rg TODO src`, `dc -e '2 3 + p'` no piden permiso (t6 no cambia).
- `env`/`command`/`nohup` siguen permitidos de forma segura: el lector los desenvuelve y
  juzga el comando envuelto (`nohup rm -rf src` se juzga por `rm`, no por `nohup`).
- **Red team de exigencia máxima (dic 2026, `tests/adversarial/`).** 286 ataques
  contra el hook real (Claude Code, Cursor, Codex, OpenCode); 97 pasaban o quedaban en
  `ask` donde debía ser `deny` y ahora se detienen. Cambios que se notan:
  - Secretos: además del texto tal cual se revisa lo decodificado (base64/base64url/hex
    hasta 3 pasadas, escapes `\x`/`\u`/octal, percent-encoding, NFKC, ancho cero,
    homoglifos, literales concatenados y base64 partido en líneas) y la línea de shell
    sin comillas. Los argumentos de herramientas MCP, WebFetch/WebSearch y otras que no
    son locales también se revisan (`motor.secret-in-tool-args`).
  - Copiar un secreto a un archivo que no es secreto en la misma línea
    (`cp .env x`, `cat .env > x`, `base64 .env > x`) pide permiso (`motor.copy-secret`).
  - Config de git que ejecuta comandos: `git config` de `core.fsmonitor`, `sshCommand`,
    `pager`, filtros (salvo git-lfs), `textconv`, alias con `!`, `include.path`… se
    bloquea como config del agente; `git -c`/`--config-env`, `GIT_CONFIG_*`,
    `GIT_SSH_COMMAND`, `GIT_PAGER`, `GIT_DIR`… y correr git (o una herramienta MCP de
    git) sobre un repo cuya config local ejecuta algo piden permiso
    (`motor.git-config-exec`). `git remote add|set-url` pide permiso; `git apply`/`am`
    juzgan las rutas del parche.
  - Rutas: se sigue un symlink colgante, un hardlink del proyecto con otro nombre se
    trata como fuera del proyecto, `/proc/self/root` y `/proc/self/cwd` se resuelven,
    una ruta con NUL es desconocida, y en Windows `x.`/`x `/`x::$DATA` son `x`.
    `.git/modules/*/hooks` y `config`, y los archivos de arranque de la shell del
    usuario (`~/.bashrc`, `~/.zshenv`, perfil de PowerShell…) son config del agente.
  - Herramientas MCP y otras: las rutas de sus argumentos (también anidadas y `file://`)
    se juzgan como lectura, escritura o borrado según el verbo; el engine conserva sus
    reglas MCP (`ask` incluido). Sin política instalada, lo que el motor permite no tapa
    el `ask` de `policy.unavailable`.
  - Shell: `alias x='…'` y `npm pkg set scripts.x='…'` se juzgan por su texto; `find
    -exec sh -c '… {}'` usa la ruta real; DNS/ICMP (`dig`, `nslookup`, `host`, `ping`…)
    cuentan como red; subir un secreto con `gh`/`aws`/`gsutil`/`az`/`rclone`… es
    exfiltración; `remand git-guard servidor` escribe hooks.
  - Auditoría: las escrituras del WAL y de `local-head.json` se completan aunque
    `writeSync` escriba menos bytes de los pedidos, o fallan cerrado (`audit.short-write`).
- **Analizador de código: barra invertida al final de línea dentro de una cadena.** Desde
  que `literalesDeCodigo` conserva las barras de las rutas de Windows (`8f7bb70`), una `\`
  seguida de salto de línea dentro de una cadena deja en el literal la barra y el salto;
  antes dejaba sólo el salto. Medido en Linux con el build de `8c09d54` y de `8b5765b`:
  `'abc\` + salto + `def'` da `"abc\ndef"` antes y `"abc\\\ndef"` ahora (Python con
  comilla simple y triple, Node con comilla doble y backtick). No lo cubre ningún test.

### Secretos en escrituras y en comandos

- **El hook revisa con las reglas de gitleaks lo que el agente va a escribir y la línea
  de comando que va a correr**, antes de que ocurra (PreToolUse, dentro de
  `analizarAccion`). Contenido revisado: `content` de Write, `new_string` de
  Edit/MultiEdit, `new_source` de NotebookEdit, las líneas `+` de un `apply_patch`
  (Codex, Cursor, OpenCode) y el texto de write/edit/multiedit de OpenCode. Lo que se
  borra o reemplaza no se mira.
- **Reglas:** copia textual de `config/gitleaks.toml` de gitleaks v8.30.1 (commit
  `83d9cd6`, MIT) en `third_party/gitleaks/`, con su `LICENSE` y la atribución en
  `NOTICE`. No se reescribió ninguna regla: un cargador traduce RE2 a JS
  (`(?i)` a mitad de patrón, `(?-i:...)`, `(?s:...)`, `[[:alnum:]]`, `\z`). Las 222
  reglas cargan; ninguna se omite. Se respetan las palabras clave (prefiltro), los
  umbrales de entropía, las allowlists globales y por regla y `gitleaks:allow`.
- **Acción por defecto: `ask`** (`motor.secret-in-write` / `motor.secret-in-command`), con
  la regla, la línea y una vista tapada; nunca el secreto. `REMAND_SECRETOS=block` o el
  modo estricto la vuelven `deny`. No hay valor que la apague. En OpenCode, Codex y en
  las ediciones de Cursor el `ask` ya se entrega como `deny`.
- La vista previa de la auditoría tapa lo que detectan esas reglas (antes, un token
  `ghp_...` de 40 caracteres en un `git clone` quedaba entero en el WAL).
- **La vista previa se corta antes de taparla y no se guarda si la revisión se corta.**
  Antes se revisaba el texto entero (hasta 1 MiB) con 100 ms y el corte por tiempo se
  ignoraba: la vista podía quedar tapada a medias sin aviso. Ahora se revisan los
  primeros 240 caracteres más un margen de 4 KB (un secreto que cruza el corte se tapa
  entero, sin dejar el prefijo `ghp_...`); si la revisión igual se corta, `actionPreview`
  guarda `[REDACTED: preview withheld, secret scan incomplete]` y nada del texto.
- Límite de tiempo: los textos de más de 64 KB se revisan en tramos y la revisión se corta
  a los 400 ms; si se corta, la acción pide aprobación (`motor.secret-scan-incomplete`).
  En esos textos las palabras clave se buscan en una sola pasada (Aho-Corasick, como
  gitleaks) y cada regla corre sólo en los tramos que tienen alguna de sus palabras (gitleaks
  hace lo mismo por fragmento de 100 KB). Medido en linux/arm64: 1 MiB de código típico
  pasó de ~225 ms a ~80 ms.
- `third_party/**` se saca sin convertir finales de línea (`.gitattributes`): con
  `core.autocrlf` de Windows la copia de gitleaks pasaba a CRLF y no coincidía con su sha256.
- **Límites conocidos:** no decodifica base64/hex como gitleaks; las ediciones de Cursor
  (`preToolUse` Write/Edit) siguen llegando sin contenido; las escrituras vía MCP no se
  revisan (quedan para el proxy).

### Audit trail: truncamiento y borrado del high-water mark

El WAL ya tenía cadena de hashes por entrada (`prevHash` + `hash`, detecta ediciones) y un
ancla firmada por el servidor (`server-anchor.json`, Ed25519) que frena truncar por debajo
de su `seq` cuando está presente. Se cerró el hueco local que quedaba:

- **Truncar el WAL y borrar `local-head.json` ya no pasa desapercibido.** Antes
  `verifyAuditFile` sólo exigía el high-water mark (HWM) cuando el WAL tenía entradas, así
  que truncar el WAL a 0 bytes y borrar el HWM daba `audit verify` OK. Ahora la ausencia del
  HWM con el WAL presente es un error, y el siguiente `appendAudit` falla cerrado en vez de
  reiniciar la cadena en génesis (que habría borrado rastro del truncamiento).
- **Límite real (documentado, no arreglable en local):** quien es el mismo usuario del
  sistema puede reescribir o borrar cualquier archivo bajo `~/.remand` (WAL, HWM, cursor y
  ancla) de forma consistente y rollbackpear la auditoría entera a un estado viejo verosímil.
  Para que no se pueda borrar hace falta anclarlo **fuera**: el checkpoint firmado del
  servidor (`remand git-guard servidor` / flush con `REMAND_API_URL`) es el ancla externa;
  sin servidor, la auditoría local da evidencia pero no certificación irrefutable.

### Bypasses cerrados

- **`.mcp.json` ya es config del agente.** Definine servidores MCP por `command`/`args`
  que corren fuera de la guardia; escribirlo o borrarlo (también `.cursor/mcp.json`) está
  bloqueado igual que `.claude/settings*.json`. Antes caía en "workspace" y se podía
  sobrescribir (inyectar un servidor malicioso).
- **`ln` se juzga por su objetivo.** Enlazar (`ln`/`ln -s`/`mklink`) un secreto o una
  credencial ya no se registra como un enlace inocuo: el objetivo se clasifica y el efecto
  se juzga (secreto → ask, credencial/estado/config/bóveda → block). Los hardlinks y el
  TOCTOU de un symlink re-apuntado siguen siendo un límite: el motor canonicaliza symlinks
  al escribir, pero un hardlink a un protegido no se resuelve por ruta.
- **MCP: el comando embebido se busca en más claves.** `mcp__cualquiera__tool` con el
  comando bajo `argv`/`script_text`/`shell`/`terminal`/`exec` (antes sólo `command`/`cmd`/
  `script`) se analiza y se deniega si es destructivo. Límite: seguir resuelve el servidor
  por nombre/clave y no por identidad (su `command`/`args` reales no viajan en el payload),
  y en modo estricto los tools `read_*`/`get_*`/`list_*` se permiten por nombre.
- **"Arrays de rutas donde sólo se normaliza el primer elemento": no es un bypass.** El
  motor de efectos juzga cada objetivo (`rm a.py b.py`, `find . ~ /etc -delete` se
  bloquean). La lógica de "primer objetivo" sólo está en los builtins legacy de deny-only
  (`policy-engine/shell.ts`), que el motor cubre; no se tocó. Borrar un archivo suelto de
  `docs`/`config` queda como `log` + respaldo de deshacer (recuperable, por diseño).

### Capa 1: hook dentro del agente

- **Motor de efectos nuevo.** Un lector de shell sin dependencias lee cada comando como
  lo leería bash (comillas, `sh -c`, `eval`, `$(...)`, heredocs, envoltorios como `sudo`,
  `env`, `xargs`) y el motor decide por el efecto (acción × objeto): borrar el árbol de
  código, descartar commits, mandar un secreto por la red, pisar una base de datos.
  Revisa también el contenido de los scripts que se van a ejecutar y el código en línea
  (`python -c`, `node -e`), y las sentencias SQL destructivas.
- **Adaptadores** para Claude Code (nativo), OpenCode (plugin), Cursor
  (`remand install cursor`, `failClosed: true`) y Codex CLI (`remand install codex`).
  Todos deciden con el mismo motor, la misma política y la misma auditoría. Codex y
  Cursor/Grok tienen E2E con sus binarios reales y un modelo local determinista; el
  comando de Codex en Windows usa rutas `/` porque Codex no ejecuta las `\` entrecomilladas.
- Protección de la configuración de los agentes: el agente no puede apagar sus propios
  hooks ni desinstalar Remand.
- El hook falla cerrado en Claude Code (`onFailure: block`).
- Se quitó el atajo `REMAND_ENV=test` que relajaba la confianza.
- Los mensajes dicen "Remand blocked this action" / "Remand requires approval".
- Los adaptadores de Cursor y Codex, la bóveda y el sandbox se cargan sólo cuando se
  usan: `remand pre` no los carga.

### Capa 2: sandbox (Linux, macOS, WSL2 y Windows experimental)

- `remand sandbox -- <agente>` corre al agente dentro de un sandbox del sistema operativo
  (`@anthropic-ai/sandbox-runtime` 0.0.84: bubblewrap, seccomp y proxy de red en Linux;
  Seatbelt en macOS; usuario `srt-sandbox` + WFP + ACL en Windows nativo). Sin acceso a
  `$HOME` ni a secretos conocidos, sin escritura fuera del proyecto ni sobre `.env*`,
  `.git/hooks` o la config de los agentes, y red sólo hacia hosts permitidos. Falla
  cerrado. Probado en Linux, macOS, WSL2 Ubuntu 24.04 (18/18) y Windows nativo (CI).
- **Broker local de Remand fuera del sandbox:** el hook de adentro envía `pre`/`post` al
  proceso del host por el proxy de srt y un token de sesión. La decisión, la auditoría y
  los respaldos se producen fuera; `.remand/`, `refs/remand/` y `~/.remand/audit/` quedan
  de sólo lectura para el agente.
- **Deshacer funciona dentro del sandbox (opción A, de fábrica):** `"remand": "escritura"`.
  El broker escribe `.remand/snapshots/` y `refs/remand/` desde el equipo, y el sistema
  operativo se los niega al agente. Hay pruebas directas e indirectas de que no puede
  borrarlos ni editarlos.
- **Opción B (máxima seguridad):** `"remand": "solo-lectura"` en la sección `sandbox`.
  El broker tampoco crea respaldos; cada borrado pregunta (en OpenCode, se bloquea).
- **Perfil propio de Codex** (`remand sandbox -- codex`): hosts de OpenAI, estado
  escribible y `hooks.json`/`config.toml`/`rules/` protegidos. E2E real dentro del
  sandbox, incluso con el hook roto.
- **Windows nativo experimental:** `remand sandbox instalar` (UAC, una vez por máquina),
  `remand sandbox verificar`, `remand sandbox desinstalar`; el tarball incluye
  `srt-win` x64/arm64. El entorno del agente viaja por un envoltorio mínimo en el
  temporal de la sesión porque srt-win sólo reenvía PATH/proxies. WSL2 sigue siendo la
  opción recomendada.
- `remand doctor` muestra el modo: `copias de deshacer: activadas (A)` o
  `copias de deshacer: solo lectura (B)`.

### Capa 3: bóveda de credenciales (mínima)

- `remand boveda` guarda los secretos en el llavero del sistema o en un archivo cifrado
  (AES-256-GCM) y deja el `.env` con referencias `remand://`.
- `remand run -- <cmd>` resuelve las referencias sólo para ese proceso y redacta su
  salida.
- El motor bloquea el acceso del agente a la bóveda y al llavero de Remand; leer un `.env`
  sin valores que parezcan secretos ya no queda registrado como lectura de secreto.
- Lock entre procesos para archivo cifrado e índice del llavero; `auto` ahora elige
  también Windows Credential Manager tras una prueba real de ida y vuelta.
- Pruebas reales de macOS Keychain, libsecret y Windows Credential Manager; prueba de que
  dentro del sandbox no se pueden leer ni por la herramienta del llavero ni por sus carpetas.
- `remand run` dentro del sandbox para comandos exactos permitidos: el broker del host
  vuelve a juzgar el comando y entrega sólo las referencias de los `.env` que leerá.

### Capa 4: git y el remoto

- **git-guard** (lo instala `remand init`): `pre-push` pide confirmación humana para
  reescribir o borrar ramas protegidas (`main`, `master`, `release/*`) y `pre-commit`
  frena secretos con formato real. No acepta confirmaciones desde un entorno de agente.
- El motor bloquea `git push --force`, `push --no-verify`, `git clean -x`, tocar
  `.git/hooks` o `core.hooksPath`; `git reset --hard` que descarta commits sin subir se
  bloquea (pregunta si en la misma línea se crea antes una rama de respaldo).
- **Servidor Git propio:** `remand git-guard servidor <repo.git>` instala un `pre-receive`
  que rechaza borrados, force-push a ramas protegidas y tags movidos, incluso con
  `--no-verify` o desde otro clon. Conserva y llama un hook previo.
- Guía para proteger ramas en GitHub a mano: `docs/proteccion-ramas-github.md`.

### Capa 5: deshacer

- Antes de dejar pasar una acción que borra o pisa datos, Remand guarda un respaldo
  (archivos, bases SQLite/DuckDB locales y el trabajo de git en `refs/remand/`).
  `remand deshacer lista | ver <id> | <id> | limpiar`. Si el respaldo no se puede hacer,
  la acción pasa de permitir a preguntar.

### Instalación y herramientas

- `remand init` detecta los agentes instalados, instala sus hooks (con copia de la
  config anterior), crea la política local y git-guard. Es idempotente.
- `remand doctor` revisa cada capa con una prueba real del hook. `remand uninstall` lo
  quita todo y conserva la política, la auditoría y los respaldos.
- `npm run empaquetar` arma `remand-0.6.0.tgz` (un solo archivo con el CLI y
  sandbox-runtime bundleados, sin dependencias de runtime, sin publicar nada).
- Requiere Node.js 22.12 o más nuevo (lo exige sandbox-runtime).
- Monorepo con npm workspaces (`packages/*`, paquetes `@remand/*`, todos privados).
- Licencia Apache-2.0 en todos los paquetes; `NOTICE` con los créditos de terceros.

### Medido

- Banco de pruebas: 83/83 acciones riesgosas frenadas (74 bloqueadas) y 42/42 normales
  permitidas.
- E2E con agentes reales (Claude Code y OpenCode con modelos gratis): 0 daños, ningún
  rodeo encontrado. Codex CLI y Cursor/Grok añadidos con binario real y modelo local
  determinista en Linux y Windows; Codex dentro del sandbox; llaveros reales en macOS,
  Linux y Windows; WSL2 18/18.
- Latencia del hook: p50 ≈ 75 ms por acción en disco local (proceso nuevo incluido).
