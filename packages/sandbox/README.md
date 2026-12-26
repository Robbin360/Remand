# @remand/sandbox — capa 2: el agente corre dentro de una jaula del sistema operativo

El hook (capa 1) le pregunta a Remand antes de cada acción. Pero el hook corre como el
mismo usuario que el agente: si el agente lo desactiva, edita su config o encuentra una
forma de ejecutar algo que el hook no ve, la capa 1 no alcanza.

`remand sandbox` lanza al agente **debajo** de un sandbox del sistema operativo. Ahí el
sistema mismo se niega: aunque el agente quiera, no puede leer tus llaves SSH, escribir
fuera del proyecto, editar la config que carga a Remand ni hablar con un servidor que no
esté en la lista.

```sh
remand sandbox -- claude           # Claude Code dentro del sandbox
remand sandbox -- opencode         # OpenCode dentro del sandbox
remand sandbox verificar           # ¿se puede armar acá? (no ejecuta nada)
remand sandbox mostrar -- claude   # qué se permitiría y qué no (no ejecuta nada)
remand sandbox config mi.json      # guarda la sección "sandbox" en la política local
```

Usa [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)
(Apache-2.0, versión fija 0.0.84, incluido en el bundle del CLI), el mismo motor que usa
Claude Code para su sandbox: bubblewrap + seccomp + un proxy de red en Linux, Seatbelt en
macOS y, en Windows nativo (experimental), un usuario `srt-sandbox` con WFP y ACL.

**Si el sandbox no se puede armar, el agente NO arranca** (falla cerrado). Nunca se corre
"sin jaula" en silencio.

---

## Qué permite y qué no (configuración de fábrica)

| Cosa | Dentro del sandbox |
|---|---|
| Archivos del proyecto | se leen y se escriben |
| `.env`, `.env.*` del proyecto | se leen, **no se escriben** (ni se crean `.env` / `.env.local`) |
| `.remand/` del proyecto (respaldos de deshacer) | **no se escribe**; el proceso de Remand fuera del sandbox crea los respaldos (ver [Deshacer dentro del sandbox](#deshacer-dentro-del-sandbox-a-o-b)) |
| `.git/` | commits y ramas sí; `refs/remand/`, `hooks/`, `config` e `info/` **no** |
| Config de agentes en el proyecto (`.claude/settings*.json`, `.claude/hooks`, `opencode.json(c)`, `.opencode/plugins`...) | **no se escribe**, de todos los agentes, aunque no exista todavía |
| `$HOME` | **invisible**, salvo herramientas (`.nvm`, `.cargo`, cachés de npm/pip...) y las carpetas del agente |
| `~/.ssh`, `~/.aws`, `~/.config/gh`, `.netrc`, `.npmrc`, llaveros, perfiles de navegador | **nunca se leen**, en ningún modo |
| Config del agente en `$HOME` (`~/.claude/settings*.json`, `~/.config/opencode/plugins` donde vive el plugin de Remand...) | **no se escribe** |
| Estado del agente en `$HOME` (`~/.claude/`, `~/.local/share/opencode`, `~/.config/opencode` salvo lo de arriba) | se escribe |
| `~/.remand` | se lee la política y la auditoría; **nada se escribe desde adentro** (el broker escribe en el equipo) |
| La bóveda (`~/.remand/boveda`, o `REMAND_BOVEDA_DIR` y `REMAND_BOVEDA_LLAVE`) | **ni se lee ni se escribe**: con la llave y el archivo cifrado se podría descifrar todo |
| Hooks de Cursor y Codex en el proyecto (`.cursor/hooks.json`, `.cursor/mcp.json`, `.codex/hooks.json`, `.codex/config.toml`) | **no se escriben** |
| Red | lista estricta: la API del modelo del agente y la lista base (`registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`, `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`) más `red.permitir` y `red.proyectos`; el resto se niega (también DNS directo, IPv6, IP literales, loopback del equipo y 169.254.169.254) |
| Variables de entorno | **lista de permitidas**: pasan `PATH`, `HOME`, `LANG`, `TERM`, `LC_*`, `NODE_*`, configuración de herramientas y la llave del modelo del agente; el resto se quita (también `HTTP_PROXY` del equipo y cualquier variable cuyo **valor** parezca una credencial según las reglas de gitleaks, aunque el nombre sea inocente) |
| `/tmp` | cada sesión tiene su propio temporal, que se borra al salir |

`remand sandbox mostrar -- <agente>` imprime exactamente esta lista para tu proyecto.

### Primer arranque de cada agente

Una carpeta que no existe no se puede montar escribible. Por eso, al ejecutar (nunca con
`mostrar` o `verificar`), Remand crea antes lo que el agente va a necesitar:

- **Claude Code:** `~/.claude/` y un `~/.claude/settings.json` con `{}` si no existía.
  Si el proyecto tiene `.claude/` sin `settings.json` / `settings.local.json`, los crea
  con `{}` **sólo durante la sesión** y los borra al salir si nadie los cambió. Motivo:
  un archivo protegido que no existe se tapa con `/dev/null`, y Claude Code se niega a
  leer un settings que "no es un archivo normal" (avisa y lo ignora).
- **OpenCode:** `~/.config/opencode/`, `~/.local/share/opencode/`,
  `~/.local/state/opencode/`, `~/.cache/opencode/` y `.opencode/` en el proyecto.
  OpenCode escribe ahí en su primer arranque (`.gitignore`, `package.json`,
  `node_modules`). Esas carpetas quedan escribibles **menos** lo que carga código o
  cambia permisos: `opencode.json(c)`, `config.json`, `plugin(s)/`, `tool(s)/`,
  `agent(s)/`, `command(s)/`, `mode(s)/`. El plugin de Remand vive en
  `~/.config/opencode/plugins/`, así que queda intocable.

- **Codex:** `~/.codex/` se crea y puede escribir su estado, pero `hooks.json`,
  `config.toml`, `requirements.toml` y `rules/` quedan protegidos.

Probado en CI (Linux y macOS) y WSL2: `opencode models`, `claude -p` y Codex CLI real
arrancan dentro del sandbox, y escribir cualquiera de las rutas protegidas falla.

`remand doctor` arma el sandbox de verdad (sin ejecutar nada) y dice si se puede usar
en esta máquina; `remand estado` sólo mira que estén los programas.

---

## Configuración

Vive en la sección `sandbox` de `~/.remand/policies.json`, **no en el proyecto** (todo lo
que está en el proyecto lo puede escribir el agente). Queda cubierta por el hash de la
política (o por la firma del servidor, en modo estricto): si alguien la edita a mano sin
recalcular, la política deja de valer y el sandbox no arranca.

```json
{
  "red": {
    "permitir": ["api.miempresa.com", "*.cdn.example.com"],
    "denegar": [],
    "porDefecto": true,
    "proyectos": { "~/trabajo/api": ["staging.miempresa.dev"] },
    "fueraDelSandbox": "preguntar"
  },
  "archivos": { "escribir": ["~/datos-de-prueba"], "noEscribir": ["db/prod.sqlite"], "noLeer": [], "leer": ["~/.config/mi-herramienta"] },
  "hogar": "oculto",
  "git": "escritura",
  "env": "solo-lectura",
  "remand": "escritura",
  "entorno": "filtrar",
  "entornoPermitir": ["MI_VARIABLE_TOKEN"]
}
```

| Clave | Valores | Qué cambia |
|---|---|---|
| `hogar` | `oculto` (fábrica) / `lista-negra` | `lista-negra` deja ver `$HOME` salvo los secretos conocidos |
| `git` | `escritura` (fábrica) / `solo-lectura` | `solo-lectura`: `.git` intocable (no hay commits) |
| `env` | `solo-lectura` (fábrica) / `oculto` | `oculto`: los `.env*` ni se leen |
| `remand` | `escritura` (fábrica, A) / `solo-lectura` (B) | A: el broker crea respaldos fuera y el agente sólo lee; B: no se crean, cada borrado pregunta (en OpenCode, se bloquea) |
| `entorno` | `filtrar` (fábrica) / `heredar` | `filtrar`: lista de permitidas + revisión del valor; `heredar`: pasan todas las variables |
| `entornoPermitir` | lista de nombres | variables extra que pasan aunque no estén en la lista (su valor se pasa tal cual) |
| `red.porDefecto` | `true` (fábrica) / `false` | `false`: ni la API del agente ni la lista base; sólo lo que pongas en `permitir` |
| `red.permitir` / `red.denegar` | hosts (`api.x.com`, `*.x.com`, `host:puerto`) | `denegar` gana sobre todo |
| `red.proyectos` | `{ "<ruta absoluta o ~/...>": ["host", ...] }` | hosts extra sólo para esa carpeta y lo que tenga dentro. Viven en la política (fuera del proyecto), nunca en un archivo del proyecto |
| `red.fueraDelSandbox` | `preguntar` (fábrica) / `registrar` / `automatico` | sólo el hook, **fuera** de `remand sandbox`: `preguntar`, un comando de shell a un host fuera de la lista pide aprobación (`ask`; donde el agente no puede preguntar, se niega). `registrar` vuelve al comportamiento anterior: se permite y queda en la auditoría. `automatico` decide también por la dirección: las lecturas pasan (auditoría `red:lectura`), un envío a un host fuera de la lista y lo indeterminado preguntan. En los tres, mandar algo con forma de secreto pregunta aunque el host esté permitido. Hosts aprendidos: `remand red aprobar|lista|olvidar` (archivo `red-aprobados.json` junto a la política). Detalle en el [README](../../README.md#red-fuera-del-sandbox) |

**Red: hook y sandbox usan la misma lista.** Dentro de `remand sandbox` la red del sistema
operativo niega lo que no está en la lista (`strictAllowlist` de srt) y el hook lo dice
antes con un `deny` (aprobar no abriría la red). Fuera del sandbox no hay control de red
del sistema: el hook pide aprobación (`ask`). Además, fuera del sandbox, mandar una
variable con nombre de secreto (`$GITHUB_TOKEN`, `${API_KEY}`) a un host que sólo se
conoce al ejecutar pide aprobación, y cualquier comando que use `REMAND_BROKER_URL` o
`REMAND_BROKER_TOKEN` se niega (sólo el hook habla con el broker).

**Broker y auditoría.** Las entradas que el hook escribe a pedido de un proceso dentro del
sandbox llevan `via: "sandbox-broker"` y `sandboxSession` (dentro de la cadena de hashes).
El broker limita los pedidos (ráfaga 120, 30 por segundo, 8 simultáneos; lo que exceda
recibe 429 y esa acción se bloquea). El token del broker no se puede ocultar del agente
(mismo usuario, mismo sandbox): estas dos medidas son la mitigación.

Una clave desconocida o un valor inválido es un **error** (un typo no afloja nada en
silencio). Para una sola sesión: `--permitir-host <host>`.

### Deshacer dentro del sandbox (A o B)

El hook de Remand corre **dentro** del sandbox, pero la decisión y los efectos se
ejecutan en un proceso de Remand **fuera** del sandbox. Ése guarda los respaldos en el
proyecto (`.remand/snapshots/` y `refs/remand/`) y la auditoría en `~/.remand/audit/`.
Hay dos modos:

| Modo | Valor | Qué pasa con `rm docs/a.md` adentro |
|---|---|---|
| **A** (fábrica) | `"remand": "escritura"` | Se permite con respaldo; `remand deshacer <id>` lo restaura. Igual en Claude Code y en OpenCode |
| **B** (máxima seguridad) | `"remand": "solo-lectura"` | No se puede guardar el respaldo: Claude Code **pregunta**; OpenCode, que no sabe preguntar, **bloquea** |

Para pasar a B, una línea en la sección `sandbox`:

```json
{ "remand": "solo-lectura" }
```

guardada con `remand sandbox config mi.json` (recalcula el hash de la política). Para
volver a A, quitar la línea o poner `"remand": "escritura"`. `remand doctor` dice cuál
está activo: `copias de deshacer: activadas (A)` o `copias de deshacer: solo lectura (B)`.

Con A, el agente no necesita escribir `.remand/snapshots/` ni `refs/remand/`: esos
respaldos los crea fuera y el sistema operativo los deja de sólo lectura dentro. El
manifiesto de instalación (`.remand/instalacion.json`), el `.gitignore` de `.remand/`, la
política, la bóveda y la config de hooks siguen igual que en B. `remand sandbox` crea
`.remand/snapshots/` y su `.gitignore` antes de arrancar, así que los respaldos nunca
aparecen en `git status`.

Con B, el proceso de afuera tampoco crea respaldos: la acción que los necesitaría se
escala a `ask` (en OpenCode, `deny`). La diferencia entre A y B es si Remand guarda el
respaldo, no si el agente puede tocar uno.

---

## Plataformas

| Plataforma | Cómo | Estado |
|---|---|---|
| Linux (x86-64, arm64) | bubblewrap + seccomp + socat (proxy de red) + ripgrep | **Probado** en CI (`ubuntu-latest`) y WSL2 Ubuntu 24.04: 18 pruebas de integración reales pasan |
| WSL2 | igual que Linux | **Probado** (Ubuntu 24.04, kernel WSL2 6.18): 18/18; WSL1 no sirve |
| macOS | Seatbelt (`sandbox-exec`) vía sandbox-runtime | **Probado** en CI (`macos-latest`): pruebas de integración reales pasan |
| Windows nativo | usuario `srt-sandbox` + WFP + ACL (backend experimental de sandbox-runtime) | **Probado** en CI (`windows-latest`) tras `remand sandbox instalar` (UAC); requiere instalación única por máquina |

En Linux hacen falta `bwrap`, `socat` y `rg` en el `PATH`, y que el kernel permita
crear *user namespaces*. En Windows, `remand sandbox instalar` crea el usuario de sandbox
y los filtros WFP (un aviso de UAC); `remand sandbox desinstalar` los quita. La
instalación por defecto concede lectura de las herramientas del perfil al usuario de
sandbox; `remand sandbox instalar --sin-perfil` es más privado, pero las herramientas
instaladas en el perfil (nvm/fnm, winget/Scoop por usuario) dejan de ser legibles salvo
que se agreguen en `archivos.leer`. El ejecutable lanzado con `remand sandbox -- ...`
siempre se concede a sí mismo, dentro o fuera del perfil. `remand sandbox verificar`
dice exactamente qué falta.

---

## Límites (honestos)

Lo que este sandbox **no** resuelve:

1. **La API del modelo puede recibir todo lo que el agente puede leer.** El agente
   manda su contexto al modelo; si leyó un archivo del proyecto (o un `.env`, que se
   puede leer), eso puede viajar al proveedor del modelo. El sandbox no lo ve.
2. **El proxy filtra por host, no por contenido.** Hacia un host permitido (la API del
   modelo, npm, GitHub) se puede mandar cualquier cosa: la lista base es un canal
   residual (por ejemplo, un gist o un issue en `api.github.com`). Quita la lista base
   con `red.porDefecto: false` si el proyecto no la necesita.
3. **Los programas que ignoran `HTTP_PROXY` no tienen red.** No es un agujero (quedan sin
   red), pero algunas herramientas fallan raro adentro.
4. **Con `git: "escritura"`, el agente puede borrar `.git/objects`.** Puede romper el
   historial local (no el remoto). Para eso están la capa 4 (protección del remoto) y
   `git: "solo-lectura"` si el trabajo no necesita commits.
5. **Las protecciones se fijan al arrancar.** Un `.env.staging` creado durante la
   sesión no queda protegido hasta la próxima (los `.env` y `.env.local` sí, aunque no
   existan).
6. **Lo que se escribe en `$HOME` oculto se pierde.** Con `hogar: "oculto"`, `$HOME` es
   memoria temporal: lo que una herramienta guarde ahí (fuera de las carpetas del
   agente y las cachés) desaparece al salir.
7. **La auditoría la puede alterar otro proceso con tu usuario fuera del sandbox.** El
   agente de adentro ya no puede escribir `~/.remand/audit/`: el broker corre fuera y
   escribe la WAL en el equipo. La cadena de hashes detecta ediciones ajenas; para que ni
   siquiera tu usuario pueda borrarlas, hace falta el anclaje en el servidor.
8. **Con A (fábrica), los respaldos de deshacer también los protege el sistema operativo
   dentro del sandbox:** `.remand/` y `refs/remand/` son de sólo lectura; el broker los
   escribe fuera. Con B no se crean, y cada borrado pregunta (en OpenCode, se bloquea).
   Ver [Deshacer dentro del sandbox](#deshacer-dentro-del-sandbox-a-o-b).
9. **Sin sockets Unix, sin sandboxes anidados, sin "permitir siempre".** Docker, el
   agente SSH, D-Bus y similares no funcionan adentro. No se puede crear otro *user
   namespace* adentro (por eso no se puede correr `remand sandbox` dentro de otro). No
   hay forma de aprobar un host "para siempre" desde adentro: se agrega a la política.
10. **La bóveda sigue sin poder leerse adentro, pero `remand run` sí funciona para los
    comandos permitidos.** El broker del host vuelve a juzgar el comando exacto
    `remand run -- ...` y entrega sólo las referencias que estén en los `.env` que ese
    comando leerá. Un `remand run` que pediría aprobación sigue bloqueado: o se permite
    el comando exacto con `remand boveda permitir`, o se corre fuera del sandbox.
11. **Cursor no se lanza con `remand sandbox`** (es una app de escritorio; su Terminal
    UI tiene hooks propios). Codex sí tiene perfil propio y E2E dentro del sandbox; su
    fail-open ante un hook que no arranca queda contenido por el sistema operativo.
12. **No se puede recompilar Remand dentro de su propio sandbox** si está instalado
    dentro del proyecto: su carpeta de instalación queda protegida (y Remand avisa).
13. **Si el proceso muere de golpe (SIGKILL),** pueden quedar en el proyecto archivos o
    carpetas vacíos que bubblewrap usó como "tapas" (`.bashrc`, `.mcp.json`...). Al
    terminar normal se borran solos, y mientras dura la sesión git los ignora.

---

## Diseño

```
src/config.ts     sección "sandbox" de la política: validación estricta y valores de fábrica
src/perfiles.ts   qué necesita cada agente (hosts, carpetas, variables) y listas de secretos
src/politica.ts   config de Remand -> config de sandbox-runtime (función pura sobre el disco)
src/broker.ts     proceso HTTP local fuera del sandbox (hook, auditoría y respaldos en el host)
src/ejecutar.ts   arma el sandbox, lanza el comando, falla cerrado, limpia
packages/cli/src/sandbox.ts   el subcomando `remand sandbox`
```

El hook de adentro no decide por su cuenta ni escribe estado: envía la entrada al broker
por el proxy de srt, con un token aleatorio de la sesión. El broker sólo acepta `pre` y
`post`, ejecuta el mismo binario en el equipo y devuelve su salida/código; no expone la
auditoría, los respaldos ni la bóveda para lectura, edición o restauración.

Pruebas: `tests/unit/sandbox-politica.test.mjs` (la política generada, sin sandbox),
`tests/integration/sandbox.test.mjs` (comandos reales dentro del sandbox),
`tests/integration/sandbox-windows.test.mjs` (backend nativo de Windows),
`tests/integration/boveda-sandbox-llavero.test.mjs` (llavero real negado adentro) y
`tests/e2e/codex-sandbox-real.test.mjs` (Codex real dentro del sandbox; se saltan con el
motivo exacto si la máquina no puede armarlo).
