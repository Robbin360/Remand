# Fixtures de payloads de Cursor y Codex

Copiados de la documentación oficial (consultada el 2026-12-11). Los marcadores
`__PROYECTO__`, `__RUTA__`, `__COMANDO__` y `__PARCHE__` los reemplaza cada test.

- `cursor/*`: https://cursor.com/docs/agent/hooks (sección *Reference*, "Last updated
  December 9, 2026"). Campos comunes de *Common schema*; `beforeShellExecution`,
  `beforeMCPExecution` (stdio y HTTP), `beforeReadFile` y `preToolUse` (Shell) son los de
  la doc. **Ojo:** la doc no publica el `tool_input` de `Write` ni de `Delete` en
  `preToolUse`; `preToolUse-write.json` y `preToolUse-delete.json` usan `file_path` /
  `path` como suposición (el adaptador prueba varios nombres de campo y, si no encuentra
  ruta, deniega).
- `cursor/terminal-PreToolUse.json`: Terminal UI de Cursor, armado con los campos que nombra
  https://docs.grok.com/build/features/hooks.md (`hookEventName`, `sessionId`, `cwd`,
  `workspaceRoot`, `toolName`, `toolInput`); la doc no trae un ejemplo completo.
- `codex/*`: https://developers.openai.com/codex/hooks y el esquema generado
  https://github.com/openai/codex/blob/main/codex-rs/hooks/schema/generated/pre-tool-use.command.input.schema.json
  (todos los campos requeridos presentes).
