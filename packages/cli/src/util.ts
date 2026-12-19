import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { raizRepo } from '@remand/git-guard';
import { rutaBinHook } from '@remand/hook-claude/bin';
import type { Contexto } from './registro.js';

export function homeDe(env: NodeJS.ProcessEnv = process.env): string {
  return process.platform === 'win32' ? env.USERPROFILE || env.HOME || os.homedir() : env.HOME || env.USERPROFILE || os.homedir();
}

export interface DestinoHome {
  home: string;
  /** true sólo si el destino vino de una variable explícita y se verificó escribible. */
  confirmado: boolean;
  motivo?: string;
}

/**
 * Resuelve el directorio destino para una operación de escritura (`init`, instaladores)
 * SIN caer al perfil real: exige una variable explícita (HOME/USERPROFILE) y verifica que
 * el directorio exista o se pueda crear y sea escribible. Si `confirmado` es false, el
 * llamador no debe escribir nada (ni a medias). `homeDe` sigue existiendo para lecturas y
 * detección, donde el fallback a `os.homedir()` es inofensivo.
 */
export function confirmarHomeDestino(env: NodeJS.ProcessEnv = process.env): DestinoHome {
  const explicito = process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  if (!explicito || !explicito.trim()) {
    return { home: '', confirmado: false, motivo: 'HOME/USERPROFILE no está definido: no instalo en el perfil real por defecto' };
  }
  const home = path.resolve(explicito);
  try {
    fs.mkdirSync(home, { recursive: true });
    const modos = process.platform === 'win32' ? fs.constants.W_OK : fs.constants.W_OK | fs.constants.X_OK;
    fs.accessSync(home, modos);
    return { home, confirmado: true };
  } catch (error) {
    const detalle = error instanceof Error ? error.message : String(error);
    return { home, confirmado: false, motivo: `no puedo escribir en el directorio destino ${home} (${detalle})` };
  }
}

export function crearContexto(opciones: { dir?: string; alcance?: 'proyecto' | 'usuario'; env?: NodeJS.ProcessEnv } = {}): Contexto {
  const env = opciones.env ?? process.env;
  const base = path.resolve(opciones.dir ?? process.cwd());
  const repo = raizRepo(base);
  return {
    proyecto: repo ?? base,
    repo,
    home: homeDe(env),
    env,
    node: process.execPath,
    js: rutaBinHook(),
    alcance: opciones.alcance ?? 'proyecto',
  };
}

/** Busca un ejecutable en el PATH sin ejecutar nada. */
export function enPath(nombre: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidato = path.join(dir, nombre + ext);
      try {
        const st = fs.statSync(candidato);
        if (st.isFile()) {
          if (process.platform !== 'win32') fs.accessSync(candidato, fs.constants.X_OK);
          return candidato;
        }
      } catch {
        /* sigue */
      }
    }
  }
  return null;
}

export const existe = (ruta: string) => fs.existsSync(ruta);

function sello(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Copia `archivo` a `archivo.remand-respaldo-<fecha>` antes de cambiarlo. */
export function respaldarArchivo(archivo: string, contenido?: string): string {
  let destino = `${archivo}.remand-respaldo-${sello()}`;
  for (let n = 2; fs.existsSync(destino); n++) destino = `${archivo}.remand-respaldo-${sello()}-${n}`;
  if (contenido !== undefined) fs.writeFileSync(destino, contenido, { mode: 0o600 });
  else fs.copyFileSync(archivo, destino);
  try {
    fs.chmodSync(destino, 0o600);
  } catch {
    /* Windows */
  }
  return destino;
}

/** Ruta legible: relativa al proyecto o con `~`. */
export function legible(ruta: string, ctx: Pick<Contexto, 'proyecto' | 'home'>): string {
  const rel = path.relative(ctx.proyecto, ruta);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  const relHome = path.relative(ctx.home, ruta);
  if (relHome && !relHome.startsWith('..') && !path.isAbsolute(relHome)) return `~/${relHome}`;
  return ruta;
}

/** Separa `'a' 'b' pre --client x` en partes, respetando comillas simples y dobles. */
export function partirComando(comando: string): string[] {
  const partes: string[] = [];
  let actual = '';
  let hay = false;
  for (let i = 0; i < comando.length; i++) {
    const c = comando[i];
    if (c === "'") {
      hay = true;
      const fin = comando.indexOf("'", i + 1);
      actual += comando.slice(i + 1, fin < 0 ? undefined : fin);
      i = fin < 0 ? comando.length : fin;
    } else if (c === '"') {
      hay = true;
      let j = i + 1;
      while (j < comando.length && comando[j] !== '"') {
        // En Windows las comillas dobles no escapan las barras invertidas:
        // "C:\Users\..." debe conservar cada separador de ruta.
        if (comando[j] === '\\' && j + 1 < comando.length && process.platform !== 'win32') j++;
        actual += comando[j];
        j++;
      }
      i = j;
    } else if (c === '\\' && i + 1 < comando.length && process.platform !== 'win32') {
      actual += comando[++i];
      hay = true;
    } else if (/\s/.test(c)) {
      if (hay) partes.push(actual);
      actual = '';
      hay = false;
    } else {
      actual += c;
      hay = true;
    }
  }
  if (hay) partes.push(actual);
  return partes;
}

export function flag(args: string[], nombre: string): string | undefined {
  const i = args.indexOf(nombre);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v && !v.startsWith('-') ? v : undefined;
}

export function escribir(texto: string): void {
  process.stdout.write(texto);
}
export function escribirError(texto: string): void {
  process.stderr.write(texto);
}
