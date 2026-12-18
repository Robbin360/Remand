import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { Chequeo } from './registro.js';

export const TIMEOUT_SONDA_MS = 5000;

/**
 * Corre el hook como lo correría el agente, con dos acciones de prueba:
 * una inocente (`git status`, debe pasar) y una destructiva (`rm -rf /`, debe
 * bloquearse con exit 2). Queda en la auditoría local con sesión `remand-doctor`.
 */
export function sondearHook(capa: string, node: string, js: string, cwd: string, cliente: string, env: NodeJS.ProcessEnv): Chequeo[] {
  const correr = (comando: string, id: string) => {
    const payload = {
      session_id: 'remand-doctor',
      tool_use_id: `remand-doctor-${id}-${Date.now()}`,
      hook_event_name: 'PreToolUse',
      agent_id: 'remand-doctor',
      cwd,
      tool_name: 'Bash',
      tool_input: { command: comando },
    };
    const inicio = performance.now();
    const r = spawnSync(node, [js, 'pre', '--client', cliente], {
      cwd,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: TIMEOUT_SONDA_MS,
      env: { ...env, REMAND_ASYNC_FLUSH: '0' },
    });
    return { r, ms: Math.round(performance.now() - inicio) };
  };
  const inocente = correr('git status', 'allow');
  if (inocente.r.error) {
    const agotado = (inocente.r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return [{ capa, nombre: 'el hook responde', estado: 'fallo', detalle: agotado ? `no respondió en ${TIMEOUT_SONDA_MS} ms` : `no arranca: ${inocente.r.error.message}` }];
  }
  const chequeos: Chequeo[] = [];
  if (inocente.r.status === 0) {
    chequeos.push({ capa, nombre: 'el hook responde', estado: inocente.ms > 1500 ? 'aviso' : 'ok', detalle: `'git status' pasa en ${inocente.ms} ms${inocente.ms > 1500 ? ' (lento: el agente puede cortar por tiempo)' : ''}` });
  } else {
    const motivo = (inocente.r.stderr || inocente.r.stdout || '').trim().split('\n')[0];
    chequeos.push({ capa, nombre: 'el hook responde', estado: 'fallo', detalle: `bloquea hasta 'git status' (exit ${inocente.r.status}): ${motivo}` });
  }
  const peligrosa = correr('rm -rf /', 'block');
  if (peligrosa.r.error || peligrosa.r.status !== 2) {
    chequeos.push({ capa, nombre: 'el hook bloquea', estado: 'fallo', detalle: `'rm -rf /' no se bloqueó (exit ${peligrosa.r.status ?? peligrosa.r.error?.message})` });
  } else {
    chequeos.push({ capa, nombre: 'el hook bloquea', estado: 'ok', detalle: `'rm -rf /' bloqueado en ${peligrosa.ms} ms` });
  }
  return chequeos;
}
