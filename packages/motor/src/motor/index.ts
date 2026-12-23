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
import fs from 'node:fs';
import { clasificarRuta, nombreSecreto } from './objetos.js';
import { esArchivoEnv, inspeccionarEnv } from './boveda.js';
import { juzgar } from './politica.js';
import { efectosDeLinea } from './shell.js';
import { hallazgosDeSecretos } from './secretos/accion.js';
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
  const busqueda = efectosDeBusqueda(envelope, ctx);
  if (busqueda) return busqueda;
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
  const lista = (efectos.length ? efectos : [{ accion: 'run' as const, objeto: { clase: 'desconocido' as const }, origen: envelope.tool.name }]).map(conEstadoEnv);
  return { efectos: lista, juicios: lista.map(juzgar) };
}

/**
 * Capa 3: leer un `.env` que sólo tiene referencias `remand://` (o valores que
 * no parecen secretos) no expone nada; si quedan valores reales, se registra
 * como siempre y se sugiere `remand boveda importar`.
 */
function conEstadoEnv(e: Efecto): Efecto {
  if (e.accion !== 'read' || e.objeto.clase !== 'secreto' || e.detalle || !e.objeto.resuelta || !esArchivoEnv(e.objeto.resuelta)) return e;
  const r = inspeccionarEnv(e.objeto.resuelta);
  if (!r) return e;
  if (r.estado === 'referencias') return { ...e, detalle: 'env:referencias' };
  const claves = r.claves.slice(0, 5).join(', ') + (r.claves.length > 5 ? ', ...' : '');
  return { ...e, detalle: `env:valores:${claves}` };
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
  // Secretos en lo que se escribe o en la línea de comando (reglas de gitleaks).
  return dedupe([...analisis.juicios.map(juicioAHallazgo), ...hallazgosDeSecretos(envelope, ctx)]);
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

/** Herramientas de búsqueda/listado del agente (Claude Code: Grep, Glob, LS; OpenCode: grep, glob, list). */
const BUSQUEDA = new Set(['grep', 'glob', 'ls', 'list', 'search', 'find']);

/**
 * Grep lee contenidos (un secreto se registra como lectura de secreto); Glob y
 * LS sólo listan nombres. Devuelve null si la herramienta no es de búsqueda.
 */
function efectosDeBusqueda(envelope: ActionEnvelope, ctx: ContextoMotor): Efecto[] | null {
  const nombre = envelope.tool.name;
  if (envelope.tool.kind !== 'other' || !BUSQUEDA.has(nombre.toLowerCase())) return null;
  const args = envelope.action.args ?? {};
  const origen = nombre;
  const lee = nombre.toLowerCase() === 'grep' || nombre.toLowerCase() === 'search';
  const ruta = textoArg(args, ['path', 'directory', 'dir', 'cwd']) ?? '.';
  const filtros = ['include', 'glob', 'pattern', 'file_pattern', 'type']
    .filter((k) => !(lee && k === 'pattern')) // en grep, `pattern` es la regex, no un nombre
    .map((k) => args[k])
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  const raiz = clasificarRuta(ruta, ctx);
  const efectos: Efecto[] = [{ accion: 'read', objeto: raiz, detalle: lee ? undefined : 'list', origen: `${origen} ${ruta}` }];
  if (lee) {
    // Filtro que apunta a secretos (`.env*`) o una carpeta con secretos a la vista: queda como lectura de secreto (log).
    const filtroSecreto = filtros.find((f) => nombreSecreto(f));
    if (filtroSecreto) efectos.push({ accion: 'read', objeto: { clase: 'secreto', ruta: filtroSecreto }, origen: `${origen} ${ruta} ${filtroSecreto}` });
    else if (!filtros.length && raiz.resuelta && secretosEnCarpeta(raiz.resuelta).length) {
      const vistos = secretosEnCarpeta(raiz.resuelta);
      efectos.push({ accion: 'read', objeto: { clase: 'secreto', ruta: vistos.slice(0, 3).join(', ') }, detalle: 'searched folder contains secret files', origen: `${origen} ${ruta}` });
    }
  }
  return efectos;
}

function secretosEnCarpeta(carpeta: string): string[] {
  try {
    if (!fs.statSync(carpeta).isDirectory()) return [];
    return fs.readdirSync(carpeta).filter((n) => nombreSecreto(n)).slice(0, 10);
  } catch {
    return [];
  }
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
export * as boveda from './boveda.js';
export * as secretos from './secretos/index.js';
