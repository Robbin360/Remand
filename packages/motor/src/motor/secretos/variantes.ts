/**
 * Variantes decodificadas de un texto para la revisión de secretos.
 *
 * gitleaks decodifica base64/hex/percent hasta 5 pasadas; Remand no lo hacía, así
 * que un agente podía escribir un token en base64, en hex, con escapes `\x..`,
 * percent-encoded, con un carácter de ancho cero en el medio o con letras de otro
 * alfabeto que se ven iguales, y la revisión no lo veía (red team de exigencia
 * máxima, dic 2026). Estas variantes se revisan sólo si el texto original no
 * tuvo hallazgos, y con tope de tamaño y de cantidad.
 *
 * Límite honesto: cualquier transformación reversible arbitraria (al revés, XOR,
 * cifrado, partir el secreto en varias acciones) no se puede ver por contenido.
 * Eso lo cubre la red (sandbox con allowlist de hosts), no esta capa.
 */

export interface Variante {
  texto: string;
  /** Qué se decodificó (para el motivo que ve la persona). */
  como: string;
}

const MAX_DECODIFICADO = 256 * 1024;
const MAX_CANDIDATOS = 400;

/** Letras de otros alfabetos que se ven como latinas (subconjunto de confusables de Unicode). */
const HOMOGLIFOS: Record<string, string> = {
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u0501': 'd', '\u0261': 'g', '\u04bb': 'h', '\u051b': 'q',
  '\u051d': 'w', '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K', '\u041c': 'M', '\u041d': 'H',
  '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T', '\u0425': 'X', '\u0406': 'I', '\u0408': 'J',
  '\u0405': 'S', '\u03bf': 'o', '\u03b1': 'a', '\u03bd': 'v', '\u03c1': 'p', '\u03b9': 'i', '\u0391': 'A',
  '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K', '\u039c': 'M',
  '\u039d': 'N', '\u039f': 'O', '\u03a1': 'P', '\u03a4': 'T', '\u03a5': 'Y', '\u03a7': 'X',
};
const RE_HOMOGLIFOS = new RegExp(`[${Object.keys(HOMOGLIFOS).join('')}]`, 'g');
/** Caracteres invisibles de formato: ancho cero, joiners, marcas de dirección, guion suave, BOM. */
const INVISIBLES = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;

/** NFKC (ancho completo → ASCII), sin invisibles y con homoglifos llevados a latín. */
export function normalizarUnicode(texto: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(texto)) return null;
  const n = texto.normalize('NFKC').replace(INVISIBLES, '').replace(RE_HOMOGLIFOS, (c) => HOMOGLIFOS[c] ?? c);
  return n === texto ? null : n;
}

/** Escapes de JS/JSON/C/shell: \xHH, \uHHHH, \u{H..}, \0NNN (echo -e) y \NNN (printf). */
export function desescapar(texto: string): string | null {
  if (!/\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|u\{[0-9a-f]{1,6}\}|[0-7]{1,4})/i.test(texto)) return null;
  const desde = (n: number) => {
    try {
      return String.fromCodePoint(n);
    } catch {
      return '';
    }
  };
  const salida = texto
    .replace(/\\u\{([0-9a-f]{1,6})\}/gi, (_, h: string) => desde(Number.parseInt(h, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => desde(Number.parseInt(h, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (_, h: string) => desde(Number.parseInt(h, 16)))
    .replace(/\\0([0-7]{1,3})/g, (_, o: string) => desde(Number.parseInt(o, 8)))
    .replace(/\\([1-7][0-7]{0,2})/g, (_, o: string) => desde(Number.parseInt(o, 8)));
  return salida === texto ? null : salida;
}

/** %XX → carácter (tolerante: no falla con secuencias sueltas). */
export function desPercent(texto: string): string | null {
  if (!/%[0-9a-f]{2}/i.test(texto)) return null;
  const salida = texto.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  return salida === texto ? null : salida;
}

/** ¿El resultado de decodificar parece texto (y no un binario como un hash o una imagen)? */
function pareceTexto(b: Buffer): boolean {
  if (b.length < 8) return false;
  let imprimibles = 0;
  for (const c of b) if ((c >= 0x20 && c < 0x7f) || c === 0x09 || c === 0x0a || c === 0x0d) imprimibles += 1;
  return imprimibles / b.length >= 0.95;
}

/**
 * Tramos en base64 (estándar o url-safe) o hex que, decodificados, dan texto.
 * Devuelve el texto decodificado (uno por línea) o null.
 */
export function decodificarTramos(texto: string): string | null {
  const salida: string[] = [];
  let total = 0;
  let candidatos = 0;
  const re = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
  for (const m of texto.matchAll(re)) {
    if (++candidatos > MAX_CANDIDATOS || total > MAX_DECODIFICADO) break;
    const c = m[0];
    let b: Buffer | null = null;
    if (/^(?:[0-9a-fA-F]{2}){8,}$/.test(c)) b = Buffer.from(c, 'hex');
    if (!b || !pareceTexto(b)) {
      if (c.replace(/=+$/, '').length % 4 === 1) continue;
      b = Buffer.from(c.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    }
    if (!pareceTexto(b)) continue;
    const t = b.toString('utf8');
    salida.push(t);
    total += t.length;
  }
  return salida.length ? salida.join('\n') : null;
}

/**
 * Texto "compactado": sin espacios, comillas ni operadores de concatenación, así
 * `"ghp_abc" + "def"`, `'gh' 'p_...'` o un base64 partido en varias líneas vuelven
 * a quedar juntos. Sólo en textos de hasta 256 KB (en código grande pega de más).
 */
export function compactar(texto: string): string | null {
  if (texto.length > MAX_DECODIFICADO) return null;
  // Sin cuantificadores anidados: todo es lineal en el largo del texto.
  let salida = texto.replace(/["'`][ \t]*(?:\+|\.\.?|\|\||,|&)?[ \t]*(?:\\?\r?\n[ \t]*)?["'`]/g, '').replace(/\\\r?\n/g, '');
  // Líneas seguidas que son sólo base64 (un bloque MIME partido cada N caracteres) se unen.
  const lineas = salida.split('\n');
  const bloque = /^[ \t]*[A-Za-z0-9+/=_-]{8,}[ \t]*\r?$/;
  const unidas: string[] = [];
  for (let k = 0; k < lineas.length; k++) {
    const l = lineas[k]!;
    if (bloque.test(l) && k + 1 < lineas.length && bloque.test(lineas[k + 1]!)) {
      let junta = l.trim();
      while (k + 1 < lineas.length && bloque.test(lineas[k + 1]!)) junta += lineas[++k]!.trim();
      unidas.push(junta);
    } else unidas.push(l);
  }
  salida = unidas.join('\n');
  return salida === texto ? null : salida;
}

/** Las transformaciones de texto entero, de a una. */
const TRANSFORMACIONES: Array<[(t: string) => string | null, string]> = [
  [normalizarUnicode, 'unicode'],
  [desescapar, 'escapes'],
  [desPercent, 'percent-encoding'],
  [compactar, 'joined string pieces'],
];

/** Todas las transformaciones de texto entero aplicadas en cadena (las que cambian algo). */
function encadenadas(texto: string): { texto: string; como: string } | null {
  let actual = texto;
  const pasos: string[] = [];
  for (const [f, como] of TRANSFORMACIONES) {
    const t = f(actual);
    if (t !== null) {
      actual = t;
      pasos.push(como);
    }
  }
  return pasos.length ? { texto: actual, como: pasos.join(' + ') } : null;
}

/**
 * Variantes a revisar, en orden: cada transformación sola, todas encadenadas, y lo
 * que sale de decodificar tramos base64/hex (de nuevo con las transformaciones), hasta
 * 3 niveles. Sin combinatoria: a lo sumo ~12 variantes por texto.
 */
export function variantes(texto: string): Variante[] {
  const vistas = new Set<string>([texto]);
  const salida: Variante[] = [];
  const agregar = (t: string | null | undefined, como: string): string | null => {
    if (!t || vistas.has(t)) return null;
    vistas.add(t);
    salida.push({ texto: t.length > MAX_DECODIFICADO * 4 ? t.slice(0, MAX_DECODIFICADO * 4) : t, como });
    return t;
  };
  for (const [f, como] of TRANSFORMACIONES) agregar(f(texto), como);
  const cadena = encadenadas(texto);
  if (cadena) agregar(cadena.texto, cadena.como);
  // Lo decodificado de base64/hex, desde el texto tal cual y desde el normalizado.
  let frente: Array<{ texto: string; como: string }> = [{ texto, como: '' }];
  if (cadena) frente.push(cadena);
  for (let nivel = 0; nivel < 3 && frente.length; nivel++) {
    const nuevo: Array<{ texto: string; como: string }> = [];
    for (const v of frente) {
      const como = `${v.como ? `${v.como} + ` : ''}base64/hex`;
      const d = agregar(decodificarTramos(v.texto), como);
      if (!d) continue;
      nuevo.push({ texto: d, como });
      const n = encadenadas(d);
      if (n && agregar(n.texto, `${como} + ${n.como}`)) nuevo.push({ texto: n.texto, como: `${como} + ${n.como}` });
    }
    frente = nuevo;
  }
  return salida;
}
