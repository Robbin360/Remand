/**
 * Hosts aprendidos para la red fuera del sandbox (Bloque 4).
 *
 * Un archivo `red-aprobados.json` en el mismo directorio que la política
 * (`~/.remand/` de fábrica, o el de `REMAND_POLICY_PATH`), nunca dentro del proyecto:
 * el agente podría escribirlo. Formato:
 *
 *   { "version": 1, "hosts": [ { "host", "proyecto"?, "desde", "comando"? } ] }
 *
 * Sólo la persona lo cambia, con `remand red aprobar <host> [--proyecto <ruta>]` y
 * `remand red olvidar <host>`. El hook nunca lo escribe: sólo lo lee, y cuando pide
 * aprobación por un host desconocido sugiere el comando exacto sin ejecutarlo. Un
 * archivo que cae dentro del proyecto se ignora.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buscarGitDir } from './gitconfig.js';

export const ARCHIVO_RED_APROBADOS = 'red-aprobados.json';

export interface HostAprobado {
  host: string;
  /** Ruta absoluta: vale para esa carpeta y lo que tenga dentro. Sin ella, vale en todos. */
  proyecto?: string;
  /** Fecha ISO en que se aprobó. */
  desde: string;
  /** Comando con el que se aprobó (constancia). */
  comando?: string;
}

export interface ArchivoRedAprobados {
  version: 1;
  hosts: HostAprobado[];
}

/** Ruta de la política como la arma el hook (REMAND_POLICY_PATH, REMAND_HOME o ~/.remand). */
export function rutaPolitica(env: NodeJS.ProcessEnv | undefined, homeDir: string): string {
  const e = env ?? {};
  if (e.REMAND_POLICY_PATH) return path.resolve(e.REMAND_POLICY_PATH);
  const remandHome = e.REMAND_HOME ? path.resolve(e.REMAND_HOME) : path.join(homeDir, '.remand');
  return path.join(remandHome, 'policies.json');
}

/** `red-aprobados.json` junto a la política. */
export function rutaRedAprobados(env: NodeJS.ProcessEnv | undefined, homeDir: string): string {
  return path.join(path.dirname(rutaPolitica(env, homeDir)), ARCHIVO_RED_APROBADOS);
}

/**
 * Ruta canónica aunque no exista todavía: el ancestro existente más cercano pasa por
 * realpath (nombres largos en Windows, no `RUNNER~1`; symlinks en macOS) y se le suma
 * el resto. Así dos rutas a la misma carpeta se comparan igual.
 */
function real(r: string): string {
  const absoluta = path.resolve(r);
  const resto: string[] = [];
  let actual = absoluta;
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync.native(actual), ...resto.reverse());
    } catch {
      const padre = path.dirname(actual);
      if (padre === actual) break;
      resto.push(path.basename(actual));
      actual = padre;
    }
  }
  return absoluta;
}

/** ¿`ruta` está dentro de `base` (o es `base`)? */
export function dentroDe(base: string, ruta: string): boolean {
  const rel = path.relative(real(base), real(ruta));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Raíz del proyecto de `cwd`: la del repo git si hay uno, si no `cwd`. */
export function raizDeProyecto(cwd: string): string {
  try {
    const gitDir = buscarGitDir(cwd);
    if (gitDir) {
      const padre = path.dirname(gitDir);
      if (path.basename(gitDir) === '.git' && dentroDe(padre, cwd)) return padre;
    }
  } catch {
    /* sin git */
  }
  return cwd;
}

/** El archivo cae dentro del proyecto de `cwd`: no se usa (el agente podría haberlo escrito). */
export function archivoDentroDelProyecto(ruta: string, cwd: string): boolean {
  return dentroDe(raizDeProyecto(cwd), ruta) || dentroDe(cwd, ruta);
}

export function archivoVacio(): ArchivoRedAprobados {
  return { version: 1, hosts: [] };
}

/** Lectura tolerante: un archivo roto o ausente no aprueba nada. */
export function leerRedAprobados(ruta: string): { archivo: ArchivoRedAprobados; error?: string } {
  let texto: string;
  try {
    texto = fs.readFileSync(ruta, 'utf8');
  } catch (error) {
    const codigo = (error as NodeJS.ErrnoException).code;
    return { archivo: archivoVacio(), ...(codigo === 'ENOENT' ? {} : { error: `no se pudo leer ${ruta}: ${codigo ?? String(error)}` }) };
  }
  try {
    const crudo = JSON.parse(texto) as unknown;
    if (!crudo || typeof crudo !== 'object' || (crudo as { version?: unknown }).version !== 1 || !Array.isArray((crudo as { hosts?: unknown }).hosts)) {
      return { archivo: archivoVacio(), error: `${ruta} no tiene el formato { version: 1, hosts: [...] }` };
    }
    const hosts: HostAprobado[] = [];
    for (const h of (crudo as { hosts: unknown[] }).hosts) {
      if (!h || typeof h !== 'object') continue;
      const r = h as Record<string, unknown>;
      if (typeof r.host !== 'string' || !r.host.trim()) continue;
      if (r.proyecto !== undefined && (typeof r.proyecto !== 'string' || !path.isAbsolute(r.proyecto))) continue;
      hosts.push({ host: r.host.trim().toLowerCase(), ...(typeof r.proyecto === 'string' ? { proyecto: r.proyecto } : {}), desde: typeof r.desde === 'string' ? r.desde : '', ...(typeof r.comando === 'string' ? { comando: r.comando } : {}) });
    }
    return { archivo: { version: 1, hosts } };
  } catch (error) {
    return { archivo: archivoVacio(), error: `${ruta} no es JSON válido: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Hosts aprendidos que valen en `cwd` (globales y los de un proyecto que contiene a `cwd`). */
export function hostsAprobadosPara(archivo: ArchivoRedAprobados, cwd: string): string[] {
  return [...new Set(archivo.hosts.filter((h) => !h.proyecto || dentroDe(h.proyecto, cwd)).map((h) => h.host))];
}

/**
 * Hosts aprendidos para esta evaluación (sólo lectura del archivo). Vacío si el archivo
 * no existe, está roto o cae dentro del proyecto.
 */
export function hostsAprendidos(env: NodeJS.ProcessEnv | undefined, homeDir: string | undefined, cwd: string): string[] {
  if (!homeDir) return [];
  const ruta = rutaRedAprobados(env, homeDir);
  if (archivoDentroDelProyecto(ruta, cwd)) return [];
  return hostsAprobadosPara(leerRedAprobados(ruta).archivo, cwd);
}

/** El comando exacto para permitir un host siempre en este proyecto (la salida del hook lo sugiere; no lo corre). */
export function comandoParaAprobar(host: string, cwd: string): string {
  const proyecto = real(raizDeProyecto(cwd));
  // En Windows (cmd y PowerShell) la barra invertida es separador: comillas dobles sólo si hay espacios.
  const citado = process.platform === 'win32'
    ? /[\s"]/.test(proyecto) ? `"${proyecto.replace(/"/g, '')}"` : proyecto
    : /^[\w@%+=:,./-]+$/.test(proyecto) ? proyecto : `'${proyecto.replace(/'/g, `'\\''`)}'`;
  return `remand red aprobar ${host} --proyecto ${citado}`;
}
