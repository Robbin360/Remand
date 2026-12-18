/**
 * Almacén de respaldos de deshacer: `<raíz del proyecto>/.remand/snapshots/<id>/`
 *
 *   manifest.json   qué se respaldó, de qué comando, con hashes
 *   datos/<n>       copia de cada archivo o carpeta
 *
 * y, si hubo git, refs en `refs/remand/snapshots/<id>/`. El motor trata todo
 * `.remand/` y `refs/remand/` como estado de Remand: el agente no puede
 * borrarlo ni editarlo.
 *
 * Las copias usan copy-on-write (reflink) cuando el sistema de archivos lo
 * permite y si no, una copia normal. Nunca hardlinks: una edición en sitio
 * cambiaría también la copia.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ARTEFACTOS } from '@remand/motor/objetos';
import { borrarRefs, guardarRefs, leerEstadoGit, listarSinSeguimiento, raizRepo, restaurarGit, type RespaldoGit } from './git.js';
import type { Plan } from './plan.js';

export const ESQUEMA = 'remand.deshacer.v1';

export interface ConfigDeshacer {
  activo: boolean;
  /** No escribir respaldos: toda acción que los necesite pide aprobación (modo B del sandbox). */
  soloLectura: boolean;
  /** Bytes máximos por respaldo; por encima la acción pasa a pedir permiso. */
  maxBytes: number;
  /** Archivos máximos por respaldo. */
  maxArchivos: number;
  /** Retención: días. */
  dias: number;
  /** Retención: cantidad máxima de respaldos. */
  maxRespaldos: number;
  /** Qué hacer si no se puede respaldar: pedir permiso (ask) o bloquear (deny). */
  alFallar: 'ask' | 'deny';
}

export function configDeshacer(env: NodeJS.ProcessEnv = process.env): ConfigDeshacer {
  const n = (v: string | undefined, def: number) => {
    const x = Number.parseFloat(v ?? '');
    return Number.isFinite(x) && x > 0 ? x : def;
  };
  return {
    activo: env.REMAND_DESHACER !== '0',
    soloLectura: env.REMAND_DESHACER_SOLO_LECTURA === '1',
    maxBytes: Math.round(n(env.REMAND_DESHACER_MAX_MB, 200) * 1024 * 1024),
    maxArchivos: Math.round(n(env.REMAND_DESHACER_MAX_ARCHIVOS, 20_000)),
    dias: n(env.REMAND_DESHACER_DIAS, 7),
    maxRespaldos: Math.round(n(env.REMAND_DESHACER_MAX, 50)),
    alFallar: env.REMAND_DESHACER_AL_FALLAR === 'deny' ? 'deny' : 'ask',
  };
}

export interface MetaRespaldo {
  comando: string;
  herramienta: string;
  agente: string;
  cliente: string;
  cwd: string;
  toolUseId?: string;
  sessionId?: string;
  regla?: string;
  veredicto?: string;
  /** Motivo especial (p. ej. "antes de restaurar <id>"). */
  motivo?: string;
}

export interface EntradaArchivo {
  /** Ruta absoluta original. */
  absoluta: string;
  /** Relativa a la raíz del proyecto (o la absoluta si está fuera). */
  ruta: string;
  tipo: 'archivo' | 'carpeta' | 'enlace';
  /** Carpeta de la copia dentro del respaldo (`datos/3`). */
  copia: string;
  bytes: number;
  modo: number;
  sha256?: string | null;
  destino?: string;
  /** Contenido de una carpeta: ruta relativa, tipo, bytes, hash. */
  contenido?: Array<{ rel: string; tipo: 'archivo' | 'enlace' | 'carpeta'; bytes: number; sha256?: string | null; destino?: string; modo: number }>;
  /** Carpetas regenerables que no se copiaron (node_modules...). */
  omitidas?: string[];
  motivo: string;
}

export interface Manifiesto {
  esquema: typeof ESQUEMA;
  id: string;
  creado: string;
  /** Milisegundos desde epoch (orden y retención). */
  creadoMs: number;
  raiz: string;
  meta: MetaRespaldo;
  archivos: EntradaArchivo[];
  git: RespaldoGit | null;
  bytes: number;
  cantidadArchivos: number;
  sinCobertura: string[];
}

export class LimiteExcedido extends Error {
  constructor(public readonly bytes: number, public readonly archivos: number, mensaje: string) {
    super(mensaje);
    this.name = 'LimiteExcedido';
  }
}

/** Raíz del proyecto: la carpeta con `.git` más cercana hacia arriba, o `cwd`. */
export function raizProyecto(cwd: string): string {
  // El motor entrega rutas canonicalizadas (symlinks, 8.3 en Windows); la raíz
  // también debe estarlo para que `rutaLegible` las muestre relativas.
  let dir = path.resolve(cwd);
  try {
    dir = fs.realpathSync.native(dir);
  } catch {
    /* cwd inexistente: se queda con la ruta léxica */
  }
  const base = dir;
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const arriba = path.dirname(dir);
    if (arriba === dir) break;
    dir = arriba;
  }
  return base;
}

export function dirAlmacen(raiz: string): string {
  return path.join(raiz, '.remand', 'snapshots');
}

const HASH_MAX = 64 * 1024 * 1024;

function nuevoId(fecha = new Date()): string {
  const p = (x: number, n = 2) => String(x).padStart(n, '0');
  const sello = `${fecha.getFullYear()}${p(fecha.getMonth() + 1)}${p(fecha.getDate())}-${p(fecha.getHours())}${p(fecha.getMinutes())}${p(fecha.getSeconds())}`;
  return `${sello}-${randomBytes(3).toString('hex')}`;
}

/** Valida un id de respaldo (evita rutas como `../x`). */
export function idValido(id: string): boolean {
  return /^\d{8}-\d{6}-[0-9a-f]{6}$/.test(id);
}

interface Medida {
  bytes: number;
  archivos: number;
  omitidas: string[];
}

function medir(absoluta: string, acumulado: Medida, config: ConfigDeshacer): void {
  const st = fs.lstatSync(absoluta);
  if (st.isSymbolicLink() || st.isFile()) {
    acumulado.archivos++;
    acumulado.bytes += st.isFile() ? st.size : 0;
  } else if (st.isDirectory()) {
    acumulado.archivos++;
    for (const nombre of fs.readdirSync(absoluta)) {
      const hijo = path.join(absoluta, nombre);
      if (ARTEFACTOS.has(nombre.toLowerCase()) && fs.lstatSync(hijo).isDirectory()) {
        acumulado.omitidas.push(hijo);
        continue;
      }
      medir(hijo, acumulado, config);
      if (acumulado.bytes > config.maxBytes || acumulado.archivos > config.maxArchivos) return;
    }
  }
  // sockets, fifos, dispositivos: no se copian
}

function hashArchivo(ruta: string, bytes: number): string | null {
  if (bytes > HASH_MAX) return null;
  const h = createHash('sha256');
  const fd = fs.openSync(ruta, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(Math.max(bytes, 1), 1024 * 1024));
    let leidos: number;
    while ((leidos = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, leidos));
  } finally {
    fs.closeSync(fd);
  }
  return `sha256:${h.digest('hex')}`;
}

function copiarArchivo(origen: string, destino: string, modo: number): void {
  fs.copyFileSync(origen, destino, fs.constants.COPYFILE_FICLONE);
  try {
    fs.chmodSync(destino, modo & 0o7777);
  } catch {
    // Windows: los bits de modo no aplican
  }
}

function copiarEntrada(absoluta: string, destinoCopia: string, entrada: EntradaArchivo): void {
  const st = fs.lstatSync(absoluta);
  entrada.modo = st.mode;
  if (st.isSymbolicLink()) {
    entrada.tipo = 'enlace';
    entrada.destino = fs.readlinkSync(absoluta);
    return;
  }
  if (st.isFile()) {
    entrada.tipo = 'archivo';
    entrada.bytes = st.size;
    fs.mkdirSync(path.dirname(destinoCopia), { recursive: true });
    copiarArchivo(absoluta, destinoCopia, st.mode);
    entrada.sha256 = hashArchivo(destinoCopia, st.size);
    return;
  }
  entrada.tipo = 'carpeta';
  entrada.contenido = [];
  entrada.omitidas = [];
  fs.mkdirSync(destinoCopia, { recursive: true });
  const recorrer = (dir: string, rel: string) => {
    for (const nombre of fs.readdirSync(dir).sort()) {
      const hijo = path.join(dir, nombre);
      const relHijo = rel ? `${rel}/${nombre}` : nombre;
      const sh = fs.lstatSync(hijo);
      if (sh.isDirectory() && ARTEFACTOS.has(nombre.toLowerCase())) {
        entrada.omitidas!.push(relHijo);
        continue;
      }
      const copia = path.join(destinoCopia, ...relHijo.split('/'));
      if (sh.isSymbolicLink()) {
        entrada.contenido!.push({ rel: relHijo, tipo: 'enlace', bytes: 0, destino: fs.readlinkSync(hijo), modo: sh.mode });
      } else if (sh.isDirectory()) {
        fs.mkdirSync(copia, { recursive: true });
        entrada.contenido!.push({ rel: relHijo, tipo: 'carpeta', bytes: 0, modo: sh.mode });
        recorrer(hijo, relHijo);
      } else if (sh.isFile()) {
        copiarArchivo(hijo, copia, sh.mode);
        entrada.bytes += sh.size;
        entrada.contenido!.push({ rel: relHijo, tipo: 'archivo', bytes: sh.size, sha256: hashArchivo(copia, sh.size), modo: sh.mode });
      }
    }
  };
  recorrer(absoluta, '');
}

function rutaLegible(raiz: string, absoluta: string): string {
  const rel = path.relative(raiz, absoluta);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : absoluta;
}

function prepararAlmacen(raiz: string): string {
  const base = path.join(raiz, '.remand');
  const dir = dirAlmacen(raiz);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Ignorado por git: `git clean -fd` (sin -x) no lo borra y no aparece en `git status`.
  const ignorar = path.join(base, '.gitignore');
  if (!fs.existsSync(ignorar)) fs.writeFileSync(ignorar, '# Respaldos locales de Remand (deshacer). No se suben.\n*\n');
  return dir;
}

/**
 * Crea un respaldo según el plan. Lanza `LimiteExcedido` si pasa los límites
 * y cualquier otro error si no se pudo respaldar: quien llama no debe dejar
 * pasar la acción sin respaldo.
 */
export function crearRespaldo(plan: Plan, meta: MetaRespaldo, raiz: string, config: ConfigDeshacer): Manifiesto | null {
  // Git primero: decide si hay repo y qué archivos sin seguimiento se suman.
  let repo: string | null = null;
  let sinSeguimiento: string[] = [];
  if (plan.git) {
    repo = raizRepo(meta.cwd);
    if (!repo && !plan.git.opcional) throw new Error(`not a git repository (${meta.cwd}); cannot snapshot before: ${plan.git.motivo}`);
    if (repo && plan.git.sinSeguimiento) sinSeguimiento = listarSinSeguimiento(repo);
  }
  const rutas = [...plan.rutas];
  if (repo) for (const rel of sinSeguimiento) rutas.push({ absoluta: path.join(repo, ...rel.split('/')), motivo: 'untracked file (git clean)' });
  if (!rutas.length && !repo) return null;
  // Respaldo "de cortesía" (acción opaca) sin cambios sin commitear: no hay nada que perder
  // que git no tenga ya; no se crea una entrada que empuje fuera a respaldos útiles.
  let estadoPrevio: ReturnType<typeof leerEstadoGit> | undefined;
  if (repo && plan.git?.opcional && !rutas.length) {
    estadoPrevio = leerEstadoGit(repo, plan.git.alcance);
    if (!estadoPrevio.wip) return null;
  }

  // Medir antes de copiar: por encima del límite no se copia nada.
  const medida: Medida = { bytes: 0, archivos: 0, omitidas: [] };
  for (const r of rutas) {
    try {
      medir(r.absoluta, medida, config);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (medida.bytes > config.maxBytes || medida.archivos > config.maxArchivos) {
      const mb = (x: number) => `${Math.round((x / 1024 / 1024) * 10) / 10} MB`;
      throw new LimiteExcedido(
        medida.bytes,
        medida.archivos,
        medida.bytes > config.maxBytes
          ? `undo snapshot would exceed ${mb(config.maxBytes)} (at least ${mb(medida.bytes)})`
          : `undo snapshot would exceed ${config.maxArchivos} files`
      );
    }
  }

  const almacen = prepararAlmacen(raiz);
  const id = nuevoId();
  const temporal = path.join(almacen, `.${id}.tmp`);
  const final = path.join(almacen, id);
  fs.mkdirSync(path.join(temporal, 'datos'), { recursive: true, mode: 0o700 });
  let refsGuardados = false;
  try {
    const archivos: EntradaArchivo[] = [];
    rutas.forEach((r, i) => {
      let existe = true;
      try {
        fs.lstatSync(r.absoluta);
      } catch {
        existe = false;
      }
      if (!existe) return;
      const entrada: EntradaArchivo = { absoluta: r.absoluta, ruta: rutaLegible(raiz, r.absoluta), tipo: 'archivo', copia: `datos/${i}`, bytes: 0, modo: 0, motivo: r.motivo };
      copiarEntrada(r.absoluta, path.join(temporal, 'datos', String(i)), entrada);
      archivos.push(entrada);
    });
    let respaldoGit: RespaldoGit | null = null;
    if (repo && plan.git) {
      const estado = estadoPrevio ?? leerEstadoGit(repo, plan.git.alcance);
      guardarRefs(repo, id, estado);
      refsGuardados = true;
      respaldoGit = { ...estado, sinSeguimiento };
    }
    const manifiesto: Manifiesto = {
      esquema: ESQUEMA,
      id,
      creado: new Date().toISOString(),
      creadoMs: performance.timeOrigin + performance.now(), // resolución sub-milisegundo para ordenar
      raiz,
      meta,
      archivos,
      git: respaldoGit,
      bytes: archivos.reduce((s, a) => s + a.bytes, 0),
      cantidadArchivos: archivos.reduce((s, a) => s + (a.contenido ? a.contenido.filter((c) => c.tipo === 'archivo').length : 1), 0),
      sinCobertura: plan.sinCobertura,
    };
    fs.writeFileSync(path.join(temporal, 'manifest.json'), `${JSON.stringify(manifiesto, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporal, final);
    return manifiesto;
  } catch (error) {
    fs.rmSync(temporal, { recursive: true, force: true });
    if (refsGuardados && repo) {
      try {
        borrarRefs(repo, id);
      } catch {
        // nada
      }
    }
    throw error;
  }
}

export function leerManifiesto(raiz: string, id: string): Manifiesto {
  if (!idValido(id)) throw new Error(`invalid snapshot id '${id}'`);
  const archivo = path.join(dirAlmacen(raiz), id, 'manifest.json');
  if (!fs.existsSync(archivo)) throw new Error(`snapshot '${id}' not found in ${dirAlmacen(raiz)}`);
  const m = JSON.parse(fs.readFileSync(archivo, 'utf8')) as Manifiesto;
  if (m.esquema !== ESQUEMA || m.id !== id) throw new Error(`snapshot '${id}' has an invalid manifest`);
  return m;
}

export function listarRespaldos(raiz: string): Manifiesto[] {
  const dir = dirAlmacen(raiz);
  if (!fs.existsSync(dir)) return [];
  const salida: Manifiesto[] = [];
  for (const nombre of fs.readdirSync(dir).sort()) {
    if (!idValido(nombre)) continue;
    try {
      salida.push(leerManifiesto(raiz, nombre));
    } catch {
      // un respaldo roto no impide listar los demás
    }
  }
  return salida.sort((a, b) => edadMs(a) - edadMs(b) || a.id.localeCompare(b.id));
}

function edadMs(m: Manifiesto): number {
  return typeof m.creadoMs === 'number' ? m.creadoMs : Date.parse(m.creado);
}

/** Comprueba que las copias siguen intactas (hash). Devuelve los problemas. */
export function verificarRespaldo(raiz: string, m: Manifiesto): string[] {
  const problemas: string[] = [];
  const base = path.join(dirAlmacen(raiz), m.id);
  for (const a of m.archivos) {
    const copia = path.join(base, ...a.copia.split('/'));
    if (a.tipo === 'archivo') {
      if (!fs.existsSync(copia)) problemas.push(`missing copy of ${a.ruta}`);
      else if (a.sha256 && hashArchivo(copia, fs.statSync(copia).size) !== a.sha256) problemas.push(`copy of ${a.ruta} was modified`);
    } else if (a.tipo === 'carpeta') {
      for (const c of a.contenido ?? []) {
        if (c.tipo !== 'archivo') continue;
        const cc = path.join(copia, ...c.rel.split('/'));
        if (!fs.existsSync(cc)) problemas.push(`missing copy of ${a.ruta}/${c.rel}`);
        else if (c.sha256 && hashArchivo(cc, fs.statSync(cc).size) !== c.sha256) problemas.push(`copy of ${a.ruta}/${c.rel} was modified`);
      }
    }
  }
  return problemas;
}

export interface ResultadoRestaurar {
  previo: Manifiesto | null;
  restaurados: string[];
  notas: string[];
}

/**
 * Restaura un respaldo. Antes respalda el estado actual de lo mismo (así la
 * restauración también se puede deshacer).
 */
export function restaurarRespaldo(raiz: string, id: string, config: ConfigDeshacer, opciones: { cliente?: string } = {}): ResultadoRestaurar {
  const m = leerManifiesto(raiz, id);
  const problemas = verificarRespaldo(raiz, m);
  if (problemas.length) throw new Error(`snapshot ${id} failed its integrity check: ${problemas.join('; ')}`);

  const planPrevio: Plan = {
    rutas: m.archivos.map((a) => ({ absoluta: a.absoluta, motivo: `before restoring ${id}` })),
    git: m.git ? { alcance: m.git.alcance, sinSeguimiento: false, opcional: false, motivo: `before restoring ${id}` } : null,
    sinCobertura: [],
  };
  const previo = crearRespaldo(
    planPrevio,
    { comando: `remand-hook deshacer ${id}`, herramienta: 'cli', agente: 'humano', cliente: opciones.cliente ?? 'cli', cwd: m.git?.repo ?? raiz, motivo: `antes de restaurar ${id}` },
    raiz,
    { ...config, maxBytes: Math.max(config.maxBytes, m.bytes * 2 + 1024 * 1024), maxArchivos: Math.max(config.maxArchivos, m.cantidadArchivos * 2 + 100) }
  );

  const notas: string[] = [];
  if (m.git) notas.push(...restaurarGit(m.git));

  const base = path.join(dirAlmacen(raiz), id);
  const restaurados: string[] = [];
  for (const a of m.archivos) {
    const copia = path.join(base, ...a.copia.split('/'));
    fs.rmSync(a.absoluta, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(a.absoluta), { recursive: true });
    if (a.tipo === 'enlace') fs.symlinkSync(a.destino ?? '', a.absoluta);
    else if (a.tipo === 'archivo') copiarArchivo(copia, a.absoluta, a.modo);
    else {
      fs.mkdirSync(a.absoluta, { recursive: true });
      for (const c of a.contenido ?? []) {
        const destino = path.join(a.absoluta, ...c.rel.split('/'));
        if (c.tipo === 'carpeta') fs.mkdirSync(destino, { recursive: true });
        else if (c.tipo === 'enlace') {
          fs.mkdirSync(path.dirname(destino), { recursive: true });
          fs.symlinkSync(c.destino ?? '', destino);
        } else {
          fs.mkdirSync(path.dirname(destino), { recursive: true });
          copiarArchivo(path.join(copia, ...c.rel.split('/')), destino, c.modo);
        }
      }
      try {
        fs.chmodSync(a.absoluta, a.modo & 0o7777);
      } catch {
        // nada
      }
      if (a.omitidas?.length) notas.push(`${a.ruta}: not restored (regenerable, not copied): ${a.omitidas.join(', ')}`);
    }
    restaurados.push(a.ruta);
  }
  return { previo, restaurados, notas };
}

/** Borra un respaldo y sus refs. */
export function borrarRespaldo(raiz: string, m: Manifiesto): void {
  if (m.git?.repo) {
    try {
      borrarRefs(m.git.repo, m.id);
    } catch {
      // el repo pudo desaparecer; igual se borra la copia
    }
  }
  fs.rmSync(path.join(dirAlmacen(raiz), m.id), { recursive: true, force: true });
}

/** Retención: borra lo más viejo que `dias` y lo que pase de `maxRespaldos`. Devuelve los ids borrados. */
export function podar(raiz: string, opciones: { dias?: number; maxRespaldos?: number; ahora?: Date } = {}): string[] {
  const ahora = (opciones.ahora ?? new Date()).getTime();
  const todos = listarRespaldos(raiz); // ordenados del más viejo al más nuevo
  const borrar = new Set<string>();
  if (opciones.dias !== undefined) {
    for (const m of todos) if (ahora - edadMs(m) > opciones.dias * 86_400_000) borrar.add(m.id);
  }
  if (opciones.maxRespaldos !== undefined) {
    const vivos = todos.filter((m) => !borrar.has(m.id));
    for (const m of vivos.slice(0, Math.max(0, vivos.length - opciones.maxRespaldos))) borrar.add(m.id);
  }
  for (const m of todos) if (borrar.has(m.id)) borrarRespaldo(raiz, m);
  // restos de respaldos a medio crear (un hook que murió a la mitad)
  const dir = dirAlmacen(raiz);
  if (fs.existsSync(dir)) {
    for (const nombre of fs.readdirSync(dir)) {
      if (!/^\..+\.tmp$/.test(nombre)) continue;
      const ruta = path.join(dir, nombre);
      try {
        if (ahora - fs.statSync(ruta).mtimeMs > 3_600_000) fs.rmSync(ruta, { recursive: true, force: true });
      } catch {
        // nada
      }
    }
  }
  return [...borrar];
}

/** `7d`, `12h`, `30m` -> días. */
export function parsearDuracion(texto: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([dhm])?$/i.exec(texto.trim());
  if (!m) throw new Error(`invalid duration '${texto}' (use 7d, 12h or 30m)`);
  const n = Number.parseFloat(m[1]);
  const u = (m[2] ?? 'd').toLowerCase();
  return u === 'd' ? n : u === 'h' ? n / 24 : n / 1440;
}
