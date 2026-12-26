/**
 * Traducción de expresiones RE2 (Go, las que usa gitleaks) a RegExp de JavaScript.
 *
 * Lo que cambia entre los dos dialectos y se traduce:
 *   - modificadores `(?i)`, `(?s)` a mitad de patrón y grupos `(?i:...)`, `(?-i:...)`,
 *     `(?s:...)`: JS (Node 22) no los acepta. En vez de usar la bandera global `i`
 *     (que cambiaría el significado de las partes `(?-i:...)`), cada letra afectada
 *     se expande a su par de mayúscula/minúscula (`a` -> `[aA]`, `[a-f]` -> `[a-fA-F]`);
 *   - `.`: en RE2 no cruza `\n` y con `s` cruza todo; se escribe `[^\n]` o `[\s\S]`
 *     (el `.` de JS además excluye `\r`, U+2028 y U+2029);
 *   - clases POSIX `[[:alnum:]]` y compañía;
 *   - `\z` y `\A` (fin/inicio del texto) -> `$` / `^` (sin bandera `m` significan eso);
 *   - grupos con nombre `(?P<n>...)` -> `(?<n>...)`.
 *
 * Lo que no se traduce lanza `ErrorTraduccion` con el motivo, y el cargador cuenta
 * la regla como omitida: `\p{...}`, `\Q...\E`, `\C`, la bandera `m` y `U`, y clases
 * POSIX negadas. No se edita el archivo de reglas para "arreglar" un patrón.
 */

export class ErrorTraduccion extends Error {}

interface Banderas {
  ci: boolean;
  s: boolean;
}

const POSIX: Record<string, Array<[number, number]>> = {
  alnum: [[0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a]],
  alpha: [[0x41, 0x5a], [0x61, 0x7a]],
  ascii: [[0x00, 0x7f]],
  blank: [[0x09, 0x09], [0x20, 0x20]],
  cntrl: [[0x00, 0x1f], [0x7f, 0x7f]],
  digit: [[0x30, 0x39]],
  graph: [[0x21, 0x7e]],
  lower: [[0x61, 0x7a]],
  print: [[0x20, 0x7e]],
  punct: [[0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e]],
  space: [[0x09, 0x0d], [0x20, 0x20]],
  upper: [[0x41, 0x5a]],
  word: [[0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a], [0x5f, 0x5f]],
  xdigit: [[0x30, 0x39], [0x41, 0x46], [0x61, 0x66]],
};

const ESCAPES_SIMPLES: Record<string, number> = { n: 0x0a, r: 0x0d, t: 0x09, f: 0x0c, v: 0x0b, a: 0x07 };
const CLASES_ESCAPE = new Set(['d', 'D', 'w', 'W', 's', 'S']);

const hexCp = (cp: number): string => {
  if (cp > 0xffff) throw new ErrorTraduccion(`carácter fuera del BMP (U+${cp.toString(16)})`);
  return `\\u${cp.toString(16).padStart(4, '0')}`;
};

const esLetraAscii = (c: string) => /^[A-Za-z]$/.test(c);

/** Rango de un escape dentro o fuera de clase que es un solo carácter, o null. */
function escapeAPunto(patron: string, i: number): { cp: number; largo: number } | null {
  const e = patron[i + 1];
  if (e === undefined) throw new ErrorTraduccion('barra invertida al final');
  if (e in ESCAPES_SIMPLES) return { cp: ESCAPES_SIMPLES[e], largo: 2 };
  if (e === 'x') {
    if (patron[i + 2] === '{') {
      const fin = patron.indexOf('}', i + 3);
      if (fin < 0) throw new ErrorTraduccion('\\x{ sin cerrar');
      return { cp: Number.parseInt(patron.slice(i + 3, fin), 16), largo: fin - i + 1 };
    }
    const hex = patron.slice(i + 2, i + 4);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) throw new ErrorTraduccion('\\x inválido');
    return { cp: Number.parseInt(hex, 16), largo: 4 };
  }
  if (/[0-7]/.test(e) && e !== '0') {
    // RE2 acepta \1-\7 como octal sólo en algunos contextos; no aparece en gitleaks.
    throw new ErrorTraduccion(`escape numérico \\${e} no soportado`);
  }
  if (e === '0') return { cp: 0, largo: 2 };
  if (/[A-Za-z0-9]/.test(e)) return null; // clase o escape especial: lo decide quien llama
  return { cp: e.codePointAt(0)!, largo: 2 }; // puntuación escapada: \. \- \] \\ ...
}

/** Traduce una clase `[...]` que empieza en `i`. Devuelve el texto JS y la posición siguiente. */
function traducirClase(patron: string, i: number, b: Banderas): { js: string; sig: number } {
  let j = i + 1;
  let negada = false;
  if (patron[j] === '^') {
    negada = true;
    j += 1;
  }
  const rangos: Array<[number, number]> = [];
  const tokens: string[] = [];
  let primero = true;
  const leerPunto = (): { cp?: number; token?: string } => {
    const c = patron[j];
    if (c === '\\') {
      const e = patron[j + 1];
      if (e && CLASES_ESCAPE.has(e)) {
        j += 2;
        return { token: `\\${e}` };
      }
      if (e === 'p' || e === 'P') throw new ErrorTraduccion('clases Unicode \\p no soportadas');
      const p = escapeAPunto(patron, j);
      if (!p) throw new ErrorTraduccion(`escape \\${e} no soportado dentro de una clase`);
      j += p.largo;
      return { cp: p.cp };
    }
    const cp = patron.codePointAt(j)!;
    j += cp > 0xffff ? 2 : 1;
    return { cp };
  };
  for (;;) {
    if (j >= patron.length) throw new ErrorTraduccion('clase sin cerrar');
    const c = patron[j];
    if (c === ']' && !primero) {
      j += 1;
      break;
    }
    primero = false;
    if (c === '[' && patron[j + 1] === ':') {
      const fin = patron.indexOf(':]', j + 2);
      if (fin < 0) throw new ErrorTraduccion('clase POSIX sin cerrar');
      const nombre = patron.slice(j + 2, fin);
      if (nombre.startsWith('^')) throw new ErrorTraduccion(`clase POSIX negada [:${nombre}:] no soportada`);
      const r = POSIX[nombre];
      if (!r) throw new ErrorTraduccion(`clase POSIX desconocida [:${nombre}:]`);
      rangos.push(...r);
      j = fin + 2;
      continue;
    }
    const desde = leerPunto();
    if (desde.token) {
      tokens.push(desde.token);
      continue;
    }
    if (patron[j] === '-' && patron[j + 1] !== ']' && j + 1 < patron.length) {
      j += 1;
      const hasta = leerPunto();
      if (hasta.token || hasta.cp === undefined) throw new ErrorTraduccion('rango de clase con una clase de escape');
      if (hasta.cp < desde.cp!) throw new ErrorTraduccion('rango de clase invertido');
      rangos.push([desde.cp!, hasta.cp]);
    } else rangos.push([desde.cp!, desde.cp!]);
  }
  if (b.ci) {
    // Plegado de mayúsculas/minúsculas ASCII sobre cada rango.
    const extra: Array<[number, number]> = [];
    for (const [lo, hi] of rangos) {
      const a = Math.max(lo, 0x61);
      const z = Math.min(hi, 0x7a);
      if (a <= z) extra.push([a - 0x20, z - 0x20]);
      const A = Math.max(lo, 0x41);
      const Z = Math.min(hi, 0x5a);
      if (A <= Z) extra.push([A + 0x20, Z + 0x20]);
    }
    rangos.push(...extra);
  }
  const cuerpo = rangos.map(([lo, hi]) => (lo === hi ? hexCp(lo) : `${hexCp(lo)}-${hexCp(hi)}`)).join('') + tokens.join('');
  return { js: `[${negada ? '^' : ''}${cuerpo}]`, sig: j };
}

/** Lee banderas de `(?flags)` o `(?flags:`; devuelve las nuevas banderas. */
function aplicarBanderas(texto: string, base: Banderas): Banderas {
  const nuevas = { ...base };
  let valor = true;
  for (const f of texto) {
    if (f === '-') {
      valor = false;
      continue;
    }
    if (f === 'i') nuevas.ci = valor;
    else if (f === 's') nuevas.s = valor;
    else throw new ErrorTraduccion(`bandera (?${f}) no soportada`);
  }
  return nuevas;
}

export interface Traduccion {
  fuente: string;
  /** Banderas JS a usar (nunca `i`: el plegado ya está expandido en la fuente). */
  banderas: string;
}

export function traducirRe2(patron: string): Traduccion {
  const pila: Banderas[] = [{ ci: false, s: false }];
  let out = '';
  let i = 0;
  const top = () => pila[pila.length - 1];
  while (i < patron.length) {
    const c = patron[i];
    if (c === '\\') {
      const e = patron[i + 1];
      if (e === 'z') {
        out += '$';
        i += 2;
        continue;
      }
      if (e === 'A') {
        out += '^';
        i += 2;
        continue;
      }
      if (e === 'Q' || e === 'E') throw new ErrorTraduccion('\\Q...\\E no soportado');
      if (e === 'p' || e === 'P') throw new ErrorTraduccion('clases Unicode \\p no soportadas');
      if (e === 'C') throw new ErrorTraduccion('\\C no soportado');
      if (e && (CLASES_ESCAPE.has(e) || e === 'b' || e === 'B')) {
        out += `\\${e}`;
        i += 2;
        continue;
      }
      const p = escapeAPunto(patron, i);
      if (!p) throw new ErrorTraduccion(`escape \\${e} no soportado`);
      const ch = String.fromCodePoint(p.cp);
      out += top().ci && esLetraAscii(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : hexCp(p.cp);
      i += p.largo;
      continue;
    }
    if (c === '[') {
      const r = traducirClase(patron, i, top());
      out += r.js;
      i = r.sig;
      continue;
    }
    if (c === '(') {
      if (patron[i + 1] === '?') {
        const m = /^\(\?([A-Za-z-]*)([:)])/.exec(patron.slice(i, i + 12));
        if (m && m[2] === ')') {
          // `(?i)` a mitad de grupo: vale hasta que cierra el grupo actual.
          pila[pila.length - 1] = aplicarBanderas(m[1], top());
          i += m[0].length;
          continue;
        }
        if (m && m[2] === ':') {
          pila.push(aplicarBanderas(m[1], top()));
          out += '(?:';
          i += m[0].length;
          continue;
        }
        const nombre = /^\(\?P?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(patron.slice(i, i + 80));
        if (nombre) {
          pila.push({ ...top() });
          out += `(?<${nombre[1]}>`;
          i += nombre[0].length;
          continue;
        }
        throw new ErrorTraduccion(`grupo especial no soportado: ${patron.slice(i, i + 6)}`);
      }
      pila.push({ ...top() });
      out += '(';
      i += 1;
      continue;
    }
    if (c === ')') {
      if (pila.length <= 1) throw new ErrorTraduccion('paréntesis de cierre sin abrir');
      pila.pop();
      out += ')';
      i += 1;
      continue;
    }
    if (c === '.') {
      out += top().s ? '[\\s\\S]' : '[^\\n]';
      i += 1;
      continue;
    }
    if (c === '{') {
      // Repetición {n}, {n,}, {n,m}: se copia entera para no plegar nada adentro.
      const m = /^\{\d+(?:,\d*)?\}/.exec(patron.slice(i, i + 20));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
      out += '\\{';
      i += 1;
      continue;
    }
    if (c === '}') {
      out += '\\}';
      i += 1;
      continue;
    }
    if (esLetraAscii(c) && top().ci) {
      out += `[${c.toLowerCase()}${c.toUpperCase()}]`;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  if (pila.length !== 1) throw new ErrorTraduccion('paréntesis sin cerrar');
  return { fuente: out, banderas: '' };
}

/** Compila un patrón RE2; lanza `ErrorTraduccion` si no se puede. */
export function compilarRe2(patron: string, global = false): RegExp {
  const t = traducirRe2(patron);
  try {
    return new RegExp(t.fuente, t.banderas + (global ? 'g' : ''));
  } catch (error) {
    throw new ErrorTraduccion(`JS no compila la traducción: ${error instanceof Error ? error.message : String(error)}`);
  }
}
