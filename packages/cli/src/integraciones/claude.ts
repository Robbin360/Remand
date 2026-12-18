import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { planInstallHook, installHook, readSettingsFile, remandHookCommands, uninstallHook } from '@remand/hook-claude/install';
import type { Chequeo, Contexto, Integracion, ResultadoIntegracion } from '../registro.js';
import { registrarIntegracion } from '../registro.js';
import { sondearHook } from '../sonda.js';
import { enPath, legible, partirComando, respaldarArchivo } from '../util.js';

/**
 * Claude Code. `remand init` instala en `.claude/settings.local.json` del proyecto
 * (archivo personal: lleva rutas absolutas de esta máquina y Claude Code no lo sube
 * a git) o, con `--usuario`, en `~/.claude/settings.json`.
 */
export function rutasSettings(ctx: Pick<Contexto, 'proyecto' | 'home'>) {
  return {
    proyectoLocal: path.join(ctx.proyecto, '.claude', 'settings.local.json'),
    proyecto: path.join(ctx.proyecto, '.claude', 'settings.json'),
    usuario: path.join(ctx.home, '.claude', 'settings.json'),
  };
}

function destino(ctx: Contexto): string {
  const r = rutasSettings(ctx);
  return ctx.alcance === 'usuario' ? r.usuario : r.proyectoLocal;
}

function instalar(ctx: Contexto): ResultadoIntegracion {
  const settingsPath = destino(ctx);
  const plan = planInstallHook({ settingsPath });
  if (!plan.changes) return { cambios: [], notas: [`Claude Code: ya estaba instalado en ${legible(settingsPath, ctx)}`] };
  const respaldo = plan.before !== null ? respaldarArchivo(settingsPath, plan.before) : undefined;
  installHook({ settingsPath });
  const notas: string[] = [];
  if (ctx.alcance === 'proyecto' && ctx.repo && excluirDeGit(ctx.repo, settingsPath)) {
    notas.push('Claude Code: .claude/settings.local.json lleva rutas de esta máquina; lo agregué a .git/info/exclude para que no se suba');
  }
  return {
    cambios: [{ texto: `Claude Code: hook PreToolUse/PostToolUse (onFailure: block) en ${legible(settingsPath, ctx)}`, archivo: settingsPath, ...(respaldo ? { respaldo } : {}) }],
    notas,
  };
}

/** Agrega la ruta a .git/info/exclude si git no la ignora ya. Devuelve true si la agregó. */
function excluirDeGit(repo: string, archivo: string): boolean {
  const rel = path.relative(repo, archivo).split(path.sep).join('/');
  if (rel.startsWith('..')) return false;
  if (spawnSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: repo }).status === 0) return false;
  const r = spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) return false;
  const exclude = path.resolve(repo, r.stdout.trim());
  try {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const actual = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    fs.appendFileSync(exclude, `${actual && !actual.endsWith('\n') ? '\n' : ''}# Remand: hook local de Claude Code (rutas de esta máquina)\n/${rel}\n`);
    return true;
  } catch {
    return false;
  }
}

function desinstalar(ctx: Contexto, opciones: { global: boolean }): ResultadoIntegracion {
  const r = rutasSettings(ctx);
  const archivos = [r.proyectoLocal, r.proyecto, ...(opciones.global ? [r.usuario] : [])];
  const res: ResultadoIntegracion = { cambios: [], notas: [] };
  for (const archivo of archivos) {
    if (!fs.existsSync(archivo)) continue;
    let antes: string;
    try {
      antes = fs.readFileSync(archivo, 'utf8');
      const quitado = uninstallHook({ settingsPath: archivo });
      if (!quitado.written) continue;
    } catch (error) {
      res.notas.push(`Claude Code: no pude limpiar ${legible(archivo, ctx)} (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const respaldo = respaldarArchivo(archivo, antes);
    // Si el archivo quedó vacío (sólo listas de hooks vacías), se borra: lo había creado init.
    try {
      const quedo = readSettingsFile(archivo);
      const hooks = (quedo.hooks ?? {}) as Record<string, unknown>;
      const vacio = Object.keys(quedo).every((k) => k === 'hooks') && Object.values(hooks).every((v) => Array.isArray(v) && v.length === 0);
      if (vacio) fs.rmSync(archivo, { force: true });
    } catch {
      /* se deja como está */
    }
    res.cambios.push({ texto: `Claude Code: hooks de Remand quitados de ${legible(archivo, ctx)}`, archivo, respaldo });
  }
  if (!opciones.global && fs.existsSync(r.usuario)) {
    try {
      if (remandHookCommands(readSettingsFile(r.usuario)).pre.length) res.notas.push('Claude Code: sigue el hook global en ~/.claude/settings.json (quítalo con `remand uninstall --todo`)');
    } catch {
      /* nada */
    }
  }
  return res;
}

function verificar(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[] {
  const r = rutasSettings(ctx);
  const capa = 'hook Claude Code';
  const chequeos: Chequeo[] = [];
  const encontrados: Array<{ archivo: string; command: string; onFailure?: string }> = [];
  for (const archivo of [r.proyectoLocal, r.proyecto, r.usuario]) {
    if (!fs.existsSync(archivo)) continue;
    try {
      for (const pre of remandHookCommands(readSettingsFile(archivo)).pre) encontrados.push({ archivo, ...pre });
    } catch (error) {
      chequeos.push({ capa, nombre: 'settings legible', estado: 'fallo', detalle: `${legible(archivo, ctx)}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  if (!encontrados.length) {
    const det = detectar(ctx);
    chequeos.push(det.presente
      ? { capa, nombre: 'hook instalado', estado: 'fallo', detalle: `Claude Code está (${det.pistas.join(', ')}) pero sin hook de Remand: corre 'remand init'` }
      : { capa, nombre: 'hook instalado', estado: 'no-instalado', detalle: 'Claude Code no detectado' });
    return chequeos;
  }
  for (const e of encontrados) {
    const partes = partirComando(e.command);
    const iPre = partes.indexOf('pre');
    const [node, js] = iPre >= 2 ? [partes[iPre - 2], partes[iPre - 1]] : [undefined, partes[iPre - 1]];
    const donde = legible(e.archivo, ctx);
    if (process.env.REMAND_HOOK_COMMAND && e.command.startsWith(process.env.REMAND_HOOK_COMMAND)) {
      chequeos.push({ capa, nombre: 'hook instalado', estado: 'aviso', detalle: `${donde}: comando personalizado (REMAND_HOOK_COMMAND), no se puede verificar la ruta` });
      continue;
    }
    const faltan = [node, js].filter((p): p is string => Boolean(p) && path.isAbsolute(p as string) && !fs.existsSync(p as string));
    if (!js || faltan.length) {
      chequeos.push({ capa, nombre: 'hook instalado', estado: 'fallo', detalle: `${donde}: apunta a ${faltan.join(', ') || '(no entiendo el comando)'}, que no existe. Corre 'remand init' de nuevo` });
      continue;
    }
    chequeos.push({ capa, nombre: 'hook instalado', estado: 'ok', detalle: `${donde} -> ${js}` });
    chequeos.push(e.onFailure === 'block'
      ? { capa, nombre: 'falla cerrado', estado: 'ok', detalle: 'onFailure: block (Claude Code >= 2.1.295)' }
      : { capa, nombre: 'falla cerrado', estado: 'aviso', detalle: `${donde}: falta onFailure: block; si el hook no arranca, la acción pasaría` });
    if (opciones.ejecutar && node) chequeos.push(...sondearHook(capa, node, js, ctx.proyecto, 'claude-code', ctx.env));
  }
  return chequeos;
}

function detectar(ctx: Contexto) {
  const pistas: string[] = [];
  const bin = enPath('claude', ctx.env);
  if (bin) pistas.push(`'claude' en ${bin}`);
  if (fs.existsSync(path.join(ctx.home, '.claude'))) pistas.push('~/.claude');
  if (fs.existsSync(path.join(ctx.proyecto, '.claude'))) pistas.push('.claude/ en el proyecto');
  return { presente: pistas.length > 0, pistas };
}

export const claude: Integracion = {
  id: 'claude-code',
  nombre: 'Claude Code',
  alias: ['claude', 'claude-code', 'claudecode'],
  detectar,
  instalar,
  desinstalar,
  verificar,
};

registrarIntegracion(claude);
