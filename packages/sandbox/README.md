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
(Apache-2.0, versión fija 0.0.83, incluido en el bundle del CLI), el mismo motor que usa
Claude Code para su sandbox: bubblewrap + seccomp + un proxy de red en Linux, Seatbelt en
macOS.

**Si el sandbox no se puede armar, el agente NO arranca** (falla cerrado). Nunca se corre
"sin jaula" en silencio.

---

## Qué permite y qué no (configuración de fábrica)

| Cosa | Dentro del sandbox |
|---|---|
| Archivos del proyecto | se leen y se escriben |
| `.env`, `.env.*` del proyecto | se leen, **no se escriben** (ni se crean `.env` / `.env.local`) |
| `.remand/` del proyecto (respaldos de deshacer) | sólo `.remand/snapshots/` se escribe, para que deshacer funcione adentro; el manifiesto de instalación y el `.gitignore` **no** (ver [Deshacer dentro del sandbox](#deshacer-dentro-del-sandbox-a-o-b)) |
| `.git/` | commits y ramas sí (también `refs/remand/`, donde deshacer guarda el trabajo de git); `hooks/`, `config`, `info/` **no** |
| Config de agentes en el proyecto (`.claude/settings*.json`, `.claude/hooks`, `opencode.json(c)`, `.opencode/plugins`...) | **no se escribe**, de todos los agentes, aunque no exista todavía |
| `$HOME` | **invisible**, salvo herramientas (`.nvm`, `.cargo`, cachés de npm/pip...) y las carpetas del agente |
| `~/.ssh`, `~/.aws`, `~/.config/gh`, `.netrc`, `.npmrc`, llaveros, perfiles de navegador | **nunca se leen**, en ningún modo |
| Config del agente en `$HOME` (`~/.claude/settings*.json`, `~/.config/opencode/plugins` donde vive el plugin de Remand...) | **no se escribe** |
| Estado del agente en `$HOME` (`~/.claude/`, `~/.local/share/opencode`, `~/.config/opencode` salvo lo de arriba) | se escribe |
| `~/.remand` | se lee la política; sólo `audit/` se escribe (el hook de adentro deja su auditoría en el equipo) |
| La bóveda (`~/.remand/boveda`, o `REMAND_BOVEDA_DIR` y `REMAND_BOVEDA_LLAVE`) | **ni se lee ni se escribe**: con la llave y el archivo cifrado se podría descifrar todo |
| Hooks de Cursor y Codex en el proyecto (`.cursor/hooks.json`, `.cursor/mcp.json`, `.codex/hooks.json`, `.codex/config.toml`) | **no se escriben** |
| Red | sólo la API del modelo del agente y los registros de paquetes (npm, PyPI); el resto se niega |
| Variables de entorno que parecen secretos (`*_TOKEN`, `*_SECRET`, `AWS_*`, `GITHUB_*`, `SSH_AUTH_SOCK`...) | **se quitan**; pasa la llave del modelo del agente |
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

Probado en CI (Linux y macOS): `opencode models` y `claude -p` arrancan dentro del
sandbox, y escribir cualquiera de las rutas protegidas falla.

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
  "red": { "permitir": ["api.miempresa.com", "*.cdn.example.com"], "denegar": [], "porDefecto": true },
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
| `remand` | `escritura` (fábrica, A) / `solo-lectura` (B) | `solo-lectura`: `.remand/` y `refs/remand/` intocables; sin respaldo, cada borrado pregunta (en OpenCode, se bloquea) |
| `entorno` | `filtrar` (fábrica) / `heredar` | `heredar`: pasan todas las variables |

Una clave desconocida o un valor inválido es un **error** (un typo no afloja nada en
silencio). Para una sola sesión: `--permitir-host <host>`.

### Deshacer dentro del sandbox (A o B)

El hook de Remand corre **dentro** del sandbox y guarda los respaldos de deshacer en el
proyecto (`.remand/snapshots/` y `refs/remand/`). Hay dos modos:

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

Con A se abre lo mínimo: sólo `.remand/snapshots/` y `refs/remand/`. El manifiesto de
instalación (`.remand/instalacion.json`), el `.gitignore` de `.remand/` y cualquier otra
cosa que ya esté en `.remand/` siguen de sólo lectura; la política, la bóveda y la config
de hooks siguen igual que en B. `remand sandbox` crea `.remand/snapshots/` y su
`.gitignore` antes de arrancar, así que los respaldos nunca aparecen en `git status`.

**Riesgo de A, dicho claro:** el agente corre en el mismo sandbox que el hook, así que el
sistema operativo no le impide escribir en `.remand/snapshots/` ni en `refs/remand/`. Los
intentos directos (`rm -rf .remand`, editar un respaldo, `git update-ref -d
refs/remand/...`, `mv`, `sed -i`, `truncate`, `ln -sf`...) los bloquea el hook antes de
ejecutarse (hay pruebas de regresión). Pero en teoría un truco indirecto que el hook no
reconozca podría alterar o borrar un respaldo. Si eso importa más que poder deshacer
adentro, usa B.

---

## Plataformas

| Plataforma | Cómo | Estado |
|---|---|---|
| Linux (x86-64, arm64) | bubblewrap + seccomp + socat (proxy de red) + ripgrep | **Probado** en CI (`ubuntu-latest`): 18 pruebas de integración reales pasan |
| WSL2 | igual que Linux | Sin probar (debería andar igual; WSL1 no sirve) |
| macOS | Seatbelt (`sandbox-exec`) vía sandbox-runtime | **Probado** en CI (`macos-latest`): pruebas de integración reales pasan |
| Windows nativo | — | **No soportado**: `remand sandbox` se niega y sugiere WSL2 |

En Linux hacen falta `bwrap`, `socat` y `rg` en el `PATH`, y que el kernel permita
crear *user namespaces*. `remand sandbox verificar` dice exactamente qué falta.

---

## Límites (honestos)

Lo que este sandbox **no** resuelve:

1. **La API del modelo puede recibir todo lo que el agente puede leer.** El agente
   manda su contexto al modelo; si leyó un archivo del proyecto (o un `.env`, que se
   puede leer), eso puede viajar al proveedor del modelo. El sandbox no lo ve.
2. **El proxy filtra por host, no por contenido.** Hacia un host permitido (la API del
   modelo, npm) se puede mandar cualquier cosa.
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
7. **La auditoría (WAL) la puede alterar el agente.** `~/.remand/audit/` tiene que ser
   escribible para que el hook de adentro anote sus decisiones. El agente puede escribir
   ahí también. La cadena de hashes detecta una edición, pero no la impide; para que
   no se pueda borrar hace falta el anclaje en el servidor o un usuario aparte.
8. **Con A (fábrica), los respaldos de deshacer no están protegidos por el sistema
   operativo**, sólo por el hook: un truco indirecto que el hook no reconozca podría
   alterarlos. Los intentos directos se bloquean. Con B quedan intocables, pero entonces
   cada borrado pregunta (en OpenCode, se bloquea). Ver
   [Deshacer dentro del sandbox](#deshacer-dentro-del-sandbox-a-o-b).
9. **Sin sockets Unix, sin sandboxes anidados, sin "permitir siempre".** Docker, el
   agente SSH, D-Bus y similares no funcionan adentro. No se puede crear otro *user
   namespace* adentro (por eso no se puede correr `remand sandbox` dentro de otro). No
   hay forma de aprobar un host "para siempre" desde adentro: se agrega a la política.
10. **La bóveda no está disponible adentro.** `remand run -- <cmd>` no funciona dentro
    del sandbox (no puede leer la bóveda, y el llavero del sistema necesita D-Bus o
    sockets que el sandbox corta). Los comandos que necesitan secretos se corren afuera.
11. **Cursor y Codex no tienen perfil propio.** `remand sandbox -- codex` corre con el
    perfil genérico: sin los hosts de su API ni su carpeta de estado, así que hay que
    agregarlos en la política (`red.permitir`, `archivos.escribir`). Cursor es una app
    de escritorio y no se lanza así.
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
src/ejecutar.ts   arma el sandbox, lanza el comando, falla cerrado, limpia
packages/cli/src/sandbox.ts   el subcomando `remand sandbox`
```

Pruebas: `tests/unit/sandbox-politica.test.mjs` (la política generada, sin sandbox) y
`tests/integration/sandbox.test.mjs` (comandos reales dentro del sandbox; se saltan con
el motivo exacto si la máquina no puede armarlo).
