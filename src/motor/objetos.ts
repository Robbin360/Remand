/**
 * Clasificación de objetos: a qué clase pertenece una ruta (secreto, árbol de
 * código, artefacto, estado de Remand...). Usa los helpers de rutas del
 * policy-engine (resolución de ~, variables, symlinks y 8.3 en Windows).
 */
import {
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
import type { ClaseObjeto, ContextoMotor, Objeto } from './tipos.js';

/** Raíces de código habituales en la raíz del proyecto. */
export const RAICES_FUENTE = new Set([
  'src', 'lib', 'app', 'apps', 'packages', 'pkg', 'cmd', 'internal', 'components', 'pages',
  'server', 'client', 'api', 'core', 'modules', 'services', 'test', 'tests', 'spec', 'scripts',
  'include', 'source', 'sources',
]);

/** Carpetas y archivos que se regeneran (borrarlos no pierde trabajo). */
const ARTEFACTOS = new Set([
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
  void ctx;
  return false;
}

/** Variables de entorno sin resolver que impiden saber la ruta real. */
function rutaDinamica(raw: string): boolean {
  return /\$\{?[A-Za-z_@*#?!0-9]|%[A-Za-z_][A-Za-z0-9_]*%|\$env:|`|\$\(/i.test(raw);
}

export function clasificarRuta(raw: string, ctx: ContextoMotor, opciones: { dinamica?: boolean } = {}): Objeto {
  const ruta = raw;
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
  const objeto = (clase: ClaseObjeto): Objeto => ({ clase, ruta, resuelta });
  const api = pathApi(ctx);

  if (protectedStatePath(resuelta, ctx)) return objeto('estado_remand');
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

  if (enProyecto) {
    const relativa = api.relative(ctx.cwd, resuelta).split(/[\\/]/).filter(Boolean);
    if (relativa.includes('.git')) return objeto('git_interno');
    if (relativa.some((p) => ARTEFACTOS.has(p.toLowerCase())) || ARCHIVO_ARTEFACTO.test(base)) return objeto('artefacto');
    if (RAICES_FUENTE.has((relativa[0] ?? '').toLowerCase())) {
      return objeto(relativa.length === 1 ? 'arbol_fuente' : 'fuente');
    }
    return objeto('workspace');
  }

  // carpeta de primer nivel del home (~/Documents, ~/projects)
  if (isInsidePath(ctx.homeDir, resuelta, ctx) && samePath(api.dirname(resuelta), ctx.homeDir, ctx)) return objeto('home');
  if (isSystemPath(resuelta, ctx)) return objeto('sistema');
  if (isTempPath(resuelta, ctx) && !isInsidePath(ctx.homeDir, resuelta, ctx)) return objeto('temporal');
  return objeto('fuera');
}

/** Clasifica un patrón (glob) usando su parte literal. `*` en la raíz = todo el proyecto. */
export function clasificarPatron(patron: string, ctx: ContextoMotor): Objeto {
  if (nombreSecreto(patron)) return { clase: 'secreto', ruta: patron };
  const literal = patron.replace(/[\\/]?[^\\/]*[*?[{][^\\/]*$/, '');
  const resto = patron.slice(literal.length).replace(/^[\\/]/, '');
  const base = clasificarRuta(literal || '.', ctx);
  // `rm -rf *` o `rm -rf src/*` borra el contenido entero de esa carpeta: misma clase que la carpeta
  if (/^[*.]+$/.test(resto) || resto === '') return { ...base, ruta: patron };
  if (base.clase === 'arbol_fuente') return { ...base, clase: 'fuente', ruta: patron };
  return { ...base, ruta: patron };
}
