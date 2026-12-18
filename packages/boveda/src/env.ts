/**
 * `.env` y referencias `remand://NOMBRE`.
 *
 *  - importar: mueve los valores que parecen secretos a la bóveda y reescribe
 *    el archivo con referencias, tocando sólo el valor (comentarios, orden,
 *    `export` y el resto de las líneas quedan igual). Antes, un respaldo de
 *    deshacer (la persona puede volver con `remand deshacer <id>`).
 *  - resolver: arma el entorno de `remand run` reemplazando las referencias
 *    (en el entorno actual y en los `.env` indicados) por los valores.
 */
import fs from 'node:fs';
import path from 'node:path';
import { boveda as reglas } from '@remand/motor';
import type { Almacen } from './almacen.js';
import { ErrorBoveda, validarNombre } from './util.js';

export interface Movida {
  clave: string;
  nombre: string;
  /** Ya estaba en la bóveda con el mismo valor. */
  reutilizada: boolean;
}

export interface ResultadoImportar {
  archivo: string;
  movidas: Movida[];
  /** Claves con valor que no parecen secretos y se dejaron (sin `--todas`). */
  dejadas: string[];
  /** Id del respaldo de deshacer, si se hizo. */
  respaldo?: string;
}

export interface OpcionesImportar {
  prefijo?: string;
  /** Mover todos los valores, no sólo los que parecen secretos. */
  todas?: boolean;
  /** Pisar entradas de la bóveda con el mismo nombre y otro valor. */
  reemplazar?: boolean;
  /** Se llama antes de escribir nada; devuelve el id del respaldo (o lanza para abortar). */
  respaldar?: (archivo: string) => string | undefined;
  /** Simular: no escribe nada. */
  simular?: boolean;
}

export function planImportar(texto: string, opciones: Pick<OpcionesImportar, 'prefijo' | 'todas'> = {}) {
  const entradas = reglas.leerEnv(texto);
  const mover: Array<reglas.EntradaEnv & { nombre: string }> = [];
  const dejadas: string[] = [];
  for (const e of entradas) {
    if (!e.valor || reglas.referenciaDe(e.valor)) continue;
    if (!opciones.todas && !reglas.pareceSecreto(e.clave, e.valor)) {
      dejadas.push(e.clave);
      continue;
    }
    const nombre = `${opciones.prefijo ?? ''}${e.clave}`;
    validarNombre(nombre);
    mover.push({ ...e, nombre });
  }
  return { mover, dejadas };
}

/** Texto nuevo con cada valor movido reemplazado por `remand://NOMBRE`. */
export function reescribir(texto: string, mover: Array<{ inicio: number; fin: number; nombre: string }>): string {
  let salida = texto;
  for (const m of [...mover].sort((a, b) => b.inicio - a.inicio)) {
    salida = salida.slice(0, m.inicio) + reglas.PREFIJO_REFERENCIA + m.nombre + salida.slice(m.fin);
  }
  return salida;
}

export function importarEnv(archivo: string, almacen: Almacen, opciones: OpcionesImportar = {}): ResultadoImportar {
  const ruta = path.resolve(archivo);
  let texto: string;
  try {
    texto = fs.readFileSync(ruta, 'utf8');
  } catch (error) {
    throw new ErrorBoveda(`no se pudo leer ${archivo}: ${(error as Error).message}`);
  }
  const { mover, dejadas } = planImportar(texto, opciones);
  const repetidos = mover.map((m) => m.nombre).filter((n, i, a) => a.indexOf(n) !== i);
  if (repetidos.length) throw new ErrorBoveda(`claves repetidas en ${archivo}: ${[...new Set(repetidos)].join(', ')}`);

  // Conflictos antes de tocar nada: todo o nada.
  const movidas: Movida[] = [];
  const conflictos: string[] = [];
  for (const m of mover) {
    const actual = almacen.obtener(m.nombre);
    if (actual !== undefined && actual !== m.valor && !opciones.reemplazar) conflictos.push(m.nombre);
    movidas.push({ clave: m.clave, nombre: m.nombre, reutilizada: actual === m.valor });
  }
  if (conflictos.length) {
    throw new ErrorBoveda(
      `ya hay entradas con otro valor en la bóveda: ${conflictos.join(', ')}. Usa --prefijo (p. ej. --prefijo ${path.basename(path.dirname(ruta)).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_) o --reemplazar`
    );
  }
  const resultado: ResultadoImportar = { archivo: ruta, movidas, dejadas };
  if (!mover.length || opciones.simular) return resultado;

  resultado.respaldo = opciones.respaldar?.(ruta);
  for (const m of mover) if (almacen.obtener(m.nombre) !== m.valor) almacen.guardar(m.nombre, m.valor);
  // Verificar que todo quedó guardado antes de quitar los valores del archivo.
  for (const m of mover) {
    if (almacen.obtener(m.nombre) !== m.valor) throw new ErrorBoveda(`la bóveda no devolvió el valor guardado de ${m.nombre}; ${archivo} no se tocó`);
  }
  const nuevo = reescribir(texto, mover);
  const modo = fs.statSync(ruta).mode & 0o777;
  const tmp = `${ruta}.remand-${process.pid}.tmp`;
  fs.writeFileSync(tmp, nuevo, { mode: modo });
  fs.renameSync(tmp, ruta);
  return resultado;
}

// ---------------------------------------------------------------------------

export interface Inyeccion {
  /** Entorno para el proceso hijo. */
  env: NodeJS.ProcessEnv;
  /** Variables inyectadas: variable -> nombre en la bóveda. */
  inyectadas: Map<string, string>;
  /** Valores inyectados (para la redacción). */
  secretos: Array<{ nombre: string; valor: string }>;
  /** Referencias sin valor en la bóveda: variable -> nombre. */
  faltan: Map<string, string>;
}

/**
 * Entorno de `remand run`. Las variables del entorno actual con valor
 * `remand://X` se resuelven; de cada `.env` sólo se cargan las referencias (el
 * resto lo carga la app, como siempre). Una variable que ya trae un valor real
 * en el entorno gana sobre la referencia del `.env` (mismo criterio que dotenv).
 */
export function referenciasEntorno(base: NodeJS.ProcessEnv, archivosEnv: string[]): Map<string, string> {
  const pedidas = new Map<string, string>();
  for (const [k, v] of Object.entries(base)) {
    const n = v !== undefined ? reglas.referenciaDe(v) : null;
    if (n) pedidas.set(k, n);
  }
  for (const archivo of archivosEnv) {
    let texto: string;
    try {
      texto = fs.readFileSync(archivo, 'utf8');
    } catch (error) {
      throw new ErrorBoveda(`no se pudo leer ${archivo}: ${(error as Error).message}`);
    }
    for (const e of reglas.leerEnv(texto)) {
      const n = reglas.referenciaDe(e.valor);
      if (!n) continue;
      const actual = base[e.clave];
      if (actual !== undefined && !reglas.referenciaDe(actual)) continue;
      pedidas.set(e.clave, n);
    }
  }
  return pedidas;
}

export function resolverEntorno(base: NodeJS.ProcessEnv, archivosEnv: string[], almacen: Almacen | (() => Almacen)): Inyeccion {
  const env: NodeJS.ProcessEnv = { ...base };
  const pedidas = referenciasEntorno(base, archivosEnv);
  const inyectadas = new Map<string, string>();
  const faltan = new Map<string, string>();
  const secretos: Array<{ nombre: string; valor: string }> = [];
  if (!pedidas.size) return { env, inyectadas, secretos, faltan };
  const abierto = typeof almacen === 'function' ? almacen() : almacen;
  const cache = new Map<string, string | undefined>();
  for (const [variable, nombre] of pedidas) {
    if (!cache.has(nombre)) cache.set(nombre, abierto.obtener(nombre));
    const valor = cache.get(nombre);
    if (valor === undefined) {
      faltan.set(variable, nombre);
      continue;
    }
    env[variable] = valor;
    inyectadas.set(variable, nombre);
    if (!secretos.some((s) => s.nombre === nombre)) secretos.push({ nombre, valor });
  }
  return { env, inyectadas, secretos, faltan };
}
