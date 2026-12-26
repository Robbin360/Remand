/**
 * Capa de secretos del motor: antes de que una acción ocurra, revisa con las
 * reglas de gitleaks
 *   - el contenido que el agente va a escribir (Write `content`, Edit/MultiEdit
 *     `new_string`, NotebookEdit `new_source`, y el texto agregado de un parche);
 *   - la línea de comando que va a correr (un secreto pasado como argumento queda
 *     en la lista de procesos, en el historial de la shell y en logs).
 *
 * Engancha en el mismo punto que el resto del motor: `analizarAccion`, que el
 * hook PreToolUse (`remand pre`) llama antes de dejar pasar la herramienta.
 *
 * Acción por defecto: `ask` (la persona ve la regla, la línea y una vista tapada,
 * nunca el secreto). `REMAND_SECRETOS=block` o el modo estricto la vuelven `deny`.
 * Por qué no `deny` siempre: hay escrituras legítimas (la persona le pide al
 * agente que ponga su llave en `.env`) y la regla genérica de gitleaks tiene
 * falsos positivos; con `ask` decide un humano y queda en la auditoría. En los
 * clientes que no pueden preguntar (OpenCode, Codex, Cursor en ediciones) el
 * `ask` ya se entrega como `deny`, así que ahí el resultado es bloquear.
 * No existe un valor que apague la revisión: el agente no debe poder desarmarla
 * cambiando una variable.
 */
import type { ActionEnvelope, EvaluationContext, PolicyFinding } from '../../policy-engine/index.js';
import { leer } from '../../lector/index.js';
import { detectarSecretos, type HallazgoSecreto, type ResultadoSecretos } from './detector.js';
import { variantes } from './variantes.js';

export const REGLA_ESCRITURA = 'motor.secret-in-write';
export const REGLA_COMANDO = 'motor.secret-in-command';
export const REGLA_INCOMPLETA = 'motor.secret-scan-incomplete';
/** Un secreto en los argumentos de una herramienta MCP, web u otra (sale del equipo o a un servicio). */
export const REGLA_ARGUMENTOS = 'motor.secret-in-tool-args';

interface Texto {
  donde: 'write' | 'command' | 'args';
  texto: string;
  ruta?: string;
  /** Textos extra (ya sin comillas/escapes de shell) que se revisan junto al original. */
  extra?: string[];
}

/** Herramientas locales del agente cuyo texto no sale del equipo (no se revisan sus argumentos). */
const LOCALES = new Set(['task', 'agent', 'todowrite', 'todoread', 'exitplanmode', 'bashoutput', 'killshell', 'killbash', 'update_plan', 'view_image']);
const MAX_ARGUMENTOS = 1024 * 1024;
/** Tiempo total para revisar variantes decodificadas de un texto (el hook tiene 1500 ms en total). */
const PRESUPUESTO_VARIANTES_MS = 500;

/** Todas las cadenas de un objeto de argumentos (hasta 6 niveles y 1 MiB en total). */
function cadenasDe(v: unknown, salida: string[] = [], profundidad = 0, total = { n: 0 }): string[] {
  if (total.n > MAX_ARGUMENTOS || profundidad > 6) return salida;
  if (typeof v === 'string') {
    if (v) {
      salida.push(v);
      total.n += v.length;
    }
  } else if (Array.isArray(v)) {
    for (const x of v) cadenasDe(x, salida, profundidad + 1, total);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      salida.push(k);
      cadenasDe(x, salida, profundidad + 1, total);
    }
  }
  return salida;
}

/** La línea de shell como la ve el lector: sin comillas, con $'..' y variables de la misma línea resueltas. */
function palabrasDeShell(comando: string): string | undefined {
  try {
    const lectura = leer(comando);
    const partes: string[] = [];
    for (const n of lectura.invocaciones) {
      const inv = n.invocacion;
      for (const a of inv.asignaciones) partes.push(a.valor.texto);
      if (inv.nombreOriginal) partes.push(inv.nombreOriginal.texto);
      for (const a of inv.args) partes.push(a.texto);
      for (const r of inv.redirecciones) if (r.cuerpo) partes.push(r.cuerpo);
      if (inv.codigo) partes.push(inv.codigo.fuente);
    }
    const t = partes.join('\n');
    return t && t !== comando ? t : undefined;
  } catch {
    return undefined;
  }
}

const CLAVES_CONTENIDO = ['content', 'new_string', 'new_source'];

function cadena(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** Textos de una acción que llevan contenido nuevo (lo borrado o reemplazado no se mira). */
export function textosARevisar(envelope: ActionEnvelope): Texto[] {
  const args = envelope.action.args ?? {};
  if (envelope.tool.kind === 'shell') {
    const comando = envelope.action.command;
    if (!comando) return [];
    const extra = palabrasDeShell(comando);
    return [{ donde: 'command', texto: comando, ...(extra ? { extra: [extra] } : {}) }];
  }
  if (envelope.tool.kind === 'mcp' || envelope.tool.kind === 'network' || envelope.tool.kind === 'other') {
    if (LOCALES.has(envelope.tool.name.toLowerCase())) return [];
    const texto = cadenasDe(args).join('\n');
    return texto ? [{ donde: 'args', texto }] : [];
  }
  if (envelope.tool.kind !== 'file.write') return [];
  const ruta = envelope.action.path ?? cadena(args.file_path) ?? cadena(args.notebook_path) ?? cadena(args.path);
  const textos: Texto[] = [];
  // Herramientas de escritura con otros nombres de campo (Cursor `contents`, OpenCode `newString`, parches).
  for (const clave of ['contents', 'newString', 'text', 'patch', 'input']) {
    const v = cadena(args[clave]);
    if (v) textos.push({ donde: 'write', texto: v, ruta });
  }
  for (const clave of CLAVES_CONTENIDO) {
    const v = cadena(args[clave]);
    if (v) textos.push({ donde: 'write', texto: v, ruta });
  }
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      const v = e && typeof e === 'object' ? cadena((e as Record<string, unknown>).new_string) : undefined;
      if (v) textos.push({ donde: 'write', texto: v, ruta });
    }
  }
  return textos;
}

function accionPorDefecto(ctx: EvaluationContext): 'ask' | 'deny' {
  const valor = (ctx.env?.REMAND_SECRETOS ?? '').trim().toLowerCase();
  if (valor === 'block' || valor === 'bloquear' || valor === 'deny') return 'deny';
  return ctx.strictPolicy ? 'deny' : 'ask';
}

function describir(hallazgos: HallazgoSecreto[]): string {
  const primeros = hallazgos.slice(0, 3).map((h) => `${h.regla} at line ${h.linea}: ${h.muestra}`);
  const resto = hallazgos.length > 3 ? `, +${hallazgos.length - 3} more` : '';
  return `${primeros.join('; ')}${resto}`;
}

export function hallazgosDeSecretos(envelope: ActionEnvelope, ctx: EvaluationContext): PolicyFinding[] {
  const textos = textosARevisar(envelope);
  if (!textos.length) return [];
  const efecto = accionPorDefecto(ctx);
  const severidad = efecto === 'deny' ? 'critical' : 'high';
  const findings: PolicyFinding[] = [];
  for (const t of textos) {
    const r: ResultadoSecretos = detectarSecretos(t.texto, { ruta: t.ruta, maxHallazgos: 20 });
    let hallazgos = r.hallazgos;
    let como = '';
    // Sin hallazgos en el texto tal cual: se revisa lo que queda al quitar comillas de
    // shell y al decodificar (base64/hex, escapes, percent, unicode). Tope de tiempo propio.
    if (!hallazgos.length) {
      const candidatos = [...(t.extra ?? []).map((x) => ({ texto: x, como: 'shell quoting' })), ...variantes(t.texto), ...(t.extra ?? []).flatMap((x) => variantes(x))];
      // Presupuesto total para las variantes: si se acaba, la revisión queda incompleta (ask).
      const inicio = performance.now();
      for (const v of candidatos) {
        const resta = PRESUPUESTO_VARIANTES_MS - (performance.now() - inicio);
        if (resta <= 0) {
          if (!r.incompleto) {
            r.incompleto = true;
            r.motivoIncompleto = `decoded variants were not all scanned within ${PRESUPUESTO_VARIANTES_MS} ms`;
          }
          break;
        }
        const rv = detectarSecretos(v.texto, { ruta: t.ruta, maxHallazgos: 5, presupuestoMs: Math.min(150, resta) });
        if (rv.incompleto && !r.incompleto) {
          r.incompleto = true;
          r.motivoIncompleto = `decoded variant (${v.como}): ${rv.motivoIncompleto ?? 'limit reached'}`;
        }
        if (rv.hallazgos.length) {
          hallazgos = rv.hallazgos;
          como = v.como;
          break;
        }
      }
    }
    if (hallazgos.length) {
      const desc = `${describir(hallazgos)}${como ? `; found after decoding ${como}` : ''}`;
      const reason =
        t.donde === 'write'
          ? `Writes what looks like a secret to ${t.ruta ?? 'a file'} (gitleaks rules: ${desc}). Approve only if this file must hold it; otherwise keep it in the vault (remand boveda) and reference it`
          : t.donde === 'args'
            ? `Passes what looks like a secret to ${envelope.tool.name} (gitleaks rules: ${desc}); tool arguments leave this machine or reach another service`
            : `Passes what looks like a secret in a command line (gitleaks rules: ${desc}); it would be visible in the process list and shell history. Prefer remand run with a vault reference`;
      const regla = t.donde === 'write' ? REGLA_ESCRITURA : t.donde === 'args' ? REGLA_ARGUMENTOS : REGLA_COMANDO;
      findings.push({ ruleId: regla, effect: efecto, severity: severidad, reason, builtin: true });
    }
    if (r.incompleto) {
      findings.push({
        ruleId: REGLA_INCOMPLETA,
        effect: 'ask',
        severity: 'medium',
        reason: `Could not finish the secret scan (${r.motivoIncompleto ?? 'limit reached'}); review the ${t.donde === 'write' ? 'content' : t.donde === 'args' ? 'arguments' : 'command'} before approving`,
        builtin: true,
      });
    }
  }
  return findings;
}
