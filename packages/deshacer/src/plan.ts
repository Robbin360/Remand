/**
 * Plan de respaldo: de los juicios del motor a la lista de cosas que hay que
 * copiar antes de dejar pasar una acción que destruye o pisa datos locales.
 *
 *   rm docs/a.md            -> copiar docs/a.md
 *   Write src/x.ts (existe) -> copiar src/x.ts
 *   mv a.txt b.txt (b existe) -> copiar a.txt y b.txt
 *   sqlite3 app.db "INSERT…" -> copiar app.db (+ -wal/-shm/-journal)
 *   git reset --hard        -> HEAD + cambios sin commitear (git stash create)
 *   git clean -fd           -> lo anterior + copia de los archivos sin seguimiento
 *
 * No hace IO salvo `stat`/`readdir` para saber qué existe.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Efecto, Juicio } from '@remand/motor/tipos';

export type AlcanceGit = 'trabajo' | 'refs';

export interface PlanGit {
  /** trabajo: HEAD + cambios sin commitear; refs: puntas de ramas y stashes. */
  alcance: AlcanceGit;
  /** Copiar también los archivos sin seguimiento (git clean). */
  sinSeguimiento: boolean;
  /** Si no hay repo git, no es un fallo (respaldo "de cortesía" ante una acción opaca). */
  opcional: boolean;
  motivo: string;
}

export interface Plan {
  rutas: Array<{ absoluta: string; motivo: string }>;
  git: PlanGit | null;
  /** Efectos destructivos cuyo objetivo no se puede saber antes de ejecutar. */
  sinCobertura: string[];
}

/** Clases que no se respaldan: se regeneran, no son datos, o el motor ya las bloquea. */
const NO_RESPALDAR = new Set(['artefacto', 'temporal', 'dispositivo', 'raiz', 'sistema', 'estado_remand', 'config_agente', 'credenciales', 'proyecto', 'git_interno']);
const ESCRITURA_INOCUA = new Set(['touch', 'mkdir', 'append']);
const GIT_TRABAJO = new Set(['discard_changes', 'discard_commits']);

export function planVacio(plan: Plan): boolean {
  return !plan.rutas.length && !plan.git;
}

export function planificar(juicios: Juicio[]): Plan {
  const plan: Plan = { rutas: [], git: null, sinCobertura: [] };
  const vistas = new Set<string>();
  const agregar = (absoluta: string, motivo: string) => {
    const clave = path.resolve(absoluta);
    if (vistas.has(clave)) return;
    vistas.add(clave);
    plan.rutas.push({ absoluta: clave, motivo });
  };
  const git = (g: PlanGit) => {
    if (!plan.git) plan.git = g;
    else {
      // Un plan "trabajo" cubre también los refs; lo obligatorio gana a lo opcional.
      if (g.alcance === 'trabajo') plan.git.alcance = 'trabajo';
      plan.git.sinSeguimiento ||= g.sinSeguimiento;
      if (!g.opcional) {
        plan.git.opcional = false;
        plan.git.motivo = g.motivo;
      }
    }
  };

  for (const juicio of juicios) {
    if (juicio.veredicto === 'block') continue;
    const e = juicio.efecto;
    switch (e.accion) {
      case 'delete':
        respaldarBorrado(e, agregar, plan);
        break;
      case 'write':
        respaldarEscritura(e, agregar, plan);
        break;
      case 'discard_changes':
      case 'discard_commits':
      case 'rewrite_history': {
        if (/^restores undo snapshot/.test(e.detalle ?? '')) break; // `remand-hook deshacer <id>` se respalda solo
        const texto = `${e.detalle ?? ''} ${e.origen}`;
        git({
          alcance: GIT_TRABAJO.has(e.accion) ? 'trabajo' : 'refs',
          sinSeguimiento: /\bgit clean\b|\bclean\b.*-[a-z]*f/.test(texto),
          opcional: false,
          motivo: e.detalle ?? e.origen,
        });
        break;
      }
      case 'opaque':
      case 'execute':
        // No se sabe qué toca: si se deja pasar (con permiso), al menos se guarda el
        // trabajo sin commitear del repo. Es barato y no falla si no hay repo.
        if (juicio.veredicto === 'ask') git({ alcance: 'trabajo', sinSeguimiento: false, opcional: true, motivo: `opaque action: ${e.detalle ?? e.origen}` });
        break;
      default:
        break;
    }
  }
  // Quitar rutas que ya están dentro de otra carpeta respaldada.
  const carpetas = plan.rutas.filter((r) => esCarpeta(r.absoluta)).map((r) => r.absoluta);
  plan.rutas = plan.rutas.filter((r) => !carpetas.some((c) => c !== r.absoluta && dentro(c, r.absoluta)));
  return plan;
}

function respaldarBorrado(e: Efecto, agregar: (r: string, m: string) => void, plan: Plan): void {
  if (NO_RESPALDAR.has(e.objeto.clase)) return;
  const motivo = `delete: ${e.origen}`;
  if (e.objeto.patron) {
    const expandidas = expandirPatron(e.objeto.ruta ?? '', e.objeto.resuelta);
    if (expandidas === null) plan.sinCobertura.push(`${e.origen} (${e.objeto.ruta ?? 'pattern'})`);
    else for (const r of expandidas) agregar(r, motivo);
    return;
  }
  if (!e.objeto.resuelta) {
    plan.sinCobertura.push(`${e.origen} (${e.objeto.ruta ?? 'target unknown before running'})`);
    return;
  }
  if (existe(e.objeto.resuelta)) agregar(e.objeto.resuelta, motivo);
}

function respaldarEscritura(e: Efecto, agregar: (r: string, m: string) => void, plan: Plan): void {
  if (ESCRITURA_INOCUA.has(e.detalle ?? '')) return;
  if (NO_RESPALDAR.has(e.objeto.clase)) return;
  const motivo = `${e.detalle === 'sql-write' ? 'sql write' : 'overwrite'}: ${e.origen}`;
  const destino = e.objeto.resuelta;
  if (!destino) {
    if (e.objeto.clase === 'desconocido') plan.sinCobertura.push(`${e.origen} (${e.objeto.ruta ?? 'target unknown before running'})`);
    return;
  }
  if (e.detalle === 'sql-write') {
    for (const sufijo of ['', '-wal', '-shm', '-journal']) if (existe(destino + sufijo)) agregar(destino + sufijo, motivo);
    return;
  }
  if (e.respaldar?.length) {
    // mv: sólo se pierde algo si el destino (o destino/nombre) ya existe.
    for (const origen of e.respaldar) {
      const pisado = esCarpeta(destino) ? path.join(destino, path.basename(origen)) : destino;
      if (existe(pisado) && !esCarpetaReal(pisado)) {
        agregar(pisado, motivo);
        if (existe(origen)) agregar(origen, motivo);
      }
    }
    return;
  }
  if (e.detalle === 'rename') return; // el origen de un mv: lo cubre el efecto del destino
  if (existe(destino) && !esCarpetaReal(destino)) agregar(destino, motivo);
}

/**
 * Expande un patrón simple (comodines sólo en el último tramo: `src/*.tmp`,
 * `*.log`). Devuelve null si no se puede (comodines en carpetas intermedias).
 */
export function expandirPatron(patron: string, carpetaResuelta: string | undefined): string[] | null {
  if (!carpetaResuelta) return null;
  const tramos = patron.split(/[\\/]/);
  const ultimo = tramos.pop() ?? '';
  if (tramos.some((t) => /[*?[{]/.test(t))) return null;
  if (!/[*?[]/.test(ultimo) || /\{/.test(ultimo)) return null;
  let entradas: string[];
  try {
    entradas = fs.readdirSync(carpetaResuelta);
  } catch {
    return [];
  }
  const re = globARegex(ultimo);
  return entradas.filter((n) => re.test(n) && (ultimo.startsWith('.') || !n.startsWith('.'))).map((n) => path.join(carpetaResuelta, n));
}

function globARegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const fin = glob.indexOf(']', i + 1);
      if (fin < 0) re += '\\[';
      else {
        re += `[${glob.slice(i + 1, fin).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = fin;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function existe(ruta: string): boolean {
  try {
    fs.lstatSync(ruta);
    return true;
  } catch {
    return false;
  }
}

function esCarpeta(ruta: string): boolean {
  try {
    return fs.statSync(ruta).isDirectory();
  } catch {
    return false;
  }
}

function esCarpetaReal(ruta: string): boolean {
  try {
    return fs.lstatSync(ruta).isDirectory();
  } catch {
    return false;
  }
}

function dentro(padre: string, hijo: string): boolean {
  const rel = path.relative(padre, hijo);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
