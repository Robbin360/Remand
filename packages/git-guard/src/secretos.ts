import { coincide } from './config.js';
import { correrGit } from './git.js';

/**
 * Secretos "de verdad": formatos con prefijo fijo y longitud conocida, para que
 * el pre-commit no frene por cualquier palabra "password". Se ignoran valores
 * de ejemplo (EXAMPLE, xxxx, 0000...).
 */
const PATRONES: Array<{ nombre: string; re: RegExp }> = [
  { nombre: 'llave privada', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
  { nombre: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { nombre: 'token de GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { nombre: 'token de GitLab', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { nombre: 'token de Slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { nombre: 'llave de Stripe (live)', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { nombre: 'llave de Google API', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { nombre: 'llave de Anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/g },
  { nombre: 'llave de OpenAI', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b/g },
  { nombre: 'token de npm', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { nombre: 'llave de SendGrid', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
];

const PLANTILLA_ENV = /(?:^|[\\/])\.env\.(?:example|sample|template|dist|defaults?)$|\.example$/i;
const ARCHIVO_ENV = /(?:^|[\\/])\.env(?:\.[\w.-]+)?$/i;

export interface Hallazgo {
  ruta: string;
  linea: number;
  tipo: string;
  /** Vista recortada: nunca el secreto entero. */
  muestra: string;
}

function esEjemplo(valor: string): boolean {
  if (/EXAMPLE|example|dummy|DUMMY|placeholder|PLACEHOLDER|your[_-]?key|xxxx|XXXX/.test(valor)) return true;
  const cuerpo = valor.replace(/^[A-Za-z]+[_-]/, '');
  return new Set(cuerpo).size < 6; // 0000000..., aaaaaaa...
}

export function tapar(valor: string): string {
  return valor.length <= 8 ? '****' : `${valor.slice(0, 4)}…${valor.slice(-2)} (${valor.length} caracteres)`;
}

export function buscarSecretos(ruta: string, contenido: string): Hallazgo[] {
  const hallazgos: Hallazgo[] = [];
  const lineas = contenido.split(/\r?\n/);
  lineas.forEach((texto, i) => {
    for (const p of PATRONES) {
      p.re.lastIndex = 0;
      for (const m of texto.matchAll(p.re)) {
        if (p.nombre !== 'llave privada' && esEjemplo(m[0])) continue;
        hallazgos.push({ ruta, linea: i + 1, tipo: p.nombre, muestra: p.nombre === 'llave privada' ? m[0] : tapar(m[0]) });
      }
    }
  });
  // Un .env de verdad (no plantilla) con valores asignados.
  if (ARCHIVO_ENV.test(ruta) && !PLANTILLA_ENV.test(ruta)) {
    const conValor = lineas.findIndex((l) => /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*['"]?[^\s'"#]{8,}/.test(l));
    if (conValor >= 0) hallazgos.push({ ruta, linea: conValor + 1, tipo: 'archivo .env con valores', muestra: lineas[conValor].split('=')[0].trim() + '=…' });
  }
  return hallazgos;
}

/** Revisa lo que está en el índice (lo que se va a commitear), no el árbol de trabajo. */
export function escanearIndice(repo: string, ignorar: string[] = []): Hallazgo[] {
  const lista = correrGit(repo, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']);
  if (!lista.ok) throw new Error(`git diff --cached falló: ${lista.stderr.trim()}`);
  const hallazgos: Hallazgo[] = [];
  for (const ruta of lista.stdout.split('\0').filter(Boolean)) {
    if (ignorar.length && coincide(ruta, ignorar)) continue;
    const blob = correrGit(repo, ['show', `:${ruta}`], { binario: true });
    if (!blob.ok) continue;
    const contenido = blob.stdout;
    if (contenido.length > 2 * 1024 * 1024 || contenido.includes('\0')) continue; // binario o enorme
    hallazgos.push(...buscarSecretos(ruta, contenido));
  }
  return hallazgos;
}
