/**
 * Deshacer: antes de dejar pasar una acción que destruye o pisa datos
 * locales, el hook guarda un respaldo barato que un humano puede restaurar
 * con un comando (`remand-hook deshacer <id>`).
 *
 * Fail-closed: si el respaldo no se puede hacer (o pasa el límite de tamaño),
 * la acción no pasa sola: se pide permiso (o se bloquea, según config).
 */
import type { Juicio } from '@remand/motor/tipos';
import { configDeshacer, crearRespaldo, LimiteExcedido, podar, raizProyecto, type ConfigDeshacer, type Manifiesto, type MetaRespaldo } from './almacen.js';
import { planificar, planVacio, type Plan } from './plan.js';

export interface ResultadoAntes {
  estado: 'apagado' | 'no-aplica' | 'creado' | 'limite' | 'fallo';
  manifiesto?: Manifiesto;
  plan?: Plan;
  motivo?: string;
}

export function respaldarAntes(juicios: Juicio[], meta: MetaRespaldo, config: ConfigDeshacer = configDeshacer()): ResultadoAntes {
  if (!config.activo) return { estado: 'apagado' };
  let plan: Plan;
  try {
    plan = planificar(juicios);
  } catch (error) {
    return { estado: 'fallo', motivo: `could not plan the undo snapshot (${mensaje(error)})` };
  }
  if (planVacio(plan)) return { estado: 'no-aplica', plan };
  if (config.soloLectura) return { estado: 'fallo', motivo: 'undo snapshots are read-only in this sandbox (mode B)', plan };
  const raiz = raizProyecto(meta.cwd);
  try {
    const manifiesto = crearRespaldo(plan, meta, raiz, config);
    if (!manifiesto) return { estado: 'no-aplica', plan };
    try {
      podar(raiz, { dias: config.dias, maxRespaldos: config.maxRespaldos });
    } catch {
      // la retención es de mejor esfuerzo; el respaldo nuevo ya está guardado
    }
    return { estado: 'creado', manifiesto, plan };
  } catch (error) {
    if (error instanceof LimiteExcedido) return { estado: 'limite', motivo: error.message, plan };
    return { estado: 'fallo', motivo: `could not take the undo snapshot (${mensaje(error)})`, plan };
  }
}

function mensaje(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export * from './almacen.js';
export { planificar, planVacio, expandirPatron, type Plan, type PlanGit } from './plan.js';
export type { RespaldoGit } from './git.js';
