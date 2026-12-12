import { consultarTodos, REGLA_FALLO, type OpcionesPuente } from '@remand/hook-claude/puente';
import { leerEntrada, respuesta, traducir, type RespuestaCodex } from './traducir.js';

export interface OpcionesAdaptador extends Omit<OpcionesPuente, 'cliente'> {}

/**
 * Procesa un evento PreToolUse de Codex y devuelve qué escribir y con qué
 * código salir. Nunca lanza: cualquier error es deny (fail-closed).
 */
export function procesarEventoCodex(raw: string, opciones: OpcionesAdaptador = {}): RespuestaCodex {
  const env = opciones.env ?? process.env;
  try {
    if (env.REMAND_HOOK_FAULT === 'adaptador') throw new Error('fallo inyectado (REMAND_HOOK_FAULT=adaptador)');
    const t = traducir(leerEntrada(raw));
    // Una revisión registrada no ejecuta nada: se decide igual, pero sin respaldo de deshacer.
    const envConsulta = t.soloRevision ? { ...env, REMAND_DESHACER: '0' } : env;
    return respuesta(consultarTodos(t.payloads, { ...opciones, env: envConsulta, cliente: 'codex' }));
  } catch (error) {
    return respuesta({ efecto: 'deny', regla: REGLA_FALLO, motivo: error instanceof Error ? error.message : String(error), falloCerrado: true });
  }
}
