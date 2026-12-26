# Adaptador de Remand para OpenCode

Plugin delgado que conecta OpenCode con el motor de efectos de Remand (fase 1).
No decide nada por sí mismo: por cada llamada a herramienta, **antes** de que se
ejecute (hook `tool.execute.before`), arma un payload PreToolUse y se lo pasa a
`remand-hook pre`, el mismo camino de decisión que usa Claude Code:

```
OpenCode -> remand-opencode.js -> remand-hook pre -> lector -> motor -> policy-engine -> auditoría local
```

## Qué hace con cada veredicto

| Motor          | OpenCode                                                                 |
|----------------|--------------------------------------------------------------------------|
| `block`        | deniega; el agente recibe `[Remand] BLOQUEADO (regla): motivo`           |
| `ask`          | deniega; `[Remand] REQUIERE APROBACIÓN HUMANA (regla): motivo`. OpenCode no tiene un estado "preguntar al humano" en este hook, así que nunca se deja pasar |
| `allow`, `log` | pasa (el `log` queda en la auditoría local)                              |
| error, timeout, salida rara, hook ausente | deniega (fail-closed)                         |

El hook se corre con `REMAND_CLIENT=opencode`; como ese cliente no tiene ASK, el
hook mismo emite deny con la regla `hook.ask-unsupported` y deja en la auditoría
`engineEffect=ask`, `emittedEffect=deny`. El adaptador solo reescribe el mensaje.

## Herramientas cubiertas

| OpenCode                   | Se evalúa como                              |
|----------------------------|---------------------------------------------|
| `bash` / `shell`           | `Bash` (con `workdir` como cwd si viene)    |
| `read`                     | `Read`                                      |
| `write`, `edit`, `multiedit` | `Write` / `Edit` / `MultiEdit` sobre `filePath` |
| `patch` / `apply_patch`    | una evaluación por archivo del parche (`Delete File` = borrado) |
| `grep`, `glob`, `list`     | lectura/búsqueda: queda en la auditoría; buscar dentro de `.env*` o de una carpeta con secretos cuenta como lectura de secreto (pasa + log); `~/.ssh` pregunta |
| `webfetch`                 | `WebFetch` (el motor busca secretos en la URL y los argumentos) |
| `websearch`, `codesearch`  | `WebSearch`                                 |
| cualquier herramienta que OpenCode no trae (`<servidor>_<herramienta>`, de un servidor MCP o de un plugin) | `mcp__<servidor>__<herramienta>` con sus argumentos: reglas MCP de la política y búsqueda de secretos |
| otra con un `command` string | `Bash`                                    |

**No se interceptan** las propias sin efectos fuera de la máquina: `todowrite`,
`todoread`, `task`, `lsp`, `skill`, `question`, `batch`.

**Sin política instalada**, una herramienta MCP o `webfetch` pide aprobación (`ask`).
Un plugin de OpenCode no puede preguntarle a la persona, así que se deniega con un aviso
que dice qué hacer (`remand init` instala la política de fábrica, que permite las
herramientas MCP de lectura y `webfetch` sin secretos). OpenCode separa el servidor de la
herramienta con `_`; un servidor con `_` en el nombre se lee hasta el primer `_`.

## Instalar

```bash
npm run build
node packages/opencode/instalar.mjs          # -> ~/.config/opencode/plugins/remand.js
node packages/cli/build/bin/remand-hook.js policy init             # política local (opcional fuera de producción)
```

`instalar.mjs` copia el plugin con rutas absolutas a `packages/cli/build/bin/remand-hook.js`
y a `node`. Opciones: `--dir`, `--hook`, `--node`. En tiempo de ejecución
`REMAND_HOOK_JS` y `REMAND_NODE_BIN` tienen prioridad; `REMAND_TIMEOUT_MS`
(por defecto 10000) limita cada consulta; `REMAND_OPENCODE_DISABLE=1` apaga el
plugin (decisión explícita del operador).

## Límites conocidos

- La configuración de OpenCode (`opencode.json(c)`, `.opencode/`,
  `~/.config/opencode/**`) está protegida igual que `.claude/settings*`:
  escribirla o borrarla se bloquea, así el agente no puede quitar este plugin
  con sus herramientas. Igual conviene que el operador la deje fuera del
  alcance del agente (sandbox, permisos del sistema).
- `REMAND_OPENCODE_DISABLE=1` solo vale si lo pone el operador al lanzar
  OpenCode; no debe estar al alcance del agente.
- Un proceso de `node` por llamada (~80–150 ms).

## Prueba

```bash
npm run build && node --test tests/unit/opencode-adapter.test.mjs
```

Prueba el adaptador contra el hook compilado real: allow, block, ask→deny,
`read .env` (log→pasa), escritura de secreto (ask→deny), herramientas no
cubiertas y fail-closed (hook inexistente, shell sin comando).
