/*
 * PORTED CODE — adapted from kenryu42/cc-safety-net (MIT License),
 * src/core/shell/posix.ts (`readAnsiEscape`, `readFixedBaseEscape`),
 * commit deaf9af. Copyright (c) 2026 J Liew. See NOTICE at the repo root.
 * Changes: standalone module, Remand naming, no issue reporting.
 */

export interface EscapeAnsi {
  texto: string;
  siguiente: number;
}

/** Decodifica un escape dentro de `$'...'`. `inicio` apunta al carácter tras la barra. */
export function leerEscapeAnsi(fuente: string, inicio: number, fin: number): EscapeAnsi {
  const char = fuente[inicio];
  if (!char || inicio >= fin) return { texto: '\\', siguiente: inicio };
  const simples: Record<string, string> = {
    a: '\x07',
    b: '\b',
    e: '\x1b',
    E: '\x1b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
  };
  if (char in simples) return { texto: simples[char], siguiente: inicio + 1 };
  if (char === 'x') return leerEscapeBase(fuente, inicio + 1, fin, 16, 2, inicio + 1);
  if (char === 'u') return leerEscapeBase(fuente, inicio + 1, fin, 16, 4, inicio + 1);
  if (char === 'U') return leerEscapeBase(fuente, inicio + 1, fin, 16, 8, inicio + 1);
  if (/[0-7]/.test(char)) return leerEscapeBase(fuente, inicio, fin, 8, 3, inicio + 1);
  return { texto: char, siguiente: inicio + 1 };
}

function leerEscapeBase(
  fuente: string,
  inicio: number,
  fin: number,
  base: 8 | 16,
  largoMax: number,
  siguienteSiFalla: number
): EscapeAnsi {
  const digito = base === 16 ? /[0-9a-fA-F]/ : /[0-7]/;
  let digitos = '';
  let i = inicio;
  while (i < fin && digitos.length < largoMax && digito.test(fuente[i] ?? '')) {
    digitos += fuente[i];
    i++;
  }
  if (!digitos) return { texto: fuente[siguienteSiFalla - 1] ?? '', siguiente: siguienteSiFalla };
  const codigo = Number.parseInt(digitos, base);
  return codigo > 0x10ffff || (codigo >= 0xd800 && codigo <= 0xdfff)
    ? { texto: '\ufffd', siguiente: i }
    : { texto: String.fromCodePoint(codigo), siguiente: i };
}
