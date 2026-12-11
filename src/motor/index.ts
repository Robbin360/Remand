/**
 * Motor de efectos de Remand.
 *
 *   acción del agente -> efectos (acción × objeto) -> juicios -> hallazgos del engine
 *
 * Se conecta al policy-engine como analizador de builtins (`analizarAccion`):
 * el engine sigue aplicando reglas de la política firmada, MCP y modo
 * estricto, y elige el hallazgo más severo. Un solo camino de decisión.
 */
import type { ActionEnvelope, PolicyFinding, PolicySnapshot, EvaluationContext } from '../policy-engine/index.js';
import { clasificarRuta } from './objetos.js';
import { juzgar } from './politica.js';
import { efectosDeLinea } from './shell.js';
import type { ContextoMotor, Efecto, Juicio, Veredicto } from './tipos.js';

export interface Analisis {
  efectos: Efecto[];
  juicios: Juicio[];
}

/** Efectos de una acción. Devuelve null si el motor no cubre ese tipo de herramienta. */
export function efectosDeAccion(envelope: ActionEnvelope, ctx: ContextoMotor): Efecto[] | null {
  const kind = envelope.tool.kind;
  const origen = envelope.tool.name;
  if (kind === 'shell') {
    const comando = envelope.action.command ?? '';
    if (!comando.trim()) return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: 'empty command', origen }];
    return efectosDeLinea(comando, ctx);
  }
  if (kind === 'file.read' || kind === 'file.write') {
    const ruta = envelope.action.path ?? textoArg(envelope.action.args, ['file_path', 'path', 'notebook_path', 'target_file', 'filename']);
    if (!ruta) return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: 'file tool without a path', origen }];
    return [{ accion: kind === 'file.read' ? 'read' : 'write', objeto: clasificarRuta(ruta, ctx), origen: `${origen} ${ruta}` }];
  }
  return null;
}

export function analizar(envelope: ActionEnvelope, ctx: ContextoMotor): Analisis | null {
  const efectos = efectosDeAccion(envelope, ctx);
  if (!efectos) return null;
  // Sin efectos (p. ej. sólo `x=1`): se registra como ejecución trivial.
  const lista = efectos.length ? efectos : [{ accion: 'run' as const, objeto: { clase: 'desconocido' as const }, origen: envelope.tool.name }];
  return { efectos: lista, juicios: lista.map(juzgar) };
}

const EFECTO_ENGINE: Record<Veredicto, PolicyFinding['effect']> = { block: 'deny', ask: 'ask', allow: 'allow', log: 'allow' };

export function juicioAHallazgo(juicio: Juicio): PolicyFinding {
  return { ruleId: juicio.regla, effect: EFECTO_ENGINE[juicio.veredicto], severity: juicio.severidad, reason: juicio.motivo, builtin: true };
}

/**
 * Analizador para `evaluateAction(..., { analyzer })`. Devuelve null cuando
 * la herramienta no es shell ni archivo (MCP y otras siguen en el engine).
 */
export function analizarAccion(envelope: ActionEnvelope, snapshot: PolicySnapshot | null, ctx: EvaluationContext): PolicyFinding[] | null {
  const contexto: ContextoMotor = { ...ctx, rutasProtegidas: snapshot?.workspace.protectedPaths ?? [] };
  const analisis = analizar(envelope, contexto);
  if (!analisis) return null;
  return dedupe(analisis.juicios.map(juicioAHallazgo));
}

function dedupe(hallazgos: PolicyFinding[]): PolicyFinding[] {
  const vistos = new Set<string>();
  return hallazgos.filter((h) => {
    const clave = `${h.ruleId}|${h.effect}|${h.reason}`;
    if (vistos.has(clave)) return false;
    vistos.add(clave);
    return true;
  });
}

function textoArg(args: Record<string, unknown> | undefined, claves: string[]): string | undefined {
  for (const clave of claves) {
    const valor = args?.[clave];
    if (typeof valor === 'string' && valor.trim()) return valor;
  }
  return undefined;
}

export { juzgar } from './politica.js';
export { efectosDeLinea } from './shell.js';
export { clasificarRuta, clasificarPatron, nombreSecreto } from './objetos.js';
export * from './tipos.js';
