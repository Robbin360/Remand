#!/usr/bin/env node
// Entrada liviana del hook: sólo `pre` y `post`. Es lo que el instalador de
// Claude Code escribe en settings.json, porque corre antes de cada llamada a
// herramienta del agente. No carga los comandos de la CLI, el sandbox, la bóveda
// ni los adaptadores; la decisión es la misma que la de `remand pre|post`
// (las dos entradas llaman a hook-pre.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordHookFailure } from '@remand/hook-claude/audit';
import { registrarBinHook } from '@remand/hook-claude/bin';
import { hookEnvironment } from '@remand/hook-claude/env';
import { emitInternalDeny } from '@remand/hook-claude/mapping';
import { runPost, runPre } from './hook-pre.js';

/**
 * El flush en segundo plano y el broker lanzan la CLI completa, no esta entrada:
 * `remand.js` junto a este archivo en el paquete instalado, `remand-hook.js` en el repo.
 */
function registrarCliHermana(): void {
  const aqui = path.dirname(fileURLToPath(import.meta.url));
  for (const nombre of ['remand.js', 'remand-hook.js']) {
    const ruta = path.join(aqui, nombre);
    if (fs.existsSync(ruta)) {
      registrarBinHook(ruta);
      return;
    }
  }
}

async function main(): Promise<void> {
  registrarCliHermana();
  const command = process.argv[2] ?? 'pre';
  if (command === 'pre') return runPre();
  if (command === 'post') return runPost();
  throw new Error(`hook entry only runs 'pre' or 'post' (got '${command}'); use the remand CLI for other commands`);
}

main().catch((error) => {
  const texto = error instanceof Error ? error.message : String(error);
  emitInternalDeny(texto);
  try {
    recordHookFailure(hookEnvironment(), `hook process failed: ${texto}`, {
      ruleId: 'hook.process-failed',
      failureContext: { phase: 'process' },
    });
  } catch {
    // The fail-closed exit is already emitted; audit is best-effort here.
  }
  process.exit(2);
});
