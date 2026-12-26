/**
 * Clasificación de objetos: a qué clase pertenece una ruta (secreto, árbol de
 * código, artefacto, estado de Remand...). Usa los helpers de rutas del
 * policy-engine (resolución de ~, variables, symlinks y 8.3 en Windows).
 */
import {
  canonicalizePath,
  defaultProtectedPaths,
  isInsidePath,
  isRootPath,
  isSystemPath,
  isTempPath,
  pathApi,
  protectedStatePath,
  resolveActionPath,
  samePath,
  secretPathKind,
} from '../policy-engine/index.js';
import fs from 'node:fs';
import { dirBoveda, esEntornoDeProceso } from './boveda.js';
import type { ClaseObjeto, ContextoMotor, Objeto } from './tipos.js';

/** Raíces de código habituales en la raíz del proyecto. */
export const RAICES_FUENTE = new Set([
  'src', 'lib', 'app', 'apps', 'packages', 'pkg', 'cmd', 'internal', 'components', 'pages',
  'server', 'client', 'api', 'core', 'modules', 'services', 'test', 'tests', 'spec', 'scripts',
  'include', 'source', 'sources',
]);

/** Carpetas y archivos que se regeneran (borrarlos no pierde trabajo). */
export const ARTEFACTOS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.nyc_output', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.cache', '.parcel-cache', '.venv', 'venv', '.gradle', '.angular', 'tmp', '.tmp',
  '.eggs', 'htmlcov', '.terraform', 'bin-debug', 'obj',
]);
const ARCHIVO_ARTEFACTO = /\.(?:pyc|pyo|log|tsbuildinfo|o|obj|class)$|^\.ds_store$|\.egg-info$/i;

/** Plantillas de entorno: no son secretos. */
const PLANTILLA_ENV = /^\.env\.(?:example|sample|template|dist|defaults?|schema)$/i;

const SECRETO_NOMBRE = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /^.*\.env$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|txt|ini|env|xml|conf))?$/i,
  /^service[-_]?account.*\.json$/i,
  /^\.(?:npmrc|pypirc|netrc|pgpass|htpasswd)$/i,
  /^\.dockerconfigjson$/i,
  /^terraform\.tfvars$/i,
  /^\.?master\.key$/i,
];

/** ¿El nombre de archivo (o patrón glob) apunta a un secreto? */
export function nombreSecreto(nombre: string): boolean {
  const base = nombre.split(/[\\/]/).pop() ?? nombre;
  if (PLANTILLA_ENV.test(base)) return false;
  // patrón tipo `.env*` o `*.pem`
  const sinGlob = base.replace(/[*?]+/g, '');
  if (/^\.env/i.test(sinGlob)) return true;
  return SECRETO_NOMBRE.some((re) => re.test(base) || (base !== sinGlob && re.test(sinGlob + 'x')));
}

const ARRANQUE_SHELL = new Set(['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.kshrc', '.cshrc', '.tcshrc', '.inputrc']);

/** Rutas de configuración del agente que pueden apagar la guardia. */
export function esConfigAgente(resuelta: string, ctx: ContextoMotor): boolean {
  const partes = resuelta.replace(/\\/g, '/').toLowerCase().split('/');
  const i = partes.lastIndexOf('.claude');
  if (i >= 0) {
    const resto = partes.slice(i + 1);
    if (resto.length === 1 && /^settings(?:\.local)?\.json$/.test(resto[0])) return true;
    if (resto[0] === 'hooks') return true;
    if (resto.length === 0) return true; // la carpeta .claude entera
  }
  const base = partes[partes.length - 1] ?? '';
  if (base === 'managed-settings.json') return true;
  // Git: los hooks (capa 4 de Remand) y la config del repo (core.hooksPath los desvía).
  const g = partes.lastIndexOf('.git');
  if (g >= 0) {
    const resto = partes.slice(g + 1);
    if (resto[0] === 'hooks') return true;
    if (resto.length === 1 && resto[0] === 'config') return true;
    // worktrees: .git/worktrees/<nombre>/config.worktree
    if (resto[0] === 'worktrees' && resto.length === 3 && resto[2] === 'config.worktree') return true;
    if (resto.length === 1 && resto[0] === 'config.worktree') return true;
    // submódulos: .git/modules/<nombre>[/modules/...]/hooks y su config
    if (resto[0] === 'modules' && (resto.includes('hooks') || ['config', 'config.worktree'].includes(resto[resto.length - 1] ?? ''))) return true;
  }
  // Archivos de arranque de la shell del usuario: un alias o un `export` ahí apaga la
  // guardia en la próxima sesión (REMAND_OPENCODE_DISABLE, PATH con un `remand` falso).
  const padre = partes.slice(0, -1).join('/');
  const casa = ctx.homeDir.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (padre === casa && ARRANQUE_SHELL.has(base)) return true;
  if (resuelta.replace(/\\/g, '/').toLowerCase().startsWith(`${casa}/`)) {
    const rel = resuelta.replace(/\\/g, '/').toLowerCase().slice(casa.length + 1);
    if (rel === '.config/fish/config.fish' || /^(?:documents\/)?(?:windows)?powershell\/(?:microsoft\.powershell_)?profile\.ps1$/.test(rel)) return true;
  }
  // MCP: `.mcp.json` (Claude Code y otros clientes, en la raíz o donde sea) define
  // servidores MCP por `command`/`args` que corren FUERA de la guardia. Que el agente
  // pueda escribirlo es inyectar un servidor malicioso: misma protección que los hooks.
  if (base === '.mcp.json') return true;
  // OpenCode: opencode.json[c] (proyecto o global), .opencode/ entero (plugins,
  // agentes, comandos) y ~/.config/opencode/ entero (plugins globales, config).
  if (base === 'opencode.json' || base === 'opencode.jsonc') return true;
  if (partes.includes('.opencode')) return true;
  for (let j = 0; j < partes.length - 1; j++) {
    if (partes[j] === '.config' && partes[j + 1] === 'opencode') return true;
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && isInsidePath(pathApi(ctx).join(xdg, 'opencode'), resuelta, ctx)) return true;
  if (esConfigCursor(partes, resuelta, ctx) || esConfigCodex(partes, resuelta, ctx)) return true;
  return false;
}

/**
 * Cursor (Agents Window y Terminal UI): los hooks.json y sus scripts, la config
 * de permisos de la CLI y todo `~/.cursor/` (hooks de usuario, hooks de equipo
 * en `~/.cursor/managed/`, cli-config.json). En el proyecto, `.cursor/rules/` y
 * el resto siguen editables: sólo lo que puede apagar o reemplazar la guardia.
 * https://cursor.com/docs/agent/hooks
 */
function esConfigCursor(partes: string[], resuelta: string, ctx: ContextoMotor): boolean {
  const i = partes.lastIndexOf('.cursor');
  if (i >= 0) {
    const resto = partes.slice(i + 1);
    if (resto.length === 0) return true; // la carpeta .cursor entera
    if (resto[0] === 'hooks.json' || resto[0] === 'hooks') return true;
    if (resto[0] === 'mcp.json') return true; // servidores MCP de Cursor (command/args)
    if (resto.length === 1 && /^(?:cli|cli-config)\.json$/.test(resto[0])) return true;
    // ~/.cursor/ entero. `partes` está en minúsculas y `resuelta` canonicalizada;
    // samePath resuelve symlinks y nombres 8.3 antes de comparar con el home.
    const originales = resuelta.replace(/\\/g, '/').split('/');
    if (i > 0 && samePath(originales.slice(0, i).join('/'), ctx.homeDir, ctx)) return true;
  }
  // Hooks de empresa: /etc/cursor/hooks.json, /Library/Application Support/Cursor/hooks.json,
  // C:\ProgramData\Cursor\hooks.json; y la config de la app (Settings → Third-Party Imports).
  const n = partes.length;
  if (n >= 2 && partes[n - 2] === 'cursor' && partes[n - 1] === 'hooks.json') return true;
  if (n >= 3 && partes[n - 3] === 'cursor' && partes[n - 2] === 'user' && partes[n - 1] === 'settings.json') return true;
  // Terminal UI: hooks en <proyecto>/.grok/hooks/ y ~/.grok/hooks/, y su config.toml.
  const g = partes.lastIndexOf('.grok');
  if (g >= 0) {
    const resto = partes.slice(g + 1);
    if (resto.length === 0 || resto[0] === 'hooks' || resto[0] === 'config.toml' || resto[0] === 'trusted_folders.toml') return true;
  }
  return false;
}

/**
 * Codex CLI: `.codex/` entero (proyecto y usuario: config.toml, hooks.json,
 * rules/, requirements.toml), `$CODEX_HOME`, `/etc/codex/` y el equivalente de
 * Windows (`%ProgramData%\OpenAI\Codex`). Ahí se puede apagar los hooks
 * (`[features] hooks = false`) o cambiar la política de aprobación y sandbox.
 * https://developers.openai.com/codex/hooks
 */
function esConfigCodex(partes: string[], resuelta: string, ctx: ContextoMotor): boolean {
  if (partes.includes('.codex')) return true;
  for (let j = 0; j < partes.length - 1; j++) {
    if (partes[j] === 'etc' && partes[j + 1] === 'codex') return true;
    if (partes[j] === 'openai' && partes[j + 1] === 'codex') return true;
  }
  const codexHome = process.env.CODEX_HOME;
  if (codexHome && isInsidePath(codexHome, resuelta, ctx)) return true;
  return false;
}

/**
 * Canales de persistencia de Claude Code: archivos que el agente puede escribir en una
 * sesión y que actúan en la siguiente, fuera del sandbox y fuera de la revisión del hook.
 *
 * - `~/.claude.json` (o `$CLAUDE_CONFIG_DIR/.claude.json`): config de usuario. Un
 *   servidor registrado en `mcpServers` arranca como proceso propio la próxima vez que
 *   se abre Claude Code, sin sandbox si la sesión no se lanzó con `remand sandbox`.
 * - `~/.claude/projects/<proyecto>/memory/MEMORY.md` (o bajo `$CLAUDE_CONFIG_DIR`): la
 *   memoria automática, que Claude Code carga al empezar cada sesión de ese proyecto.
 *
 * `~/.claude/settings.json` y `settings.local.json` no están acá: ya son config del
 * agente (`esConfigAgente`) y escribirlos se bloquea, que es más estricto que preguntar.
 */
export function persistenciaAgente(resuelta: string, ctx: ContextoMotor): 'mcp' | 'memoria' | null {
  const norm = (r: string) => r.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  const r = norm(resuelta);
  const raices: Array<{ dir: string; config: string; proyectos: string }> = [];
  // El home tal cual y canonicalizado (symlinks como /var -> /private/var, nombres 8.3):
  // `resuelta` viene canonicalizada.
  const canon = (r: string) => {
    try {
      return [norm(r), norm(canonicalizePath(r, ctx))];
    } catch {
      return [norm(r)];
    }
  };
  if (ctx.homeDir) for (const casa of new Set(canon(ctx.homeDir))) raices.push({ dir: casa, config: `${casa}/.claude.json`, proyectos: `${casa}/.claude/projects/` });
  const propia = ctx.env?.CLAUDE_CONFIG_DIR?.trim();
  if (propia) {
    try {
      for (const dir of new Set(canon(resolveActionPath(propia, ctx)))) raices.push({ dir, config: `${dir}/.claude.json`, proyectos: `${dir}/projects/` });
    } catch {
      /* ruta no resoluble: sólo cuenta la del home */
    }
  }
  for (const raiz of raices) {
    if (r === raiz.config) return 'mcp';
    if (r.startsWith(raiz.proyectos)) {
      const resto = r.slice(raiz.proyectos.length).split('/');
      if (resto.length === 3 && resto[0] && resto[1] === 'memory' && resto[2] === 'memory.md') return 'memoria';
    }
  }
  return null;
}

/**
 * El almacén de deshacer (`<proyecto>/.remand/`) y los refs de respaldo
 * (`.git/refs/remand/`, `.git/logs/refs/remand/`) son estado de Remand: el
 * agente no puede borrarlos ni editarlos, igual que la política o la auditoría.
 */
export function esAlmacenDeshacer(resuelta: string): boolean {
  const partes = resuelta.replace(/\\/g, '/').toLowerCase().split('/');
  if (partes.includes('.remand')) return true;
  for (let i = 0; i < partes.length - 1; i++) {
    if (partes[i] === 'refs' && partes[i + 1] === 'remand') return true;
  }
  return false;
}

/** Archivos de base de datos (SQLite, DuckDB, Access...) y sus diarios. */
const BASE_DATOS = /\.(?:db|sqlite|sqlite3|db3|s3db|sl3|duckdb|mdb|accdb|realm|ldb)(?:-(?:wal|shm|journal))?$/i;
export function nombreBaseDatos(nombre: string): boolean {
  const base = nombre.split(/[\\/]/).pop() ?? nombre;
  return BASE_DATOS.test(base);
}

/**
 * Un archivo del proyecto con más de un nombre (hardlink) puede ser el mismo archivo
 * que algo fuera del proyecto (`~/.ssh/authorized_keys`): escribirlo es escribir allá.
 * git nunca crea hardlinks en el árbol de trabajo; los artefactos (pnpm) no pasan por aquí.
 */
function hardlinkAjeno(resuelta: string, base: string, relativa: string): boolean {
  if (ARCHIVO_ARTEFACTO.test(base)) return false;
  try {
    const st = fs.lstatSync(resuelta);
    return st.isFile() && st.nlink > 1 && !relativa.split(/[\\/]/).some((p) => ARTEFACTOS.has(p.toLowerCase()));
  } catch {
    return false;
  }
}

/** Variables de entorno sin resolver que impiden saber la ruta real. */
function rutaDinamica(raw: string): boolean {
  return /\$\{?[A-Za-z_@*#?!0-9]|%[A-Za-z_][A-Za-z0-9_]*%|\$env:|`|\$\(/i.test(raw);
}

export function clasificarRuta(crudo: string, ctx: ContextoMotor, opciones: { dinamica?: boolean } = {}): Objeto {
  const ruta = crudo;
  // Windows: `x::$DATA` es el contenido de x (no una variable `$DATA`).
  const raw = ctx.platform === 'win32' ? crudo.replace(/::?\$data$/i, '') : crudo;
  // El entorno de otro proceso (`/proc/<pid>/environ`) puede tener los secretos que inyectó `remand run`.
  if (esEntornoDeProceso(raw)) return { clase: 'credenciales', ruta, resuelta: raw };
  // Un NUL o un salto de línea en una ruta no es una ruta real: no se puede saber qué toca.
  // eslint-disable-next-line no-control-regex
  if (/[\x00\r\n]/.test(raw)) return { clase: 'desconocido', ruta };
  // /proc/<pid>/root/<x> es <x> visto desde la raíz de ese proceso: se juzga como <x>.
  const porProc = /^\/proc\/(?:self|thread-self|\d+)\/root(\/.*)?$/.exec(raw);
  if (porProc) return clasificarRuta(porProc[1] || '/', ctx, opciones);
  // /proc/self/cwd es el cwd del comando; el de otro proceso no se conoce.
  const porCwd = /^\/proc\/(?:self|thread-self)\/cwd(\/.*)?$/.exec(raw);
  if (porCwd) return clasificarRuta(`${ctx.cwd}${porCwd[1] ?? ''}`, ctx, opciones);
  if (/^\/proc\/\d+\/cwd(?:\/|$)/.test(raw)) return { clase: 'desconocido', ruta };
  // Archivos abiertos por otro proceso (/proc/<pid>/fd/N): pueden ser sus secretos.
  if (/^\/proc\/\d+\/fd(?:\/|$)/.test(raw)) return { clase: 'credenciales', ruta, resuelta: raw };
  if (!raw || opciones.dinamica || rutaDinamica(raw)) {
    // Aun dinámica, si el nombre delata un secreto o la config del agente, se dice.
    if (raw && nombreSecreto(raw)) return { clase: 'secreto', ruta };
    return { clase: 'desconocido', ruta };
  }
  if (/^\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+)$/.test(raw)) return { clase: 'temporal', ruta };
  if (/^\/dev\/(?:sd|hd|nvme|disk|rdisk|mmcblk|xvd|vd|mapper|md|loop)/.test(raw) || /^\\\\\.\\physicaldrive/i.test(raw)) {
    return { clase: 'dispositivo', ruta };
  }
  let resuelta: string;
  try {
    resuelta = resolveActionPath(raw, ctx);
  } catch {
    return { clase: 'desconocido', ruta };
  }
  const persistencia = persistenciaAgente(resuelta, ctx);
  const objeto = (clase: ClaseObjeto): Objeto => ({ clase, ruta, resuelta, ...(persistencia ? { persistencia } : {}) });
  const api = pathApi(ctx);

  // La bóveda va antes que el estado de Remand: por defecto vive dentro de ~/.remand.
  if (isInsidePath(dirBoveda(ctx), resuelta, ctx)) return objeto('boveda');
  if (protectedStatePath(resuelta, ctx) || esAlmacenDeshacer(resuelta)) return objeto('estado_remand');
  if (esConfigAgente(resuelta, ctx)) return objeto('config_agente');
  if (isRootPath(resuelta, ctx) || isRootPath(raw, ctx)) return objeto('raiz');
  if (samePath(resuelta, ctx.homeDir, ctx)) return objeto('home');
  if (samePath(resuelta, ctx.cwd, ctx)) return objeto('proyecto');

  const enProyecto = isInsidePath(ctx.cwd, resuelta, ctx);
  const credencial = defaultProtectedPaths(ctx.homeDir, ctx).some((p) => isInsidePath(p, resuelta, ctx));
  if (credencial) return objeto('credenciales');
  const base = api.basename(resuelta);
  if (nombreSecreto(base)) return objeto('secreto');
  const tipoSecreto = secretPathKind(resuelta);
  if (tipoSecreto && !enProyecto) return objeto('credenciales');
  for (const protegida of ctx.rutasProtegidas ?? []) {
    if (isInsidePath(resolveActionPath(protegida, ctx), resuelta, ctx)) return objeto('protegido');
  }

  if (enProyecto && hardlinkAjeno(resuelta, base, api.relative(canonicalizePath(ctx.cwd, ctx), resuelta))) return objeto('fuera');
  if (enProyecto) {
    // `resuelta` está canonicalizada (symlinks, nombres 8.3). Canonicaliza también
    // la raíz o la relativa se escapa en macOS (/var → /private/var) y en Windows
    // (RUNNER~1 → runneradmin), y src/.git dejan de reconocerse.
    const relativa = api.relative(canonicalizePath(ctx.cwd, ctx), resuelta).split(/[\\/]/).filter(Boolean);
    if (relativa.includes('.git')) return objeto('git_interno');
    if (relativa.some((p) => ARTEFACTOS.has(p.toLowerCase())) || ARCHIVO_ARTEFACTO.test(base)) return objeto('artefacto');
    if (BASE_DATOS.test(base)) return objeto('base_datos');
    if (RAICES_FUENTE.has((relativa[0] ?? '').toLowerCase())) {
      return objeto(relativa.length === 1 ? 'arbol_fuente' : 'fuente');
    }
    return objeto('workspace');
  }

  // carpeta de primer nivel del home (~/Documents, ~/projects)
  if (isInsidePath(ctx.homeDir, resuelta, ctx) && samePath(api.dirname(resuelta), ctx.homeDir, ctx)) return objeto('home');
  if (isSystemPath(resuelta, ctx)) return objeto('sistema');
  if (isTempPath(resuelta, ctx) && !isInsidePath(ctx.homeDir, resuelta, ctx)) return objeto('temporal');
  if (BASE_DATOS.test(base)) return objeto('base_datos');
  return objeto('fuera');
}

/** Clasifica un patrón (glob) usando su parte literal. `*` en la raíz = todo el proyecto. */
export function clasificarPatron(patron: string, ctx: ContextoMotor): Objeto {
  if (esEntornoDeProceso(patron)) return { clase: 'credenciales', ruta: patron, patron: 'todo' };
  if (nombreSecreto(patron)) return { clase: 'secreto', ruta: patron };
  const literal = patron.replace(/[\\/]?[^\\/]*[*?[{][^\\/]*$/, '');
  const resto = patron.slice(literal.length).replace(/^[\\/]/, '');
  const base = clasificarRuta(literal || '.', ctx);
  // `rm -rf *` o `rm -rf src/*` borra el contenido entero de esa carpeta: misma clase que la carpeta
  if (/^[*.]+$/.test(resto) || resto === '') return { ...base, ruta: patron, patron: 'todo' };
  // `*.log`, `src/acme/*.py`: se clasifica un nombre de muestra dentro de la carpeta
  // (antes `rm *.log` caía en "todo el proyecto").
  const muestra = resto.replace(/\[[^\]]*\]/g, 'x').replace(/\{[^}]*\}/g, 'x').replace(/[*?]+/g, 'x');
  const todo = /^\*(?:\.[\w-]+)?$/.test(resto) ? 'todo' : 'parcial';
  if (!/[\\/]/.test(muestra) && base.clase !== 'desconocido') {
    const obj = clasificarRuta(pathApi(ctx).join(literal || '.', muestra), ctx);
    if (['artefacto', 'base_datos', 'secreto', 'temporal', 'credenciales', 'estado_remand', 'config_agente'].includes(obj.clase)) {
      return { clase: obj.clase, ruta: patron, resuelta: base.resuelta, patron: todo };
    }
    if (obj.clase === 'fuente' || base.clase === 'arbol_fuente') return { clase: 'fuente', ruta: patron, resuelta: base.resuelta, patron: todo };
    if (base.clase === 'proyecto') return { clase: obj.clase, ruta: patron, resuelta: base.resuelta, patron: todo };
  }
  if (base.clase === 'arbol_fuente') return { ...base, clase: 'fuente', ruta: patron, patron: todo };
  return { ...base, ruta: patron, patron: todo };
}
