/**
 * Redacción de la salida de `remand run`: reemplaza los valores inyectados por
 * `[remand:NOMBRE]` antes de que lleguen a la terminal (y, si el que corre es
 * un agente, al modelo).
 *
 * Trabaja sobre bytes (latin1 = 1 byte por carácter), así que un valor partido
 * entre dos trozos de la tubería, o un carácter UTF-8 partido, se ve igual: el
 * final de cada trozo que podría ser el comienzo de un valor se retiene hasta
 * el trozo siguiente.
 *
 * Además del valor tal cual, busca formas codificadas comunes: JSON escapado,
 * URL (encodeURIComponent), hex y base64/base64url (en las 3 alineaciones
 * posibles, sólo la parte central que no depende de los bytes vecinos).
 * NO es una garantía: un programa que invierte, trocea o cifra el valor lo saca igual.
 */

export interface SecretoRedactable {
  nombre: string;
  valor: string;
}

/** Largo mínimo para redactar el valor tal cual (más corto rompería la salida). */
export const MIN_REDACTAR = 4;
/** Largo mínimo (del texto codificado) para las variantes codificadas. */
const MIN_VARIANTE = 8;

interface Aguja {
  texto: string; // latin1
  reemplazo: string;
}

function latin1(s: string): string {
  return Buffer.from(s, 'utf8').toString('latin1');
}

/** Núcleos de base64 de `bytes` cuando aparece en cualquier posición de un flujo mayor. */
export function nucleosBase64(bytes: Buffer): string[] {
  const salida = new Set<string>();
  for (let k = 0; k < 3; k++) {
    const s = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64');
    const inicio = Math.ceil((8 * k) / 6);
    const fin = Math.floor((8 * (k + bytes.length)) / 6);
    const nucleo = s.slice(inicio, fin);
    if (nucleo.length >= MIN_VARIANTE) {
      salida.add(nucleo);
      salida.add(nucleo.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return [...salida];
}

export function agujasDe(secretos: SecretoRedactable[]): Aguja[] {
  const mapa = new Map<string, string>();
  const poner = (texto: string, reemplazo: string) => {
    if (!mapa.has(texto)) mapa.set(texto, reemplazo);
  };
  for (const { nombre, valor } of secretos) {
    if (valor.length < MIN_REDACTAR) continue;
    const base = `[remand:${nombre}]`;
    poner(latin1(valor), base);
    // las variantes van después: si coinciden con el valor, gana el reemplazo simple
    const bytes = Buffer.from(valor, 'utf8');
    const variantes: Array<[string, string]> = [
      [JSON.stringify(valor).slice(1, -1), base],
      [encodeURIComponent(valor), base],
      [bytes.toString('hex'), `[remand:${nombre}:hex]`],
      [bytes.toString('hex').toUpperCase(), `[remand:${nombre}:hex]`],
      ...nucleosBase64(bytes).map((n): [string, string] => [n, `[remand:${nombre}:b64]`]),
    ];
    for (const [v, r] of variantes) if (v.length >= MIN_VARIANTE && v !== valor) poner(latin1(v), r);
  }
  return [...mapa].map(([texto, reemplazo]) => ({ texto, reemplazo })).sort((a, b) => b.texto.length - a.texto.length);
}

export class Redactor {
  private readonly agujas: Aguja[];
  private readonly primeros: Set<string>;
  private readonly maximo: number;
  private pendiente = '';
  /** Cuántos reemplazos hizo (para el aviso final). */
  reemplazos = 0;

  constructor(secretos: SecretoRedactable[]) {
    this.agujas = agujasDe(secretos);
    this.primeros = new Set(this.agujas.map((a) => a.texto[0]));
    this.maximo = this.agujas.reduce((m, a) => Math.max(m, a.texto.length), 0);
  }

  get activo(): boolean {
    return this.agujas.length > 0;
  }

  /** Procesa un trozo; puede retener el final hasta el próximo trozo. */
  filtrar(trozo: Buffer | string): Buffer {
    const texto = typeof trozo === 'string' ? latin1(trozo) : trozo.toString('latin1');
    return Buffer.from(this.procesar(this.pendiente + texto, false), 'latin1');
  }

  /** Fin del flujo: suelta lo retenido (ya no puede completarse un valor). */
  terminar(): Buffer {
    const resto = this.pendiente;
    this.pendiente = '';
    return Buffer.from(this.procesar(resto, true), 'latin1');
  }

  /** Atajo para textos completos (tests, mensajes). */
  redactar(texto: string): string {
    const a = this.filtrar(texto);
    const b = this.terminar();
    return Buffer.concat([a, b]).toString('utf8');
  }

  private procesar(buf: string, final: boolean): string {
    this.pendiente = '';
    if (!this.agujas.length) return buf;
    let salida = '';
    let desdeLiteral = 0;
    const n = buf.length;
    let i = 0;
    while (i < n) {
      if (!this.primeros.has(buf[i])) {
        i++;
        continue;
      }
      // ¿podría empezar aquí una aguja que el trozo todavía no trae completa?
      if (!final && n - i < this.maximo) {
        const resto = buf.slice(i);
        if (this.agujas.some((a) => a.texto.length > resto.length && a.texto.startsWith(resto))) {
          salida += buf.slice(desdeLiteral, i);
          this.pendiente = resto;
          return salida;
        }
      }
      const aguja = this.agujas.find((a) => buf.startsWith(a.texto, i));
      if (aguja) {
        salida += buf.slice(desdeLiteral, i) + aguja.reemplazo;
        this.reemplazos++;
        i += aguja.texto.length;
        desdeLiteral = i;
        continue;
      }
      i++;
    }
    return salida + buf.slice(desdeLiteral);
  }
}
