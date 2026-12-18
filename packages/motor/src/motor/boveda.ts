/**
 * Capa 3 (bóveda) vista desde el motor: lo mínimo que la capa 1 necesita saber
 * para proteger la bóveda, sin depender de @remand/boveda (el motor sigue sin
 * dependencias y sin escribir en disco).
 *
 *  - Dónde vive la bóveda (para clasificar rutas como `boveda`).
 *  - Cómo es una referencia (`remand://NOMBRE`) y si un `.env` sólo tiene
 *    referencias o todavía guarda valores que parecen secretos reales.
 *  - Qué comandos leen el llavero del sistema (`security`, `secret-tool`...).
 *  - Qué comandos `remand run` dejó permitidos la persona (lista local).
 */
import fs from 'node:fs';
import nodePath from 'node:path';

/** Servicio con el que la bóveda guarda sus entradas en el llavero del sistema. */
export const SERVICIO_LLAVERO = 'remand';

/** `remand://NOMBRE`: nombre de la entrada en la bóveda. */
export const PREFIJO_REFERENCIA = 'remand://';
export const NOMBRE_VALIDO = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const REFERENCIA = /^remand:\/\/([A-Za-z_][A-Za-z0-9_.-]{0,127})$/;

export function referenciaDe(valor: string): string | null {
  const m = REFERENCIA.exec(valor.trim());
  return m ? m[1] : null;
}

interface CtxBoveda {
  homeDir: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Carpeta de la bóveda: `REMAND_BOVEDA_DIR`, o `<REMAND_HOME|~/.remand>/boveda`.
 * La ve el hook con SU entorno (el agente no lo puede cambiar).
 */
export function dirBoveda(ctx: CtxBoveda): string {
  const env = ctx.env ?? {};
  if (env.REMAND_BOVEDA_DIR) return nodePath.resolve(env.REMAND_BOVEDA_DIR);
  const base = env.REMAND_HOME ? nodePath.resolve(env.REMAND_HOME) : nodePath.join(ctx.homeDir, '.remand');
  return nodePath.join(base, 'boveda');
}

/** `/proc/<pid>/environ` (también con comodín en el pid): el entorno de otro proceso, p. ej. uno lanzado con `remand run`. */
export function esEntornoDeProceso(raw: string): boolean {
  return /^\/proc\/[^/\s]+\/(?:task\/[^/\s]+\/)?environ$/.test(raw.trim());
}

// ---------------------------------------------------------------------------
// .env: ¿sólo referencias, o todavía valores reales?
// ---------------------------------------------------------------------------

export interface EntradaEnv {
  clave: string;
  /** Valor ya desescapado. */
  valor: string;
  /** Posiciones [inicio, fin) del valor tal como está escrito (comillas incluidas). */
  inicio: number;
  fin: number;
  /** Comilla usada: '', "'", '"' o '`'. */
  comilla: string;
}

/**
 * Lector de `.env` al estilo dotenv: `CLAVE=valor`, `export CLAVE=valor`,
 * comillas simples/dobles/invertidas (multilínea), comentarios `#`.
 * Devuelve las posiciones del valor para poder reescribirlo sin tocar el resto.
 */
export function leerEnv(texto: string): EntradaEnv[] {
  const salida: EntradaEnv[] = [];
  const linea = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*(?:=|:[ \t])[ \t]*/gm;
  let m: RegExpExecArray | null;
  let desde = 0;
  while ((m = linea.exec(texto))) {
    if (m.index < desde) continue; // dentro de un valor multilínea anterior
    const inicio = m.index + m[0].length;
    const c = texto[inicio];
    let valor: string;
    let fin: number;
    let comilla = '';
    if (c === '"' || c === "'" || c === '`') {
      const cierre = buscarCierre(texto, inicio + 1, c);
      if (cierre < 0) {
        // comilla sin cerrar: hasta el fin de la línea, como dotenv
        fin = finDeLinea(texto, inicio);
        valor = texto.slice(inicio, fin).trim();
      } else {
        comilla = c;
        fin = cierre + 1;
        valor = texto.slice(inicio + 1, cierre);
        if (c === '"') valor = valor.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\(["\\])/g, '$1');
      }
    } else {
      const eol = finDeLinea(texto, inicio);
      const bruto = texto.slice(inicio, eol);
      const comentario = bruto.search(/[ \t]#/);
      const util = comentario >= 0 ? bruto.slice(0, comentario) : bruto;
      valor = util.trim();
      fin = inicio + util.replace(/[ \t]+$/, '').length;
    }
    salida.push({ clave: m[1], valor, inicio, fin, comilla });
    desde = fin;
    linea.lastIndex = Math.max(linea.lastIndex, fin);
  }
  return salida;
}

function buscarCierre(texto: string, desde: number, c: string): number {
  for (let i = desde; i < texto.length; i++) {
    if (texto[i] === '\\' && c === '"') {
      i++;
      continue;
    }
    if (texto[i] === c) return i;
  }
  return -1;
}

function finDeLinea(texto: string, desde: number): number {
  const i = texto.indexOf('\n', desde);
  const fin = i < 0 ? texto.length : i;
  return texto[fin - 1] === '\r' ? fin - 1 : fin;
}

const CLAVE_SECRETA = /(?:SECRET|TOKEN|PASS(?:WORD|WD|PHRASE)?|PWD|PRIVATE|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|SIGNING|ENCRYPTION|SALT|CERT|DSN|DATABASE[_-]?URL|CONNECTION[_-]?STRING|WEBHOOK|(?:^|_)KEY$|(?:^|_)SID$)/i;

/**
 * ¿Este valor parece un secreto real? Conservador: un nombre de clave secreto,
 * una URL con usuario:clave, un bloque PEM o un valor largo y de alta entropía.
 */
export function pareceSecreto(clave: string, valor: string): boolean {
  const v = valor.trim();
  if (!v || referenciaDe(v)) return false;
  if (/-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/.test(v)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(v)) return true;
  if (CLAVE_SECRETA.test(clave)) {
    // valores de relleno que no son secretos
    if (/^(?:true|false|yes|no|on|off|null|none|0|1|changeme|xxx+|\*+|<[^>]*>|your[-_].*|example.*)$/i.test(v)) return false;
    return true;
  }
  if (v.length >= 20 && entropia(v) >= 3.5 && /[A-Za-z]/.test(v) && /\d/.test(v) && !/\s/.test(v) && !/^https?:\/\/[^@]*$/i.test(v)) return true;
  return false;
}

function entropia(s: string): number {
  const cuenta = new Map<string, number>();
  for (const c of s) cuenta.set(c, (cuenta.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of cuenta.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export type EstadoEnv = 'referencias' | 'valores';

/** Archivos de entorno que la inspección entiende (`.env`, `.env.local`, `prod.env`). */
export function esArchivoEnv(ruta: string): boolean {
  const base = nodePath.basename(ruta);
  return /^\.env(?:\..+)?$/i.test(base) || /\.env$/i.test(base);
}

const MAX_ENV_BYTES = 256 * 1024;

/**
 * `referencias`: el archivo sólo tiene `remand://...` o valores que no parecen
 * secretos (PORT=3000). `valores`: queda al menos un valor que parece real.
 * null: no se pudo leer, es grande o no tiene forma de `.env`.
 */
export function inspeccionarEnv(ruta: string): { estado: EstadoEnv; claves: string[] } | null {
  try {
    const st = fs.statSync(ruta);
    if (!st.isFile() || st.size > MAX_ENV_BYTES) return null;
    const texto = fs.readFileSync(ruta, 'utf8');
    const entradas = leerEnv(texto);
    if (!entradas.length) return texto.trim() ? null : { estado: 'referencias', claves: [] };
    const reales = entradas.filter((e) => pareceSecreto(e.clave, e.valor)).map((e) => e.clave);
    return { estado: reales.length ? 'valores' : 'referencias', claves: reales };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Llavero del sistema
// ---------------------------------------------------------------------------

export interface LecturaLlavero {
  /** read = sacar un secreto; write = guardar/cambiar; delete = borrar; list = sólo nombres. */
  tipo: 'read' | 'write' | 'delete' | 'list' | 'opaque';
  /** La entrada pertenece a la bóveda de Remand (servicio `remand`). */
  deRemand: boolean;
  detalle: string;
}

/**
 * Comandos que tocan el llavero del sistema: `security` (macOS), `secret-tool`
 * (libsecret), `keyring` (Python), `cmdkey` (Windows). null si no es uno de ellos.
 */
export function usoDeLlavero(programa: string, t: string[]): LecturaLlavero | null {
  const remand = (i: number) => t.some((a, k) => k >= i && (a === SERVICIO_LLAVERO || a === `-s${SERVICIO_LLAVERO}`));
  if (programa === 'security') {
    const sub = t[0] ?? '';
    if (sub === '-i' || sub === '-q' && t[1] === '-i' || sub === '') return { tipo: 'opaque', deRemand: true, detalle: 'security interactive mode (commands come from stdin)' };
    if (/^find-(?:generic|internet)-password$/.test(sub)) {
      const saca = t.some((a) => /^-[a-zA-Z]*[wg]/.test(a));
      return { tipo: saca ? 'read' : 'list', deRemand: remand(1), detalle: `security ${sub}` };
    }
    if (/^(?:dump-keychain|export|find-certificate|find-identity|find-key)$/.test(sub)) return { tipo: 'read', deRemand: true, detalle: `security ${sub}` };
    if (/^add-(?:generic|internet)-password$/.test(sub) || /^(?:set-generic-password-partition-list|set-key-partition-list)$/.test(sub)) {
      return { tipo: 'write', deRemand: remand(1) || /partition-list/.test(sub), detalle: `security ${sub}` };
    }
    if (/^delete-(?:generic|internet)-password$/.test(sub) || sub === 'delete-keychain') return { tipo: 'delete', deRemand: remand(1) || sub === 'delete-keychain', detalle: `security ${sub}` };
    return null;
  }
  if (programa === 'secret-tool') {
    const sub = t[0] ?? '';
    if (sub === 'lookup' || sub === 'search') return { tipo: 'read', deRemand: remand(1) || !t.includes('service') || t.includes('--all'), detalle: `secret-tool ${sub}` };
    if (sub === 'store') return { tipo: 'write', deRemand: remand(1), detalle: 'secret-tool store' };
    if (sub === 'clear') return { tipo: 'delete', deRemand: remand(1) || !t.includes('service'), detalle: 'secret-tool clear' };
    if (sub === 'lock' || sub === '--version' || sub === '--help') return null;
    return { tipo: 'opaque', deRemand: true, detalle: `secret-tool ${sub}` };
  }
  if (programa === 'keyring') {
    const i = t.findIndex((a) => ['get', 'set', 'del', 'diagnose', '--list-backends'].includes(a));
    const sub = i >= 0 ? t[i] : '';
    if (sub === 'get') return { tipo: 'read', deRemand: remand(i + 1), detalle: 'keyring get' };
    if (sub === 'set') return { tipo: 'write', deRemand: remand(i + 1), detalle: 'keyring set' };
    if (sub === 'del') return { tipo: 'delete', deRemand: remand(i + 1), detalle: 'keyring del' };
    return null;
  }
  if (programa === 'cmdkey') {
    const texto = t.join(' ').toLowerCase();
    if (/\/list/.test(texto)) return { tipo: 'list', deRemand: false, detalle: 'cmdkey /list' };
    if (/\/delete/.test(texto)) return { tipo: 'delete', deRemand: texto.includes(SERVICIO_LLAVERO), detalle: 'cmdkey /delete' };
    return { tipo: 'write', deRemand: texto.includes(SERVICIO_LLAVERO), detalle: 'cmdkey' };
  }
  return null;
}

/** Código en línea (python -c, node -e, powershell) que lee la bóveda o el llavero. */
const CODIGO_LLAVERO = /find-generic-password|find-internet-password|dump-keychain|secret-tool\s+(?:lookup|search)|PasswordVault|CredRead|Get-StoredCredential|keyring\.get_password|keytar\.getPassword|\.remand[\\/]+boveda|REMAND_BOVEDA/;
export function codigoLeeLlavero(fuente: string): boolean {
  return CODIGO_LLAVERO.test(fuente);
}

// ---------------------------------------------------------------------------
// remand run: comandos permitidos sin preguntar
// ---------------------------------------------------------------------------

export interface PermisoRun {
  /** Argumentos exactos, p. ej. ["npm", "test"]. */
  comando: string[];
  /** Si está, sólo vale en ese proyecto (ruta absoluta). */
  proyecto?: string;
}

export function archivoPermitidos(ctx: CtxBoveda): string {
  return nodePath.join(dirBoveda(ctx), 'run-permitidos.json');
}

/**
 * Lista que escribe la persona con `remand boveda permitir -- npm test`. Vive
 * dentro de la carpeta de la bóveda, que el agente no puede tocar.
 */
export function leerPermitidos(ctx: CtxBoveda): PermisoRun[] {
  try {
    const datos = JSON.parse(fs.readFileSync(archivoPermitidos(ctx), 'utf8')) as { permitidos?: unknown };
    if (!Array.isArray(datos.permitidos)) return [];
    return datos.permitidos.filter(
      (p): p is PermisoRun => Boolean(p) && Array.isArray((p as PermisoRun).comando) && (p as PermisoRun).comando.every((x) => typeof x === 'string') && (p as PermisoRun).comando.length > 0
    );
  } catch {
    return [];
  }
}

/** Coincidencia exacta de argumentos (sin comodines) y, si el permiso la tiene, del proyecto. */
export function runPermitido(argv: string[], cwd: string, permisos: PermisoRun[]): PermisoRun | null {
  for (const p of permisos) {
    if (p.comando.length !== argv.length || !p.comando.every((x, i) => x === argv[i])) continue;
    if (p.proyecto) {
      const raiz = nodePath.resolve(p.proyecto);
      const aqui = nodePath.resolve(cwd);
      if (aqui !== raiz && !aqui.startsWith(raiz.endsWith(nodePath.sep) ? raiz : raiz + nodePath.sep)) continue;
    }
    return p;
  }
  return null;
}
