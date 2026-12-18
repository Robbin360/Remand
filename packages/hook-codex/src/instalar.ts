import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rutaBinHook } from '@remand/hook-claude/bin';
import { citarParte, escribirConfigJson, esObjeto, leerConfigJson, respaldarConfig, type ObjetoJson } from '@remand/hook-claude/config-json';

/**
 * Instalador de Remand en los hooks de Codex CLI (`hooks.json`, mismo formato
 * de tres niveles que Claude Code: evento → grupo con matcher → handlers).
 * No toca `config.toml`: sólo lo lee para avisar si los hooks están apagados.
 * https://developers.openai.com/codex/hooks#where-codex-looks-for-hooks
 */

export type AlcanceCodex = 'usuario' | 'proyecto' | 'sistema';

export interface OpcionesInstalarCodex {
  alcance?: AlcanceCodex;
  archivo?: string;
  proyecto?: string;
  /** `$CODEX_HOME` (por defecto, la variable o `~/.codex`). */
  codexHome?: string;
  plataforma?: NodeJS.Platform;
  comando?: string;
  simular?: boolean;
}

export interface ResultadoInstalarCodex {
  archivo: string;
  comando: string;
  escrito: boolean;
  respaldo?: string;
  config: ObjetoJson;
  avisos: string[];
}

export const TIMEOUT_CODEX_S = 30;
export const MENSAJE_ESTADO = 'Remand revisa la acción';

export function codexHome(o: OpcionesInstalarCodex = {}): string {
  return path.resolve(o.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
}

export function rutaHooksCodex(o: OpcionesInstalarCodex = {}): string {
  if (o.archivo) return path.resolve(o.archivo);
  if (o.alcance === 'proyecto') return path.join(path.resolve(o.proyecto ?? process.cwd()), '.codex', 'hooks.json');
  if (o.alcance === 'sistema') {
    if ((o.plataforma ?? process.platform) === 'win32') {
      return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'OpenAI', 'Codex', 'hooks.json');
    }
    return '/etc/codex/hooks.json';
  }
  return path.join(codexHome(o), 'hooks.json');
}

/**
 * Codex en Windows no acepta rutas con `\` entrecomilladas en `command`: el hook
 * muere antes de arrancar y Codex deja pasar la acción (fail-open, verificado con
 * codex-cli 0.178.0). Usa siempre `/`; sólo agrega comillas si hay espacios.
 */
export function citarParteCodex(ruta: string, plataforma: NodeJS.Platform = process.platform): string {
  if (plataforma !== 'win32') return citarParte(ruta, plataforma);
  const posix = ruta.replace(/\\/g, '/');
  return /\s/.test(posix) ? `"${posix}"` : posix;
}

export function comandoHookCodex(o: OpcionesInstalarCodex = {}): string {
  if (o.comando) return `${o.comando} hook codex`;
  const override = process.env.REMAND_HOOK_COMMAND;
  if (override) return `${override} hook codex`;
  return [citarParteCodex(process.execPath, o.plataforma), citarParteCodex(rutaBinHook(), o.plataforma), 'hook', 'codex'].join(' ');
}

function esHandlerRemand(h: unknown): boolean {
  return esObjeto(h) && typeof h.command === 'string' && /\bhook codex\s*$/.test(h.command) && /remand-hook|remand/i.test(h.command);
}

/** Un grupo es de Remand si alguno de sus handlers lo es. */
export function esGrupoRemandCodex(grupo: unknown): boolean {
  return esObjeto(grupo) && Array.isArray(grupo.hooks) && grupo.hooks.some(esHandlerRemand);
}

function sinRemand(lista: unknown): unknown[] {
  return (Array.isArray(lista) ? lista : []).filter((g) => !esGrupoRemandCodex(g));
}

/** Avisos sobre config.toml: `[features] hooks = false` apaga todos los hooks. */
export function avisosConfigToml(dir: string): string[] {
  const avisos: string[] = [];
  const ruta = path.join(dir, 'config.toml');
  let texto: string;
  try {
    texto = fs.readFileSync(ruta, 'utf8');
  } catch {
    return avisos;
  }
  let seccion = '';
  for (const linea of texto.split(/\r?\n/)) {
    const l = linea.replace(/#.*$/, '').trim();
    const s = /^\[([^\]]+)\]$/.exec(l);
    if (s) {
      seccion = s[1].trim();
      continue;
    }
    const apagado = /^(?:hooks|codex_hooks)\s*=\s*false$/.test(l) && seccion === 'features';
    const apagadoPunto = /^features\.(?:hooks|codex_hooks)\s*=\s*false$/.test(l) && seccion === '';
    if (apagado || apagadoPunto) avisos.push(`${ruta} tiene los hooks apagados ([features] hooks = false): Remand no va a correr hasta que lo saques.`);
    if (/^allow_managed_hooks_only\s*=\s*true$/.test(l)) avisos.push(`${ruta}: allow_managed_hooks_only = true ignora hooks de usuario y proyecto; usa --sistema.`);
  }
  return avisos;
}

export function instalarCodex(o: OpcionesInstalarCodex = {}): ResultadoInstalarCodex {
  const archivo = rutaHooksCodex(o);
  const comando = comandoHookCodex(o);
  const actual = leerConfigJson(archivo);
  const hooks = esObjeto(actual.hooks) ? { ...actual.hooks } : {};
  // Sin matcher: todas las herramientas que pasan por el camino de hooks (Bash, apply_patch, MCP, funciones locales).
  hooks.PreToolUse = [
    { hooks: [{ type: 'command', command: comando, timeout: TIMEOUT_CODEX_S, statusMessage: MENSAJE_ESTADO }] },
    ...sinRemand(hooks.PreToolUse),
  ];
  const nueva: ObjetoJson = { ...actual, hooks };
  const avisos = [
    ...avisosConfigToml(path.dirname(archivo)),
    ...(path.dirname(archivo) !== codexHome(o) ? avisosConfigToml(codexHome(o)) : []),
  ];
  if (o.alcance !== 'sistema') {
    avisos.push('Codex no corre un hook nuevo o cambiado hasta que lo revisas y le das confianza: abre /hooks en Codex y aprueba el de Remand. Hasta entonces, NO protege.');
  }
  if (o.alcance === 'proyecto') avisos.push('Los hooks de proyecto sólo cargan si el proyecto es de confianza para Codex.');
  const base = { archivo, comando, config: nueva, avisos };
  if (JSON.stringify(nueva) === JSON.stringify(actual) || o.simular) return { ...base, escrito: false };
  const respaldo = respaldarConfig(archivo);
  escribirConfigJson(archivo, nueva);
  return { ...base, escrito: true, ...(respaldo ? { respaldo } : {}) };
}

export interface ResultadoDesinstalarCodex {
  archivo: string;
  escrito: boolean;
  quitadas: number;
  respaldo?: string;
}

export function desinstalarCodex(o: OpcionesInstalarCodex = {}): ResultadoDesinstalarCodex {
  const archivo = rutaHooksCodex(o);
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
