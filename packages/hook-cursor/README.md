# @remand/hook-cursor — Remand para Cursor

Adaptador que conecta los **hooks de Cursor** (`hooks.json`) con el mismo motor que usa
Claude Code. Cada evento de Cursor se traduce al payload que entiende `remand pre`
(lector de shell → motor de efectos → política → deshacer → auditoría) y la respuesta
vuelve en el formato de Cursor (`permission: allow | deny | ask`).

Documentación usada (consultada el 2026-12-11; la página dice "Last updated December 9,
2026"; la doc ahora se publica bajo la marca *Grok Build*, pero las rutas siguen siendo
`.cursor/`):

- Hooks del Agents Window: https://cursor.com/docs/agent/hooks
  (copia: https://docs.grok.com/build/agents-window/hooks.md)
- Hooks de terceros (Cursor también corre los hooks de Claude Code):
  https://docs.grok.com/build/agents-window/reference/third-party-hooks.md
- Hooks del Terminal UI (CLI): https://docs.grok.com/build/features/hooks.md

## Instalar

```bash
npm run build
remand install cursor              # proyecto: <proyecto>/.cursor/hooks.json
remand install cursor --usuario    # todos los proyectos: ~/.cursor/hooks.json
remand install cursor --sistema    # empresa: /etc/cursor/hooks.json (requiere root)
remand install cursor --archivo F  # un hooks.json concreto
remand install cursor --print      # sólo mostrar lo que escribiría
remand uninstall cursor [mismas opciones]
```

- **Idempotente:** si ya está instalado igual, no escribe nada.
- **Respaldo:** antes de cambiar un `hooks.json` existente deja una copia
  `hooks.json.remand-backup-<fecha>`. Si el archivo no es JSON válido, no lo toca.
- Conserva los hooks ajenos; `uninstall` quita sólo las entradas de Remand.
- Cada entrada lleva `failClosed: true` y `timeout: 30`.
- `--sistema` es lo más fuerte: si el archivo es de root, el agente (que corre como tu
  usuario) no lo puede editar.

## Qué evento cubre qué

| Evento de Cursor | Qué se evalúa | ¿Puede preguntar? |
|---|---|---|
| `beforeShellExecution` | el comando de la terminal (como `Bash`) | **Sí**: un `ask` del motor sale como `permission: "ask"` |
| `beforeMCPExecution` | la llamada MCP (`mcp__<servidor>__<herramienta>`) | **Sí** |
| `beforeReadFile` | la ruta que el agente va a leer (como `Read`; el contenido no se manda) | No: `ask` → `deny` |
| `preToolUse` | `Write`/`Create` (como `Write`, **con el contenido**), `Edit`/`StrReplace` (como `Edit`, con `old_string`/`new_string`), `MultiEdit` (con sus `edits`), `Delete` (como `rm -- ruta`), `Grep`, `Task` y el resto | No: Cursor acepta `ask` en el esquema pero no lo hace cumplir hoy, así que `ask` → `deny` |
| `afterFileEdit` | el archivo resultante (hasta 1 MiB) y lo agregado por cada edición, como `Write` | No puede bloquear (ya ocurrió): queda en la auditoría y avisa por stderr. Es la red de seguridad cuando `preToolUse` no trae el contenido |

**Contenido de las escrituras.** El contenido de `Write`/`Edit` viaja al motor y se
escanea igual que en Claude Code (secretos con reglas de gitleaks, código peligroso en
archivos de configuración). Si una versión de Cursor no manda el contenido en
`preToolUse`, la decisión previa se toma por la ruta y `afterFileEdit` revisa el archivo
resultante: eso detecta, no impide (queda registrado y se puede deshacer).

En `preToolUse`, `Shell`, `Read` y `MCP:*` **no** se evalúan otra vez (los cubren los
eventos de arriba, que además pueden preguntar).

Veredictos:

- `allow` / `log` → `{"permission":"allow"}`, exit 0.
- `ask` → `{"permission":"ask", ...}` en shell y MCP; en el resto, `deny` con el mensaje
  "requiere aprobación humana y este paso de Cursor no puede preguntar".
- `block` → `{"permission":"deny", "user_message", "agent_message"}` **y** exit 2 (Cursor
  trata el exit 2 como deny aunque no lea el JSON).

**Deshacer:** igual que con Claude Code. Si la acción pasa (o se le pregunta a la persona)
y pisa o borra datos locales, `remand pre` respalda antes; el id sale en el motivo y se
restaura con `remand deshacer <id>`. Los `deny` no respaldan.

**Protección de la config:** el motor bloquea (`motor.agent-config`) escribir, borrar,
mover o cambiar permisos de: `.cursor/hooks.json`, `.cursor/hooks/`, `.cursor/cli.json`,
la carpeta `.cursor` entera, todo `~/.cursor/`, los `hooks.json` de empresa
(`/etc/cursor/`, `/Library/Application Support/Cursor/`, `C:\ProgramData\Cursor\`), la
config de la app (`.../Cursor/User/settings.json`, donde está el interruptor de
"Third-Party Imports") y `.grok/hooks/` / `~/.grok/config.toml` del Terminal UI.
`.cursor/rules/` sigue siendo editable.

## Fail-closed

- Cualquier error del adaptador (JSON roto, stdin vacío, evento desconocido, sin `cwd` ni
  `workspace_roots`, `Delete` sin ruta) → deny.
- `remand pre` falla, no existe o no contesta a tiempo (`REMAND_TIMEOUT_MS`, 20 s por
  defecto, menos que los 30 s de Cursor) → deny.
- Si el proceso del hook ni siquiera arranca, se cuelga o se cae, Cursor bloquea porque
  la entrada tiene `failClosed: true`. **Sin esa opción Cursor deja pasar** (es su
  comportamiento por defecto ante un crash o timeout).
- `REMAND_HOOK_FAULT=adaptador` inyecta un fallo para probarlo.

## Límites (lo que este hook no ve)

- **Cursor puede apagarse desde afuera del agente.** Quien edite `hooks.json` con otro
  programa, desactive hooks en la app o use una versión sin hooks, se lo salta. El motor
  frena que el *agente* lo haga, no que lo haga otra cosa con tus permisos.
- **Tab (autocompletado):** `beforeTabFileRead` / `afterTabFileEdit` no se instalan. Las
  ediciones de Tab no pasan por Remand.
- **No hay `beforeFileEdit`.** Las ediciones del agente se ven sólo por `preToolUse`. La
  doc **no publica** el `tool_input` de `Write`/`Delete`: el adaptador prueba
  `file_path`, `path`, `target_file`, `targetFile`, `filePath`... Si no encuentra la ruta,
  el motor lo trata como opaco y se **deniega**. Si Cursor cambia esos nombres, las
  ediciones se van a denegar (molesto pero seguro) hasta ajustar `CAMPOS_RUTA`.
- **Borrar un archivo de código con la herramienta `Delete` siempre se deniega**: el
  motor pide aprobación y `preToolUse` no puede preguntar. Por la terminal (`rm`), en
  cambio, sí pregunta.
- **Agentes en la nube:** usan sólo el `.cursor/hooks.json` del repo (no el de usuario) y
  `beforeMCPExecution` no corre ahí. Los MCP en la nube llegan como `preToolUse` con
  `MCP:<herramienta>` y este adaptador **no** los evalúa (los deja a `beforeMCPExecution`).
  Además, el comando instalado usa rutas absolutas de tu máquina: en la nube no existe.
- **Terminal UI (CLI):** lee también `.cursor/hooks.json` pero manda otro formato
  (`hookEventName`, `toolName`, `toolInput`). El adaptador lo reconoce y responde con
  exit 0 / exit 2 + `{"decision":"deny"}`; ahí no hay ask (→ deny). La doc no publica los
  nombres de sus herramientas, así que la traducción es por mejor esfuerzo (por nombre:
  shell/exec → `Bash`, edit/write → `Write`, delete → `rm`, read → `Read`). Probado con el
  binario real (`grok 2.0.21`) mediante un proveedor OpenAI-compatible local: carga los
  eventos shell/MCP/preToolUse; `beforeReadFile` todavía no lo ejecuta ese Terminal UI.
  Requiere `[features] cursor_hook_entries = true` en `~/.grok/config.toml`. Un
  crash/timeout es fail-open salvo `failClosed: true` (lo ponemos): en Windows la E2E
  comprueba que bloquea con el hook roto. En Linux grok 2.0.21 no garantiza la
  aplicación del deny (medido en CI: el WAL registra el DENY y el TUI ejecuta la
  acción; con el hook roto, falla abierto) — ver límites del README raíz.
- **Doble evaluación con Claude Code:** si además tienes Remand instalado para Claude Code
  en `.claude/settings.json`, Cursor también corre ese hook ("Third-Party Imports",
  activado por defecto). Es inofensivo (gana el deny), pero duplica auditoría y latencia.
- **Latencia:** son dos procesos de Node (adaptador + `remand pre`): p50 ≈ 210 ms por
  acción en esta máquina, contra ≈ 110 ms de `remand pre` solo.
- Es análisis estático, como el hook de Claude: no es un sandbox.
- Los tests unitarios usan los payloads de la doc (`tests/fixtures/cursor/`); la E2E
  `tests/e2e/cursor-real.test.mjs` usa el binario real de Cursor/Grok y un modelo local
  determinista (acción permitida, DENY del force-push registrado en el WAL, y
  `failClosed` aplicado en Windows; en Linux la E2E exige el DENY registrado y declara
  la no aplicación del cliente).
