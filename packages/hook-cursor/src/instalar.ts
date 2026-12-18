import os from 'node:os';
import path from 'node:path';
import { rutaBinHook } from '@remand/hook-claude/bin';
import { citarParte, escribirConfigJson, esObjeto, leerConfigJson, respaldarConfig, type ObjetoJson } from '@remand/hook-claude/config-json';
import { EVENTOS_CURSOR } from './traducir.js';

/**
 * Instalador de Remand en los hooks de Cursor (`hooks.json`, `"version": 1`).
 * https://cursor.com/docs/agent/hooks#configuration
 */

export type AlcanceCursor = 'proyecto' | 'usuario' | 'sistema';

export interface OpcionesInstalarCursor {
  alcance?: AlcanceCursor;
  /** Ruta explícita del hooks.json (tiene prioridad sobre el alcance). */
  archivo?: string;
  /** Carpeta del proyecto (por defecto, la actual). */
  proyecto?: string;
  home?: string;
  plataforma?: NodeJS.Platform;
  /** Comando base del hook (por defecto: node + remand-hook.js de esta instalación). */
  comando?: string;
  /** Sólo calcular, no escribir. */
  simular?: boolean;
}

export interface ResultadoInstalarCursor {
  archivo: string;
  comando: string;
  escrito: boolean;
  respaldo?: string;
  config: ObjetoJson;
  eventos: string[];
}

/** Segundos que Cursor espera al hook; el adaptador corta antes (REMAND_TIMEOUT_MS, 20 s). */
export const TIMEOUT_CURSOR_S = 30;

export function rutaHooksCursor(o: OpcionesInstalarCursor = {}): string {
  if (o.archivo) return path.resolve(o.archivo);
  const plataforma = o.plataforma ?? process.platform;
  if (o.alcance === 'usuario') return path.join(o.home ?? os.homedir(), '.cursor', 'hooks.json');
  if (o.alcance === 'sistema') {
    if (plataforma === 'darwin') return '/Library/Application Support/Cursor/hooks.json';
    if (plataforma === 'win32') return 'C:\\ProgramData\\Cursor\\hooks.json';
    return '/etc/cursor/hooks.json';
  }
  return path.join(path.resolve(o.proyecto ?? process.cwd()), '.cursor', 'hooks.json');
}

export function comandoHookCursor(o: OpcionesInstalarCursor = {}): string {
  if (o.comando) return `${o.comando} hook cursor`;
  const override = process.env.REMAND_HOOK_COMMAND;
  if (override) return `${override} hook cursor`;
  return [citarParte(process.execPath, o.plataforma), citarParte(rutaBinHook(), o.plataforma), 'hook', 'cursor'].join(' ');
}

/** ¿La entrada es de Remand? (comando `... remand-hook|remand ... hook cursor`). */
export function esEntradaRemandCursor(entrada: unknown): boolean {
  if (!esObjeto(entrada) || typeof entrada.command !== 'string') return false;
  return /\bhook cursor\s*$/.test(entrada.command) && /remand-hook|remand/i.test(entrada.command);
}

function sinRemand(lista: unknown): unknown[] {
  return (Array.isArray(lista) ? lista : []).filter((e) => !esEntradaRemandCursor(e));
}

export function instalarCursor(o: OpcionesInstalarCursor = {}): ResultadoInstalarCursor {
  const archivo = rutaHooksCursor(o);
  const comando = comandoHookCursor(o);
  const actual = leerConfigJson(archivo);
  const hooks = esObjeto(actual.hooks) ? { ...actual.hooks } : {};
  for (const evento of EVENTOS_CURSOR) {
    // failClosed: si el hook no arranca, se cuelga o se cae, Cursor bloquea en vez de dejar pasar.
    hooks[evento] = [{ command: comando, timeout: TIMEOUT_CURSOR_S, failClosed: true }, ...sinRemand(hooks[evento])];
  }
  const nueva: ObjetoJson = { ...actual, version: typeof actual.version === 'number' ? actual.version : 1, hooks };
  const base = { archivo, comando, config: nueva, eventos: [...EVENTOS_CURSOR] };
  if (JSON.stringify(nueva) === JSON.stringify(actual) || o.simular) return { ...base, escrito: false };
  const respaldo = respaldarConfig(archivo);
  escribirConfigJson(archivo, nueva);
  return { ...base, escrito: true, ...(respaldo ? { respaldo } : {}) };
}

export interface ResultadoDesinstalarCursor {
  archivo: string;
  escrito: boolean;
  quitadas: number;
  respaldo?: string;
}

export function desinstalarCursor(o: OpcionesInstalarCursor = {}): ResultadoDesinstalarCursor {
  const archivo = rutaHooksCursor(o);
  const actual = leerConfigJson(archivo);
  if (!esObjeto(actual.hooks)) return { archivo, escrito: false, quitadas: 0 };
  const hooks: ObjetoJson = {};
  let quitadas = 0;
  for (const [evento, lista] of Object.entries(actual.hooks)) {
    if (!Array.isArray(lista)) {
      hooks[evento] = lista;
      continue;
    }
    const resto = sinRemand(lista);
    quitadas += lista.length - resto.length;
    if (resto.length) hooks[evento] = resto;
  }
  if (quitadas === 0) return { archivo, escrito: false, quitadas: 0 };
  const respaldo = respaldarConfig(archivo);
  escribirConfigJson(archivo, { ...actual, hooks });
  return { archivo, escrito: true, quitadas, ...(respaldo ? { respaldo } : {}) };
}
