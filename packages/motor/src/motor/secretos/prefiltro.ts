/**
 * Prefiltro de palabras clave en una sola pasada (Aho-Corasick), como el de
 * gitleaks (detect/detect.go usa github.com/BobuSumisu/aho-corasick).
 *
 * Por qué: con `texto.includes(palabra)` por cada una de las ~240 palabras de
 * las reglas, un texto de 1 MiB se recorre entero una vez por cada palabra que
 * NO aparece. Medido en linux/arm64 (Node 22): ~155 ms sólo en el prefiltro,
 * más que todas las regex juntas. Con el autómata es una pasada.
 *
 * La comparación es en minúsculas, carácter por carácter, con la misma
 * conversión que `String.prototype.toLowerCase` (también para los caracteres
 * fuera de ASCII que pasan a ASCII, como el signo Kelvin → `k`), pero las
 * posiciones son las del texto original, para poder decir en qué tramo está
 * cada palabra.
 */

export interface Prefiltro {
  /** Para cada palabra (en el orden dado), las posiciones de inicio en el texto, crecientes. */
  ocurrencias(texto: string): number[][];
}

const ALFABETO = 128;

export function crearPrefiltro(palabras: string[]): Prefiltro {
  // Trie sobre ASCII; una palabra con caracteres fuera de ASCII se busca aparte con indexOf.
  const hijos: Int32Array[] = [new Int32Array(ALFABETO).fill(-1)];
  const salidas: number[][] = [[]];
  const largos = palabras.map((p) => p.length);
  const noAscii: number[] = [];
  palabras.forEach((p, id) => {
    if (!p) return;
    if (/[^\x00-\x7f]/.test(p)) {
      noAscii.push(id);
      return;
    }
    let s = 0;
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      if (hijos[s][c] < 0) {
        hijos[s][c] = hijos.length;
        hijos.push(new Int32Array(ALFABETO).fill(-1));
        salidas.push([]);
      }
      s = hijos[s][c];
    }
    salidas[s].push(id);
  });

  // Enlaces de falla y tabla de transición completa (DFA): una consulta por carácter.
  const n = hijos.length;
  const delta = new Int32Array(n * ALFABETO);
  const falla = new Int32Array(n);
  const cola: number[] = [];
  for (let c = 0; c < ALFABETO; c++) {
    const h = hijos[0][c];
    if (h >= 0) {
      delta[c] = h;
      falla[h] = 0;
      cola.push(h);
    } else delta[c] = 0;
  }
  for (let q = 0; q < cola.length; q++) {
    const s = cola[q];
    salidas[s].push(...salidas[falla[s]]);
    for (let c = 0; c < ALFABETO; c++) {
      const h = hijos[s][c];
      if (h >= 0) {
        falla[h] = delta[falla[s] * ALFABETO + c];
        delta[s * ALFABETO + c] = h;
        cola.push(h);
      } else delta[s * ALFABETO + c] = delta[falla[s] * ALFABETO + c];
    }
  }
  const finales = salidas.map((ids) => (ids.length ? Int32Array.from(ids) : undefined));

  return {
    ocurrencias(texto: string): number[][] {
      const res: number[][] = palabras.map(() => []);
      let s = 0;
      const paso = (c: number, pos: number) => {
        s = c < ALFABETO ? delta[s * ALFABETO + c] : 0;
        const f = finales[s];
        if (f) for (let k = 0; k < f.length; k++) res[f[k]].push(pos - largos[f[k]] + 1);
      };
      // `pos` cuenta en el texto en minúsculas; `mapa` lo lleva al original sólo si hizo falta.
      let mapa: number[] | undefined;
      let pos = -1;
      for (let i = 0; i < texto.length; i++) {
        let c = texto.charCodeAt(i);
        if (c < ALFABETO) {
          if (c >= 65 && c <= 90) c += 32;
          pos++;
          if (mapa) mapa.push(i);
          paso(c, pos);
          continue;
        }
        // Fuera de ASCII: misma conversión que toLowerCase (puede dar 0, 1 o 2 caracteres;
        // un par sustituto se convierte junto).
        const alto = c >= 0xd800 && c <= 0xdbff && i + 1 < texto.length;
        const original = alto ? texto.slice(i, i + 2) : texto[i];
        const minus = original.toLowerCase();
        if (minus.length !== 1 && !mapa) {
          mapa = [];
          for (let k = 0; k <= pos; k++) mapa.push(k);
        }
        for (let k = 0; k < minus.length; k++) {
          pos++;
          if (mapa) mapa.push(i);
          paso(minus.charCodeAt(k), pos);
        }
        if (alto) i++;
      }
      if (mapa) for (const lista of res) for (let k = 0; k < lista.length; k++) lista[k] = mapa[Math.max(0, lista[k])];
      if (noAscii.length) {
        const minus = texto.toLowerCase();
        for (const id of noAscii) {
          for (let j = minus.indexOf(palabras[id]); j >= 0; j = minus.indexOf(palabras[id], j + 1)) res[id].push(mapa ? mapa[j] : j);
        }
      }
      return res;
    },
  };
}

/** ¿Hay alguna ocurrencia (inicio creciente) de largo `largo` entera dentro de [desde, hasta)? */
export function hayEnTramo(inicios: number[], largo: number, desde: number, hasta: number): boolean {
  let lo = 0;
  let hi = inicios.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (inicios[mid] < desde) lo = mid + 1;
    else hi = mid;
  }
  return lo < inicios.length && inicios[lo] + largo <= hasta;
}
