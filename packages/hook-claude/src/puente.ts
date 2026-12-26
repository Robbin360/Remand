import { spawnSync } from 'node:child_process';
import { rutaBinHook } from './bin.js';
import type { HookPayload } from './io.js';

/**
 * Puente para adaptadores de otros agentes (Cursor, Codex...): le pasan a
 * `remand pre` un payload PreToolUse con forma de Claude Code y leen el
 * veredicto. Es el mismo camino de decisión que usa Claude Code (lector →
 * motor → policy → deshacer → auditoría), en un proceso aparte, igual que el
 * plugin de OpenCode. Cualquier cosa que no sea un veredicto explícito es deny.
 */

export type EfectoPuente = 'allow' | 'ask' | 'deny';

export interface VeredictoPuente {
  efecto: EfectoPuente;
  /** Regla del motor (o `remand.fail-closed` si el hook no dio veredicto). */
  regla: string;
  motivo: string;
  /** true si el motor pidió aprobación humana pero el cliente no puede preguntar (se entrega como deny). */
  pedidoAprobacion?: boolean;
  /** true si el deny viene de un fallo (timeout, crash, salida ilegible), no del motor. */
  falloCerrado?: boolean;
}

export interface OpcionesPuente {
  /** Valor de `--client` para `remand pre` (decide si un ASK se puede entregar). */
  cliente: string;
  /** Ruta al binario compilado `remand-hook.js` (por defecto, el registrado por la CLI). */
  hookJs?: string;
  nodeBin?: string;
  /** Límite total para todas las consultas de una acción. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export const REGLA_FALLO = 'remand.fail-closed';
const TIMEOUT_POR_DEFECTO_MS = 20_000;

export function timeoutPuente(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.REMAND_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : TIMEOUT_POR_DEFECTO_MS;
}

function campo(texto: string, nombre: string): string {
  const m = new RegExp(`^\\s*${nombre}:\\s*(.+)$`, 'm').exec(texto);
  return m ? m[1].trim() : '';
}

function fallo(motivo: string): VeredictoPuente {
  return { efecto: 'deny', regla: REGLA_FALLO, motivo, falloCerrado: true };
}

/** Interpreta la salida de `remand pre` (contrato: exit 0 sin salida = allow; JSON ask; exit 2 = deny). */
export function interpretarSalidaPre(status: number | null, stdout: string, stderr: string): VeredictoPuente {
  const out = stdout.trim();
  const err = stderr.trim();
  if (status === 2) {
    const regla = campo(err, 'Rule');
    const motivo = campo(err, 'Reason') || err.slice(-400) || 'sin motivo';
    if (regla === 'hook.ask-unsupported') {
      const m = /\(engine rule ([^:]+): (.*)\)$/s.exec(motivo);
      return { efecto: 'deny', regla: m ? m[1] : regla, motivo: m ? m[2] : motivo, pedidoAprobacion: true };
    }
    return { efecto: 'deny', regla: regla || 'sin-regla', motivo, ...(regla === 'hook.internal-error' ? { falloCerrado: true } : {}) };
  }
  if (status === 0) {
    if (!out) return { efecto: 'allow', regla: 'allow', motivo: '' };
    try {
      const j = JSON.parse(out) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      const d = j?.hookSpecificOutput?.permissionDecision;
      const texto = j?.hookSpecificOutput?.permissionDecisionReason ?? '';
      if (d === 'ask') {
        const m = /^Remand requires approval \(([^)]+)\): (.*)$/s.exec(texto);
        return { efecto: 'ask', regla: m ? m[1] : 'ask', motivo: m ? m[2] : texto };
      }
      if (d === 'allow') return { efecto: 'allow', regla: 'allow', motivo: texto };
      if (d === 'deny') return { efecto: 'deny', regla: 'deny', motivo: texto };
    } catch {
      /* cae al fail-closed */
    }
    return fallo(`salida del hook no reconocida: ${out.slice(0, 200)}`);
  }
  return fallo(`el hook salió con código ${status ?? 'nulo'}${err ? `: ${err.slice(-300)}` : ''}`);
}

/** Pregunta a `remand pre` por un payload. Nunca lanza: los errores son deny. */
export function consultarPre(payload: HookPayload, opciones: OpcionesPuente, timeoutMs?: number): VeredictoPuente {
  const env = opciones.env ?? process.env;
  let r;
  try {
    const hookJs = opciones.hookJs ?? env.REMAND_HOOK_JS ?? rutaBinHook();
    const nodeBin = opciones.nodeBin ?? env.REMAND_NODE_BIN ?? process.execPath;
    r = spawnSync(nodeBin, [hookJs, 'pre', '--client', opciones.cliente], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...env, REMAND_CLIENT: opciones.cliente },
      timeout: Math.max(1, Math.floor(timeoutMs ?? opciones.timeoutMs ?? timeoutPuente(env))),
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    return fallo(`no se pudo ejecutar el hook: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (r.error || r.signal || r.status === null) {
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    return fallo(`el hook no dio veredicto (${code === 'ETIMEDOUT' ? 'timeout' : r.error?.message || r.signal || 'sin resultado'})`);
  }
  return interpretarSalidaPre(r.status, r.stdout ?? '', r.stderr ?? '');
}

const ORDEN: Record<EfectoPuente, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * Consulta varios payloads de una misma acción (p. ej. un parche que toca
 * varios archivos). El primer deny corta: lo que viene después no se evalúa ni
 * se respalda. Si hay varios ask, se juntan los motivos.
 */
export function consultarTodos(payloads: HookPayload[], opciones: OpcionesPuente): VeredictoPuente {
  if (payloads.length === 0) return fallo('la acción no produjo nada que evaluar');
  const limite = opciones.timeoutMs ?? timeoutPuente(opciones.env ?? process.env);
  const inicio = Date.now();
  let peor: VeredictoPuente = { efecto: 'allow', regla: 'allow', motivo: '' };
  const asks: string[] = [];
  for (const p of payloads) {
    const resta = limite - (Date.now() - inicio);
    if (resta <= 0) return fallo('se acabó el tiempo antes de evaluar toda la acción');
    const v = consultarPre(p, opciones, resta);
    if (v.efecto === 'deny') return v;
    if (v.efecto === 'ask') asks.push(`${v.regla}: ${v.motivo}`);
    if (ORDEN[v.efecto] > ORDEN[peor.efecto]) peor = v;
  }
  if (peor.efecto === 'ask' && asks.length > 1) return { ...peor, motivo: asks.join(' | ') };
  return peor;
}

/** Rutas tocadas por un parche estilo apply_patch (`*** Update File: x`). */
export function rutasDeParche(texto: unknown): Array<{ ruta: string; borrar: boolean }> {
  const rutas: Array<{ ruta: string; borrar: boolean }> = [];
  let ultimaActualizada: string | undefined;
  for (const linea of String(texto ?? '').split(/\r?\n/)) {
    const t = linea.trim();
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(t);
    if (m) {
      const ruta = m[2].trim();
      rutas.push({ ruta, borrar: m[1] === 'Delete' });
      ultimaActualizada = m[1] === 'Update' ? ruta : undefined;
      continue;
    }
    const mv = /^\*\*\* Move to: (.+)$/.exec(t);
    if (mv) {
      // Mover = el origen deja de existir y el destino se escribe.
      if (ultimaActualizada) rutas.push({ ruta: ultimaActualizada, borrar: true });
      rutas.push({ ruta: mv[1].trim(), borrar: false });
      ultimaActualizada = undefined;
    }
  }
  return rutas;
}

/**
 * Texto que un parche estilo apply_patch agrega a cada archivo (líneas `+` de
 * `*** Add File` y de los hunks de `*** Update File`; tras `*** Move to` cuenta
 * para el destino). Lo que se quita (`-`) no se devuelve.
 */
export function agregadoDeParche(texto: unknown): Map<string, string> {
  const agregado = new Map<string, string[]>();
  let actual: string | undefined;
  for (const linea of String(texto ?? '').split(/\r?\n/)) {
    const t = linea.trim();
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(t);
    if (m) {
      actual = m[1] === 'Delete' ? undefined : m[2].trim();
      continue;
    }
    const mv = /^\*\*\* Move to: (.+)$/.exec(t);
    if (mv) {
      actual = mv[1].trim();
      continue;
    }
    if (/^\*\*\* (?:Begin|End) Patch/.test(t)) {
      actual = undefined;
      continue;
    }
    if (actual && linea.startsWith('+')) agregado.set(actual, [...(agregado.get(actual) ?? []), linea.slice(1)]);
  }
  return new Map([...agregado].map(([ruta, lineas]) => [ruta, lineas.join('\n')]));
}

/** Cita una ruta o argumento para la shell sin dejar expansiones. */
export function citarShell(t: string): string {
  return `'${String(t).replace(/'/g, `'\\''`)}'`;
}

/**
 * Traduce un parche a payloads: los borrados van juntos en un solo `rm` (para
 * que el motor vea "varios archivos de código a la vez" y deshacer los
 * respalde), las escrituras como Write. Sin rutas reconocibles: un
 * `apply_patch` sin ruta, que el motor trata como opaco.
 */
export function payloadsDeParche(parche: unknown, base: HookPayload): HookPayload[] {
  const rutas = rutasDeParche(parche);
  if (!rutas.length) return [{ ...base, tool_name: 'apply_patch', tool_input: {} }];
  const borrados = [...new Set(rutas.filter((r) => r.borrar).map((r) => r.ruta))];
  // Un archivo que se actualiza y después se mueve sólo cuenta como borrado (el destino es la escritura).
  const escritos = [...new Set(rutas.filter((r) => !r.borrar && !borrados.includes(r.ruta)).map((r) => r.ruta))];
  // Las líneas que el parche agrega viajan como `content`: el motor busca secretos en ellas.
  const agregado = agregadoDeParche(parche);
  const salida: HookPayload[] = escritos.map((ruta) => {
    const contenido = agregado.get(ruta);
    return { ...base, tool_name: 'Write', tool_input: contenido ? { file_path: ruta, content: contenido } : { file_path: ruta } };
  });
  if (borrados.length) {
    salida.unshift({ ...base, tool_name: 'Bash', tool_input: { command: `rm -- ${borrados.map(citarShell).join(' ')}` } });
  }
  return salida;
}
