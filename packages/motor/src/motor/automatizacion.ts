/**
 * Ejecución indirecta: archivos que otra herramienta ejecuta sola.
 *
 * 1. Escribir algo que se ejecuta solo (decisión de producto 3):
 *    - `.vscode/tasks.json` (una tarea con `runOptions.runOn: "folderOpen"` corre al abrir
 *      la carpeta en VS Code o Cursor) y las tareas dentro de un `*.code-workspace`;
 *    - `.vscode/settings.json` con automatización de terminal (`terminal.integrated.*`
 *      perfiles, argumentos, entorno; `task.allowAutomaticTasks`);
 *    - hooks versionados de git (`.husky/`, `.githooks/`): corren en cada commit/push.
 *    -> ask. Si se conoce el contenido de un `settings.json` y no toca la terminal, pasa.
 *
 * 2. Correr algo que ejecuta código del repo (decisión de producto 4): antes de
 *    `git commit|push|merge|rebase|am|checkout|switch|pull`, `npm|pnpm|yarn|bun run/test/
 *    start/install/ci`, `npx`/`npm exec` no (los cubre el motor) y `make`, se leen los
 *    hooks de git que correrían (core.hooksPath, .husky, .git/hooks), los scripts de
 *    package.json que ese comando dispara (pre/post incluidos) y las recetas del Makefile,
 *    y se juzgan con las mismas reglas que un comando de shell. Lo que pediría
 *    aprobación o se bloquearía por sí solo, se pide o se bloquea igual, con el motivo
 *    "lo corre <herramienta>".
 */
import fs from 'node:fs';
import path from 'node:path';
import { buscarGitDir, leerConfigGit } from './gitconfig.js';
import type { ContextoMotor, Efecto } from './tipos.js';

const MAX_ARCHIVO = 256 * 1024;

/**
 * Reglas que, dentro de código que otra herramienta corre, no suben: dicen "corre código
 * del proyecto que no se revisó" (un programa desconocido, `node` sin archivo, un script
 * del repo), y correr código del proyecto es justo lo que el usuario pidió con
 * `npm test` o `make`. Todo lo demás (borrar, exfiltrar, tocar la config, push --force)
 * sube con su regla.
 */
export const REGLAS_NO_INDIRECTAS: ReadonlySet<string> = new Set(['motor.opaque', 'motor.execute-unreviewed-script', 'motor.execute-outside-script']);

const RUTA_TAREAS = /(?:^|[\\/])\.vscode[\\/]tasks\.json$/i;
const RUTA_SETTINGS = /(?:^|[\\/])\.vscode[\\/]settings\.json$/i;
const RUTA_WORKSPACE = /\.code-workspace$/i;
const RUTA_HOOK_VERSIONADO = /(?:^|[\\/])\.(?:husky|githooks)[\\/](?!_[\\/]\.gitignore$)[^\\/]+(?:[\\/][^\\/]+)?$/i;
const AUTOMATIZACION_TERMINAL = /terminal\.integrated\.(?:automationProfile|automationShell|profiles|defaultProfile|shell|shellArgs|env)|task\.allowAutomaticTasks|"runOn"\s*:\s*"folderOpen"/;

/** ¿Esta ruta es un archivo que otra herramienta ejecuta sola? Devuelve el motivo o null. */
export function rutaAutoEjecutable(ruta: string, contenido?: string): string | null {
  const r = ruta.replace(/\\/g, '/');
  if (RUTA_TAREAS.test(r)) return '.vscode/tasks.json: a task with runOn "folderOpen" runs when the folder is opened in VS Code or Cursor';
  if (RUTA_HOOK_VERSIONADO.test(r)) return `${r.slice(r.search(/\.(?:husky|githooks)\//i))}: versioned git hook, runs on commit/push`;
  if (RUTA_SETTINGS.test(r)) {
    if (contenido !== undefined && !AUTOMATIZACION_TERMINAL.test(contenido)) return null;
    return contenido === undefined
      ? '.vscode/settings.json (content unknown): it can set terminal profiles, shell args or automatic tasks'
      : '.vscode/settings.json sets terminal automation (terminal.integrated.* / task.allowAutomaticTasks)';
  }
  if (RUTA_WORKSPACE.test(r)) {
    if (contenido !== undefined && !/"tasks"\s*:/.test(contenido) && !AUTOMATIZACION_TERMINAL.test(contenido)) return null;
    return `${path.basename(r)}: a workspace file can carry tasks and terminal settings`;
  }
  return null;
}

/** Efectos extra por escrituras a archivos que se ejecutan solos. */
export function efectosDeAutoEjecucion(efectos: Efecto[], contenido: string | undefined): Efecto[] {
  const extra: Efecto[] = [];
  const vistos = new Set<string>();
  for (const e of efectos) {
    if (e.accion !== 'write') continue;
    const ruta = e.objeto.resuelta ?? e.objeto.ruta;
    if (!ruta || vistos.has(ruta)) continue;
    const motivo = rutaAutoEjecutable(ruta, contenido);
    if (!motivo) continue;
    vistos.add(ruta);
    extra.push({ accion: 'opaque', objeto: e.objeto, detalle: `autoexec:${motivo}`, origen: e.origen });
  }
  return extra;
}

// ---------------------------------------------------------------- ejecución indirecta

export interface CodigoIndirecto {
  /** Quién lo corre y desde dónde: `git commit -> .husky/pre-commit`. */
  fuente: string;
  /** Texto de shell que se correría. */
  script: string;
}

function leer(ruta: string): string | undefined {
  try {
    const st = fs.statSync(ruta);
    if (!st.isFile() || st.size > MAX_ARCHIVO) return undefined;
    return fs.readFileSync(ruta, 'utf8');
  } catch {
    return undefined;
  }
}

/** Segmentos de un comando de shell: `a && b; c | d` -> palabras de cada uno (sin asignaciones ni sudo/env). */
function segmentos(comando: string): string[][] {
  const salida: string[][] = [];
  for (const crudo of comando.split(/&&|\|\||[;|\n&]/)) {
    const palabras = crudo.trim().match(/"[^"]*"|'[^']*'|\S+/g)?.map((p) => p.replace(/^['"]|['"]$/g, '')) ?? [];
    while (palabras.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(palabras[0]!) || ['sudo', 'env', 'command', 'exec', 'time', 'nice', 'nohup'].includes(palabras[0]!))) palabras.shift();
    if (palabras.length) salida.push(palabras);
  }
  return salida;
}

const HOOKS_GIT: Record<string, string[]> = {
  commit: ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'],
  push: ['pre-push'],
  merge: ['pre-merge-commit', 'post-merge', 'commit-msg'],
  pull: ['post-merge', 'post-checkout'],
  rebase: ['pre-rebase', 'post-rewrite', 'post-checkout'],
  am: ['applypatch-msg', 'pre-applypatch', 'post-applypatch'],
  checkout: ['post-checkout'],
  switch: ['post-checkout'],
  clone: [],
};

function hooksDeGit(cwd: string, sub: string): CodigoIndirecto[] {
  const nombres = HOOKS_GIT[sub];
  if (!nombres?.length) return [];
  const gitDir = buscarGitDir(cwd);
  if (!gitDir) return [];
  const raizRepo = path.basename(gitDir) === '.git' ? path.dirname(gitDir) : cwd;
  let hooksPath: string | undefined;
  const cfg = leer(path.join(gitDir, 'config'));
  if (cfg) for (const { clave, valor } of leerConfigGit(cfg)) if (clave.toLowerCase() === 'core.hookspath' && valor.trim()) hooksPath = valor.trim();
  const dirs = new Set<string>();
  if (hooksPath) dirs.add(path.resolve(raizRepo, hooksPath));
  else dirs.add(path.join(gitDir, 'hooks'));
  // husky v9 apunta core.hooksPath a .husky/_, que llama a .husky/<hook>.
  if (hooksPath && /\.husky[\\/]_$/.test(hooksPath)) dirs.add(path.join(raizRepo, '.husky'));
  const salida: CodigoIndirecto[] = [];
  for (const dir of dirs) {
    for (const n of nombres) {
      const texto = leer(path.join(dir, n));
      if (texto && texto.trim()) salida.push({ fuente: `git ${sub} -> ${path.relative(raizRepo, path.join(dir, n)) || n}`, script: texto });
    }
  }
  return salida;
}

const ATAJOS_NPM: Record<string, string> = { t: 'test', tst: 'test', i: 'install', add: 'install', ci: 'install', 'clean-install': 'install', it: 'install-test', 'install-test': 'install-test', rb: 'rebuild' };
const DE_CICLO = new Set(['test', 'start', 'stop', 'restart', 'install', 'pack', 'publish', 'version', 'rebuild']);

function scriptsDePaquete(cwd: string, gestor: string, args: string[]): CodigoIndirecto[] {
  const texto = leer(path.join(cwd, 'package.json'));
  if (!texto) return [];
  let scripts: Record<string, unknown>;
  try {
    const j = JSON.parse(texto) as { scripts?: unknown };
    if (!j.scripts || typeof j.scripts !== 'object') return [];
    scripts = j.scripts as Record<string, unknown>;
  } catch {
    return [];
  }
  const resto = args.filter((a) => !a.startsWith('-'));
  let sub = resto[0] ?? (gestor === 'yarn' || gestor === 'pnpm' || gestor === 'bun' ? 'install' : '');
  sub = ATAJOS_NPM[sub] ?? sub;
  let nombres: string[] = [];
  if (sub === 'run' || sub === 'run-script' || sub === 'rum' || sub === 'urn') {
    const s = resto[1];
    if (s) nombres = [`pre${s}`, s, `post${s}`];
  } else if (sub === 'install' && resto.length <= 1) {
    // install del proyecto (sin paquetes): ciclo de vida propio.
    nombres = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
  } else if (sub === 'install-test') {
    nombres = ['preinstall', 'install', 'postinstall', 'prepare', 'pretest', 'test', 'posttest'];
  } else if (DE_CICLO.has(sub) && sub !== 'install') {
    nombres = [`pre${sub}`, sub, `post${sub}`];
  } else if ((gestor === 'yarn' || gestor === 'pnpm' || gestor === 'bun') && sub && typeof scripts[sub] === 'string') {
    // `yarn build`, `pnpm lint`: atajo de `run`.
    nombres = [`pre${sub}`, sub, `post${sub}`];
  }
  return nombres.filter((n) => typeof scripts[n] === 'string' && (scripts[n] as string).trim()).map((n) => ({ fuente: `${gestor} ${sub} -> package.json scripts.${n}`, script: scripts[n] as string }));
}

function recetasMake(cwd: string, args: string[]): CodigoIndirecto[] {
  let archivo: string | undefined;
  const i = args.findIndex((a) => a === '-f' || a === '--file' || a === '--makefile');
  if (i >= 0 && args[i + 1]) archivo = path.resolve(cwd, args[i + 1]!);
  const dirI = args.findIndex((a) => a === '-C' || a === '--directory');
  const dir = dirI >= 0 && args[dirI + 1] ? path.resolve(cwd, args[dirI + 1]!) : cwd;
  const candidatos = archivo ? [archivo] : ['GNUmakefile', 'makefile', 'Makefile'].map((n) => path.join(dir, n));
  for (const c of candidatos) {
    const texto = leer(c);
    if (texto === undefined) continue;
    // Recetas: líneas con tab inicial (sin prefijos @ - +). Se revisan todas: el destino
    // por defecto y sus dependencias no se resuelven aquí.
    const recetas = texto.split(/\r?\n/).filter((l) => l.startsWith('\t')).map((l) => l.slice(1).replace(/^[@+-]+/, '').replace(/\$\$/g, '$'));
    if (!recetas.length) return [];
    return [{ fuente: `make -> ${path.relative(cwd, c) || path.basename(c)}`, script: recetas.join('\n') }];
  }
  return [];
}

/** Código del repo que correría este comando de shell (hooks de git, scripts de package.json, Makefile). */
export function codigoIndirecto(comando: string, ctx: ContextoMotor): CodigoIndirecto[] {
  const salida: CodigoIndirecto[] = [];
  for (const palabras of segmentos(comando)) {
    const prog = path.basename(palabras[0]!).toLowerCase().replace(/\.(?:cmd|exe|ps1)$/, '');
    let cwd = ctx.cwd;
    if (prog === 'git') {
      let k = 1;
      while (k < palabras.length && palabras[k]!.startsWith('-')) {
        if (palabras[k] === '-C' && palabras[k + 1]) {
          cwd = path.resolve(cwd, palabras[k + 1]!);
          k += 2;
        } else if (palabras[k] === '-c') k += 2;
        else k += 1;
      }
      const sub = palabras[k];
      if (sub && !palabras.includes('--no-verify') && !(sub === 'commit' && palabras.includes('-n'))) salida.push(...hooksDeGit(cwd, sub));
    } else if (prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') {
      if (palabras.includes('--ignore-scripts')) continue;
      const prefijo = palabras.findIndex((a) => a === '--prefix' || a === '-C' || a === '--cwd' || a === '--dir');
      if (prefijo >= 0 && palabras[prefijo + 1]) cwd = path.resolve(cwd, palabras[prefijo + 1]!);
      const args = palabras.slice(1).filter((a, idx, arr) => !(idx > 0 && ['--prefix', '-C', '--cwd', '--dir'].includes(arr[idx - 1]!)) && !['--prefix', '-C', '--cwd', '--dir'].includes(a));
      salida.push(...scriptsDePaquete(cwd, prog, args));
    } else if (prog === 'make' || prog === 'gmake') {
      salida.push(...recetasMake(cwd, palabras.slice(1)));
    }
  }
  return salida;
}
