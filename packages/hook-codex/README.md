# @remand/hook-codex — Remand para OpenAI Codex CLI

Adaptador que conecta el hook **PreToolUse de Codex CLI** con el mismo motor que usa
Claude Code. Cada llamada a herramienta se traduce al payload que entiende `remand pre`
(lector de shell → motor de efectos → política → deshacer → auditoría) y el veredicto
vuelve con el contrato de Codex: exit 0 deja pasar, exit 2 con el motivo en stderr
bloquea.

Documentación usada (consultada el 2026-12-11):

- Hooks: https://developers.openai.com/codex/hooks
- Esquema exacto de entrada/salida de PreToolUse:
  https://github.com/openai/codex/blob/main/codex-rs/hooks/schema/generated/pre-tool-use.command.input.schema.json
  y `pre-tool-use.command.output.schema.json` en la misma carpeta.
- Reglas (`execpolicy`), como complemento: https://developers.openai.com/codex/rules

Verificado con `@openai/codex` 0.178.0 (npm, sin cuenta ni clave):
`remand install codex`, `codex app-server` → `hooks/list` y turnos reales de
`codex exec` contra un servidor Responses local determinista. La E2E comprueba que una
acción benigna corre y queda auditada, que `git push --force` se bloquea antes de ejecutar
git, y el límite de Codex: si el hook no arranca, Codex deja pasar. En Windows el comando
del hook usa rutas `/` porque Codex no ejecuta las rutas `\` entrecomilladas (fallarían y
quedaría fail-open). En CI corre en Linux y Windows con `CODEX_BIN`; dentro de
`remand sandbox -- codex` también hay E2E real.

## Instalar

```bash
npm run build
remand install codex               # usuario: $CODEX_HOME/hooks.json (o ~/.codex/hooks.json)
remand install codex --proyecto    # <proyecto>/.codex/hooks.json (sólo si el proyecto es de confianza)
remand install codex --sistema     # /etc/codex/hooks.json (requiere root; Codex lo trata como "managed")
remand install codex --archivo F
remand install codex --print       # sólo mostrar lo que escribiría
remand uninstall codex [mismas opciones]
```

- **Idempotente**, conserva los hooks ajenos, `uninstall` quita sólo el grupo de Remand.
- **Respaldo** `hooks.json.remand-backup-<fecha>` antes de cambiar un archivo existente;
  si no es JSON válido, no lo toca. **No toca `config.toml`**: sólo lo lee para avisar si
  tiene `[features] hooks = false` o `allow_managed_hooks_only = true`.
- Entrada instalada: `PreToolUse` sin `matcher` (todas las herramientas), `timeout: 30`,
  `statusMessage: "Remand revisa la acción"`.

**Paso obligatorio después de instalar (usuario o proyecto):** abre Codex, entra a
`/hooks` y aprueba el hook de Remand. Codex guarda la confianza contra el hash de la
definición: hasta que lo apruebes, y otra vez cada vez que cambie (p. ej. si mueves el
repo), **el hook no corre y Remand no protege nada**. Con `--sistema` no hace falta: los
hooks de sistema son "managed" y ya vienen confiados por política.

## Qué cubre

| Herramienta de Codex | Qué se evalúa |
|---|---|
| `Bash` (incluye `exec_command` / unified exec; y `shell` con argv del formato viejo) | el comando, con `workdir` si viene |
| `apply_patch` (el parche viaja en `tool_input.command`) | cada archivo: `Delete File` y el origen de un `Move to` como `rm` juntos; `Add`/`Update`/destino como `Write` |
| MCP (`mcp__servidor__herramienta`) | la llamada, con sus argumentos |
| otras funciones locales (`update_plan`, `spawn_agent`...) | pasan por el motor con su nombre |

Veredictos:

- `allow` / `log` → exit 0, sin salida.
- `block` → exit 2, motivo en stderr (Codex se lo devuelve al modelo).
- `ask` → **exit 2 (deny)** con "requiere aprobación humana y Codex no puede preguntar
  desde un hook". Codex *parsea* `permissionDecision: "ask"` pero no lo soporta: marca el
  hook como fallido **y deja correr la herramienta**. Por eso nunca se manda ask.

**Deshacer:** igual que con Claude Code; si la acción pasa y pisa o borra datos locales,
se respalda antes (`remand deshacer lista`). Si Codex manda `review_only: true` (una
revisión que no ejecuta nada), se decide igual pero sin respaldo.

**Protección de la config:** el motor bloquea (`motor.agent-config`) escribir, borrar,
mover o cambiar permisos de cualquier cosa bajo una carpeta `.codex/` (proyecto o
`~/.codex/`: `config.toml`, `hooks.json`, `rules/`, `requirements.toml`), bajo
`$CODEX_HOME`, `/etc/codex/` y `%ProgramData%\OpenAI\Codex\`. Ahí es donde se apagan los
hooks (`[features] hooks = false`) o se aflojan sandbox y aprobaciones.

## Fail-closed (lo que controla Remand)

- JSON roto, stdin vacío, evento que no es PreToolUse, sin `cwd`, `Bash` sin comando → deny.
- `remand pre` falla, no existe o no contesta en `REMAND_TIMEOUT_MS` (20 s, menos que los
  30 s del hook) → deny.
- `REMAND_HOOK_FAULT=adaptador` inyecta un fallo para probarlo.

## Límites (lo que este hook no ve o no puede garantizar)

- **Codex es fail-open ante un hook roto.** Si el proceso del hook no arranca (p. ej. se
  borró Node o el repo), se cae sin exit 2, devuelve algo ilegible o pasa el timeout,
  Codex **deja correr** la herramienta. Codex no tiene un `failClosed` para PreToolUse; la
  E2E lo mide. Remand convierte en deny todo lo que puede ver, pero no lo que pasa antes
  de arrancar. Para cerrar esa ventana desde el SO, usa `remand sandbox -- codex`: Codex
  tiene perfil propio y una E2E comprueba que, aun con el hook roto, no puede leer `~/.ssh`.
- **Confianza (`/hooks`):** sin aprobar, el hook no corre (ver arriba).
- **Herramientas alojadas** (p. ej. `WebSearch`) no pasan por el camino de hooks. La doc
  avisa además que "algunos caminos especializados pueden salirse" del hook:
  "Treat tool hooks as a useful guardrail, not a complete enforcement boundary".
- `write_stdin` (mandar texto a un comando que ya está corriendo) no dispara PreToolUse
  otra vez: lo que se tipee en una sesión interactiva ya aprobada no se revisa.
- No se instala `PostToolUse` todavía (la auditoría registra la decisión, no el resultado).
- No se usa `PermissionRequest`: Codex lo llama sólo cuando *él* iba a pedir aprobación
  (escalar fuera del sandbox); PreToolUse ya ve todas esas acciones antes.
- Codex corre los hooks que coinciden **en paralelo**: un hook ajeno no puede impedir que
  corra el de Remand, pero tampoco al revés.
- **Latencia:** dos procesos de Node (adaptador + `remand pre`): p50 ≈ 230 ms por acción
  en esta máquina (≈ 110 ms `remand pre` solo).
- Es análisis estático: no es un sandbox.

## Complementos recomendados (no reemplazan al hook)

- **Sandbox de Codex** (`sandbox_mode = "workspace-write"` en `config.toml`): limita qué
  puede tocar el proceso aunque el hook no corra.
- **Reglas `execpolicy`** (`~/.codex/rules/*.rules`, `decision = "forbidden"`) para
  prefijos que nunca deben correr *fuera* del sandbox; sólo se aplican a pedidos de
  escalada, y no entienden efectos como el motor.
- En empresa: `requirements.toml` con `[features] hooks = true` y los hooks de Remand
  declarados ahí, para que el usuario no pueda apagarlos.
