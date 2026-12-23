import { hashObject } from '@remand/motor/policy-engine';
import type { ActionEnvelope } from '@remand/motor/policy-engine';
import { taparSecretosConEstado, type TextoTapado } from '@remand/motor/secretos';

/** Caracteres que guarda la vista previa en la auditoría (wal.jsonl) y en los manifiestos de deshacer. */
export const MAX_PREVIEW = 240;
/**
 * Se revisa sólo el principio del texto: MAX_PREVIEW más este margen. El margen
 * cubre un secreto que empieza dentro de la vista y cruza el corte: alcanza para
 * todas las reglas de gitleaks con largo acotado y para una llave privada PEM
 * RSA-4096 (~3,2 KB). Los tokens de largo libre (JWT, EAA..., ops_...) terminan
 * en `$` y siguen coincidiendo cortados; el resto de una llave cortada lo tapa la
 * regla de 48+ caracteres de abajo.
 */
export const MARGEN_PREVIEW = 4096;
/** Si la revisión no termina (tiempo, tamaño, regla que no corre) no se guarda nada del texto. */
export const PREVIEW_RETENIDA = '[REDACTED: preview withheld, secret scan incomplete]';
const MAX_VUELTAS = 4;

export interface OpcionesPreview {
  /** Presupuesto de la revisión de secretos en ms (por defecto 100; para pruebas). */
  presupuestoMs?: number;
}

export function digestAction(envelope: ActionEnvelope): string {
  return hashObject({
    tool: envelope.tool.name,
    kind: envelope.tool.kind,
    verb: envelope.action.verb,
    command: envelope.action.command ?? null,
    path: envelope.action.path ?? null,
    cwd: envelope.action.cwd ?? null,
  });
}

export function digestValue(value: unknown): string {
  return hashObject(value);
}

function taparVentana(texto: string, opciones: OpcionesPreview): TextoTapado {
  // Primero lo que detectan las reglas de gitleaks (tokens con prefijo de menos de
  // 48 caracteres, p. ej. ghp_..., no los tapaba ninguna de las reglas de abajo).
  const r = taparSecretosConEstado(texto, opciones.presupuestoMs === undefined ? {} : { presupuestoMs: opciones.presupuestoMs });
  return {
    ...r,
    texto: r.texto
      .replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
      .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*["']?[^\s"',;]+/gi, '$1=[REDACTED]')
      .replace(/\b(aws_access_key_id|aws_secret_access_key|aws_session_token)\s*=\s*["']?[^\s"',;]+/gi, '$1=[REDACTED]')
      .replace(/(--(?:token|password|secret|api-key)\s+)[^\s"']+/gi, '$1[REDACTED]')
      .replace(/\b[A-Za-z0-9+/_=-]{48,}\b/g, '[REDACTED]'),
  };
}

/**
 * Vista previa para la auditoría: se corta primero y se tapa después, sin dejar
 * medio secreto en el borde. Se tapa la ventana MAX_PREVIEW + MARGEN_PREVIEW y
 * se corta a MAX_PREVIEW. Si lo tapado encoge la ventana (una llave larga pasa a
 * [REDACTED]) y entra a la vista texto que venía después del margen, la ventana
 * se agranda y se revisa de nuevo. Si la revisión se corta, se guarda
 * PREVIEW_RETENIDA y nada del texto.
 */
export function redactPreview(value: string | undefined, opciones: OpcionesPreview = {}): string {
  if (!value) return '';
  let ventana = MAX_PREVIEW + MARGEN_PREVIEW;
  for (let vuelta = 1; ; vuelta += 1) {
    const entero = ventana >= value.length;
    const r = taparVentana(entero ? value : value.slice(0, ventana), opciones);
    if (r.incompleto) return PREVIEW_RETENIDA;
    // Con MARGEN_PREVIEW caracteres después de la vista, un secreto que cruza el
    // borde de la ventana (y por eso no se pudo tapar) empieza fuera de la vista.
    if (entero || r.texto.length >= MAX_PREVIEW + MARGEN_PREVIEW) return r.texto.slice(0, MAX_PREVIEW);
    if (vuelta >= MAX_VUELTAS) return r.texto.slice(0, Math.max(0, Math.min(MAX_PREVIEW, r.texto.length - MARGEN_PREVIEW)));
    ventana += MAX_PREVIEW + MARGEN_PREVIEW - r.texto.length;
  }
}
