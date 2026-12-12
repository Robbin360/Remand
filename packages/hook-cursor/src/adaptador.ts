import { consultarTodos, type OpcionesPuente, type VeredictoPuente, REGLA_FALLO } from '@remand/hook-claude/puente';
import { leerEntrada, respuesta, traducir, type RespuestaCursor } from './traducir.js';

export interface OpcionesAdaptador extends Omit<OpcionesPuente, 'cliente'> {}

/**
 * Procesa un evento de Cursor (el JSON que llega por stdin) y devuelve la
 * respuesta a escribir. Nunca lanza: cualquier error es deny (fail-closed).
 */
export function procesarEventoCursor(raw: string, opciones: OpcionesAdaptador = {}): RespuestaCursor {
  const env = opciones.env ?? process.env;
  let evento: string | undefined;
  let superficie: 'agentes' | 'terminal' = 'agentes';
  try {
    if (env.REMAND_HOOK_FAULT === 'adaptador') throw new Error('fallo inyectado (REMAND_HOOK_FAULT=adaptador)');
    const entrada = leerEntrada(raw);
    evento = typeof entrada.hook_event_name === 'string' ? entrada.hook_event_name : undefined;
    if (evento === undefined && typeof entrada.hookEventName === 'string') superficie = 'terminal';
    const t = traducir(entrada, env);
    if (t.omitido) return respuesta(evento, { efecto: 'allow', regla: 'cubierto-por-otro-hook', motivo: t.omitido }, superficie);
    const v = consultarTodos(t.payloads, { ...opciones, env, cliente: t.cliente });
    return respuesta(evento, v, superficie);
  } catch (error) {
    const v: VeredictoPuente = {
      efecto: 'deny',
      regla: REGLA_FALLO,
      motivo: error instanceof Error ? error.message : String(error),
      falloCerrado: true,
    };
    return respuesta(evento, v, superficie);
  }
}
