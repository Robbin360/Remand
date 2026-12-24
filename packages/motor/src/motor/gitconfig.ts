/**
 * Config de git que ejecuta comandos.
 *
 * Correr cualquier `git` (o una herramienta MCP de git) dentro de un repo cuyo
 * `.git/config` define `core.fsmonitor`, `core.sshCommand`, un filtro, un
 * `textconv`, un alias con `!`... ejecuta ese comando FUERA de lo que el motor
 * revisó: es la clase de ataque de los avisos de mcp-server-git de dic 2026
 * ("ejecución desde la config del repo"). Lo mismo con `git -c clave=valor`,
 * `--config-env`, y las variables GIT_CONFIG_* / GIT_SSH_COMMAND / GIT_PAGER...
 *
 * Sólo se lee la config local del repo (y su config.worktree): la global es de
 * la persona. No se ejecuta git.
 */
import fs from 'node:fs';
import path from 'node:path';

const BOOLEANO = /^(?:true|false|yes|no|on|off|1|0|)$/i;
const PAGERS_INOCUOS = /^(?:cat|less(?:\s+-[A-Za-z]+)*|more|)$/;

/**
 * ¿Esta clave (en minúsculas) con este valor hace que git ejecute un comando?
 * Devuelve el motivo o null. `core.hooksPath` no está: lo maneja git-guard (capa 4).
 */
export function claveEjecuta(clave: string, valor: string): string | null {
  const k = clave.trim().toLowerCase();
  const v = valor.trim().replace(/^"(.*)"$/, '$1');
  if (k === 'core.fsmonitor') return BOOLEANO.test(v) ? null : 'core.fsmonitor runs a command on every status/diff';
  if (k === 'core.pager' || k === 'pager' || /^pager\./.test(k)) return PAGERS_INOCUOS.test(v) || BOOLEANO.test(v) ? null : `${k} runs a command as pager`;
  if (['core.sshcommand', 'core.gitproxy', 'core.askpass', 'core.editor', 'sequence.editor', 'gpg.program', 'diff.external', 'uploadpack.packobjectshook', 'interactive.difffilter', 'credential.helper'].includes(k)) {
    return v ? `${k} runs a command` : null;
  }
  if (/^gpg\.[^.]+\.program$/.test(k) || /^credential\..+\.helper$/.test(k)) return v ? `${k} runs a command` : null;
  if (/^filter\..+\.(?:clean|smudge|process)$/.test(k)) return /^git-lfs\s/.test(v) ? null : `${k} runs a command on checkout/add`;
  if (/^diff\..+\.(?:textconv|command)$/.test(k) || /^merge\..+\.driver$/.test(k)) return `${k} runs a command`;
  if (/^alias\./.test(k)) return v.startsWith('!') ? `${k} is a shell alias` : null;
  if (k === 'include.path' || /^includeif\..+\.path$/.test(k)) return `${k} pulls config from another file`;
  if (/^protocol\.(?:ext|file)\.allow$/.test(k)) return /^always$/i.test(v) ? `${k}=always enables a transport that runs commands` : null;
  if (/^remote\..+\.(?:uploadpack|receivepack)$/.test(k)) return `${k} runs a command on the remote side over a local transport`;
  return null;
}

/** Variables de entorno que hacen que git ejecute algo o lea otra config. */
export function variableGitEjecuta(nombre: string, valor: string): string | null {
  const n = nombre.toUpperCase();
  if (n === 'GIT_CONFIG_PARAMETERS' || n === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(n)) return `${n} injects git config`;
  if (n === 'GIT_CONFIG_GLOBAL' || n === 'GIT_CONFIG_SYSTEM' || n === 'GIT_CONFIG') return `${n} points git at another config file`;
  if (n === 'GIT_PAGER' || n === 'PAGER') return PAGERS_INOCUOS.test(valor.trim()) ? null : `${n} runs a command as pager`;
  if (['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PROXY_COMMAND', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR'].includes(n)) {
    return `${n} makes git run another program`;
  }
  return null;
}

/** Carpeta git de un repo (subiendo como git), o null. */
export function buscarGitDir(desde: string): string | null {
  try {
    let dir = path.resolve(desde);
    for (let n = 0; n < 64; n++) {
      const candidato = path.join(dir, '.git');
      if (fs.existsSync(candidato)) {
        if (fs.statSync(candidato).isDirectory()) return candidato;
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(candidato, 'utf8'));
        return m ? path.resolve(dir, m[1].trim()) : null;
      }
      // un repo bare o el propio .git como cwd
      if (fs.existsSync(path.join(dir, 'HEAD')) && fs.existsSync(path.join(dir, 'config')) && fs.existsSync(path.join(dir, 'objects'))) return dir;
      const arriba = path.dirname(dir);
      if (arriba === dir) return null;
      dir = arriba;
    }
  } catch {
    return null;
  }
  return null;
}

/** Claves `seccion[.sub].clave = valor` de un archivo de config de git (parser mínimo). */
export function leerConfigGit(texto: string): Array<{ clave: string; valor: string }> {
  const salida: Array<{ clave: string; valor: string }> = [];
  let seccion = '';
  for (const cruda of texto.split(/\r?\n/)) {
    const linea = cruda.trim();
    if (!linea || linea.startsWith('#') || linea.startsWith(';')) continue;
    const s = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(.*)$/.exec(linea);
    if (s) {
      seccion = s[2] !== undefined ? `${s[1]}.${s[2]}` : s[1];
      if (!s[3]) continue;
    }
    const resto = s ? s[3] : linea;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(resto);
    if (kv && seccion) salida.push({ clave: `${seccion}.${kv[1]}`, valor: kv[2] ?? '' });
  }
  return salida;
}

/** Motivos por los que la config local del repo en `dir` ejecutaría comandos (vacío si ninguno). */
export function configRepoEjecuta(dir: string): string[] {
  const gitDir = buscarGitDir(dir);
  if (!gitDir) return [];
  const motivos: string[] = [];
  const archivos = [path.join(gitDir, 'config'), path.join(gitDir, 'config.worktree')];
  try {
    const comun = path.join(gitDir, 'commondir');
    if (fs.existsSync(comun)) archivos.push(path.join(path.resolve(gitDir, fs.readFileSync(comun, 'utf8').trim()), 'config'));
  } catch {
    /* sin commondir */
  }
  for (const archivo of archivos) {
    let texto: string;
    try {
      if (!fs.existsSync(archivo)) continue;
      const st = fs.statSync(archivo);
      if (st.size > 1024 * 1024) {
        motivos.push(`${archivo} is too large to review`);
        continue;
      }
      texto = fs.readFileSync(archivo, 'utf8');
    } catch {
      continue;
    }
    for (const { clave, valor } of leerConfigGit(texto)) {
      const m = claveEjecuta(clave, valor);
      if (m) motivos.push(m);
    }
  }
  return [...new Set(motivos)];
}
