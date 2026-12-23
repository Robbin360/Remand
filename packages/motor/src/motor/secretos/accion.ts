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
import { detectarSecretos, type HallazgoSecreto, type ResultadoSecretos } from './detector.js';

export const REGLA_ESCRITURA = 'motor.secret-in-write';
export const REGLA_COMANDO = 'motor.secret-in-command';
export const REGLA_INCOMPLETA = 'motor.secret-scan-incomplete';

interface Texto {
  donde: 'write' | 'command';
  texto: string;
  ruta?: string;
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
    return comando ? [{ donde: 'command', texto: comando }] : [];
  }
  if (envelope.tool.kind !== 'file.write') return [];
  const ruta = envelope.action.path ?? cadena(args.file_path) ?? cadena(args.notebook_path) ?? cadena(args.path);
  const textos: Texto[] = [];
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
    if (r.hallazgos.length) {
      const reason =
        t.donde === 'write'
          ? `Writes what looks like a secret to ${t.ruta ?? 'a file'} (gitleaks rules: ${describir(r.hallazgos)}). Approve only if this file must hold it; otherwise keep it in the vault (remand boveda) and reference it`
          : `Passes what looks like a secret in a command line (gitleaks rules: ${describir(r.hallazgos)}); it would be visible in the process list and shell history. Prefer remand run with a vault reference`;
      findings.push({ ruleId: t.donde === 'write' ? REGLA_ESCRITURA : REGLA_COMANDO, effect: efecto, severity: severidad, reason, builtin: true });
    }
    if (r.incompleto) {
      findings.push({
        ruleId: REGLA_INCOMPLETA,
        effect: 'ask',
        severity: 'medium',
        reason: `Could not finish the secret scan (${r.motivoIncompleto ?? 'limit reached'}); review the ${t.donde === 'write' ? 'content' : 'command'} before approving`,
        builtin: true,
      });
    }
  }
  return findings;
}
