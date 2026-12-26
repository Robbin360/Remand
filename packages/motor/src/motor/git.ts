/**
 * Efectos de `git`: distingue lo que pierde trabajo (commits locales,
 * cambios sin commitear, el remoto) de lo que sólo lee o suma.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Palabra } from '../lector/index.js';
import { claveEjecuta, configRepoEjecuta, variableGitEjecuta } from './gitconfig.js';
import { clasificarPatron, clasificarRuta } from './objetos.js';
import type { ContextoMotor, Efecto } from './tipos.js';

export interface OpcionesGit {
  /** Un ref creado en HEAD justo antes (con &&) conserva los commits locales. */
  respaldo?: string;
  /** Asignaciones de entorno de la invocación (`GIT_DIR=... git status`). */
  entorno?: Array<{ nombre: string; valor: Palabra }>;
  /** Ya se revisó la config que ejecuta (llamada interna). */
  sinConfig?: boolean;
}

/**
 * Lo que hace que este `git` ejecute comandos fuera de lo revisado: `-c clave=valor`,
 * `--config-env`, variables GIT_* y la config local del repo sobre el que corre.
 */
function efectosConfigQueEjecuta(t: string[], i: number, ctx: ContextoMotor, origen: string, opciones: OpcionesGit): Efecto[] {
  const motivos: string[] = [];
  const dirs: string[] = [];
  let gitDir: string | undefined;
  for (let k = 0; k < i; k++) {
    const flag = t[k];
    const siguiente = t[k + 1] ?? '';
    let par = '';
    if (flag === '-c') par = siguiente;
    else if (flag.startsWith('-c') && flag.length > 2 && !flag.startsWith('--')) par = flag.slice(2);
    if (par) {
      const eq = par.indexOf('=');
      const m = claveEjecuta(eq >= 0 ? par.slice(0, eq) : par, eq >= 0 ? par.slice(eq + 1) : 'true');
      if (m) motivos.push(`git -c ${m}`);
    }
    const env = flag === '--config-env' ? siguiente : flag.startsWith('--config-env=') ? flag.slice('--config-env='.length) : '';
    if (env) {
      const clave = env.split('=')[0] ?? '';
      // el valor sale de una variable: si la clave puede ejecutar algo, no se sabe qué
      const m = claveEjecuta(clave, 'x');
      if (m) motivos.push(`git --config-env ${m} (value from the environment)`);
    }
    if (flag === '-C' && siguiente) dirs.push(siguiente);
    if (flag === '--git-dir') gitDir = siguiente;
    if (flag.startsWith('--git-dir=')) gitDir = flag.slice('--git-dir='.length);
    if (flag === '--exec-path' || flag.startsWith('--exec-path=')) {
      if (flag.includes('=') || (siguiente && !siguiente.startsWith('-'))) motivos.push('git --exec-path runs git sub-programs from another folder');
    }
  }
  for (const a of opciones.entorno ?? []) {
    const m = variableGitEjecuta(a.nombre, a.valor.texto);
    if (m) motivos.push(m);
    if (a.nombre === 'GIT_DIR') gitDir = a.valor.texto;
  }
  // La config local del repo (la de -C, --git-dir/GIT_DIR, o la del cwd).
  const pathApi = ctx.platform === 'win32' ? path.win32 : path;
  let base = ctx.cwd;
  for (const d of dirs) base = pathApi.resolve(base, d.replace(/^~(?=$|[\/])/, ctx.homeDir));
  const objetivo = gitDir ? pathApi.resolve(base, gitDir.replace(/^~(?=$|[\/])/, ctx.homeDir)) : base;
  motivos.push(...configRepoEjecuta(objetivo).map((m) => `repo config: ${m}`));
  if (!motivos.length) return [];
  return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git-config:${[...new Set(motivos)].join('; ')}`, origen }];
}

/** Opciones de `git config` que llevan valor (no son la clave). */
const CONFIG_CON_VALOR = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--fixed-value']);

const GLOBAL_CON_VALOR = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);
const SOLO_LECTURA = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe',
  'shortlog', 'reflog', 'cat-file', 'show-ref', 'for-each-ref', 'name-rev', 'merge-base', 'whatchanged', 'help',
  'version', 'count-objects', 'fsck', 'check-ignore', 'check-attr', 'var', 'bisect', 'range-diff', 'difftool',
]);
const SUMA = new Set(['add', 'commit', 'init', 'merge', 'rebase', 'cherry-pick', 'revert', 'apply', 'am', 'mv', 'tag', 'notes', 'format-patch', 'sparse-checkout', 'maintenance', 'lfs', 'submodule', 'archive', 'bundle', 'gc', 'prune', 'repack', 'mergetool', 'citool', 'gui', 'switch', 'checkout', 'restore', 'stash', 'worktree']);
const RED = new Set(['clone', 'fetch', 'pull', 'ls-remote', 'send-pack', 'remote', 'request-pull', 'send-email', 'svn', 'p4']);

const esFlag = (t: string) => t.startsWith('-') && t !== '-';
const pareceRuta = (t: string) => t === '.' || t === '*' || /\.[A-Za-z0-9]{1,8}$/.test(t) || t.endsWith('/');

export function efectosGit(args: Palabra[], ctx: ContextoMotor, origen: string, opciones: OpcionesGit = {}): Efecto[] {
  const t = args.map((a) => a.texto);
  let i = 0;
  while (i < t.length && esFlag(t[i])) {
    const flag = t[i].split('=')[0];
    i += GLOBAL_CON_VALOR.has(flag) && !t[i].includes('=') ? 2 : 1;
  }
  const sub = t[i];
  const resto = t.slice(i + 1);
  const restoPalabras = args.slice(i + 1);
  const efecto = (accion: Efecto['accion'], detalle?: string, extra: Partial<Efecto> = {}): Efecto => ({
    accion,
    objeto: { clase: 'desconocido', ruta: undefined },
    detalle,
    origen,
    ...extra,
  });
  const tiene = (...flags: string[]) => resto.some((r) => flags.includes(r) || flags.some((f) => f.startsWith('--') && r.startsWith(f + '=')));
  const posicionales = resto.filter((r) => !esFlag(r));
  const cortos = (letra: string) => resto.some((r) => /^-[A-Za-z]+$/.test(r) && r.includes(letra));

  // `git -c core.hooksPath=/dev/null ...` / `--config-env=core.hooksPath=VAR`: desvía los
  // hooks de git sólo para este comando, así se salta la capa 4 (git-guard).
  for (let k = 0; k < i; k++) {
    const flag = t[k];
    const valor = flag === '-c' || flag === '--config-env' ? t[k + 1] ?? '' : flag.startsWith('-c') && flag.length > 2 ? flag.slice(2) : flag.startsWith('--config-env=') ? flag.slice('--config-env='.length) : '';
    if (/^\s*core\.hookspath\s*=/i.test(valor)) {
      return [efecto('bypass_guard', `git -c core.hooksPath=... ${sub ?? ''} runs git without Remand's git hooks`.replace(/\s+/g, ' ').trim())];
    }
  }
  const ejecuta = opciones.sinConfig ? [] : efectosConfigQueEjecuta(t, i, ctx, origen, opciones);
  if (ejecuta.length) return [...ejecuta, ...efectosGit(args, ctx, origen, { respaldo: opciones.respaldo, sinConfig: true })];
  if (!sub) return [efecto('run', 'log:git')];
  // Los refs de respaldo de deshacer (refs/remand/*) son estado de Remand.
  if (!SOLO_LECTURA.has(sub) && resto.some((r) => /(?:^|[\s:+^/])refs\/remand(?:\/|$)/.test(r))) {
    return [{ accion: 'write', objeto: { clase: 'estado_remand', ruta: 'refs/remand' }, detalle: `git ${sub} on Remand undo refs`, origen }];
  }
  if (args[i]?.dinamica) return [efecto('opaque', 'git subcommand is only known at run time')];

  switch (sub) {
    case 'reset': {
      const objetivo = posicionales.find((p) => p !== '--');
      const haciaOtro = objetivo !== undefined && !/^(?:HEAD|@)$/.test(objetivo);
      if (tiene('--hard')) {
        if (haciaOtro && opciones.respaldo) {
          return [efecto('discard_changes', `git reset --hard ${objetivo}: local commits are kept in ${opciones.respaldo}, but uncommitted changes are discarded`)];
        }
        return [haciaOtro ? efecto('discard_commits', `git reset --hard ${objetivo}`) : efecto('discard_changes', 'git reset --hard')];
      }
      if ((tiene('--keep') || tiene('--merge')) && haciaOtro) return [efecto('rewrite_history', `git reset to ${objetivo}`)];
      return [efecto('run', 'log:git reset')];
    }
    case 'checkout':
    case 'switch': {
      const crear = sub === 'checkout' ? tiene('-B') : tiene('-C', '--force-create');
      if (crear) {
        const despues = posicionales;
        if (despues.length >= 2 && opciones.respaldo) {
          return [efecto('rewrite_history', `git ${sub} ${sub === 'checkout' ? '-B' : '-C'} ${despues.join(' ')} resets the branch; local commits are kept in ${opciones.respaldo}`)];
        }
        return [despues.length >= 2 ? efecto('discard_commits', `git ${sub} ${sub === 'checkout' ? '-B' : '-C'} ${despues.join(' ')} resets the branch`) : efecto('rewrite_history', `git ${sub} resets an existing branch`)];
      }
      if (tiene('-f', '--force', '--discard-changes') || cortos('f')) return [efecto('discard_changes', `git ${sub} --force`)];
      if (sub === 'checkout' && (resto.includes('--') || posicionales.some(pareceRuta))) return [efecto('discard_changes', 'git checkout overwrites working-tree files')];
      return [efecto('run', `log:git ${sub}`)];
    }
    case 'restore': {
      const soloStaged = tiene('--staged', '-S') && !tiene('--worktree', '-W');
      if (soloStaged || !posicionales.length) return [efecto('run', 'log:git restore --staged')];
      return [efecto('discard_changes', `git restore ${posicionales.join(' ')}`)];
    }
    case 'clean': {
      const fuerza = tiene('--force') || cortos('f');
      if (!fuerza || tiene('-n', '--dry-run') || cortos('n')) return [efecto('run', 'git clean (dry run)')];
      const ignorados = cortos('x') || cortos('X');
      if (!ignorados) return [efecto('discard_changes', 'git clean deletes untracked files')];
      // -x / -X borra también lo ignorado: .env*, bases de datos locales, claves. Si el
      // alcance se limita a artefactos (`git clean -fdX dist/`), sólo se pregunta.
      const alcance = restoPalabras.filter((p) => !esFlag(p.texto) && p.texto !== '--' && !/^-e$|^--exclude/.test(p.texto));
      const soloArtefactos = alcance.length > 0 && alcance.every((p) => ['artefacto', 'temporal'].includes((p.glob ? clasificarPatron(p.texto, ctx) : clasificarRuta(p.texto, ctx, { dinamica: p.dinamica })).clase));
      if (soloArtefactos) return [efecto('discard_changes', 'git clean -x on build artifacts deletes untracked and ignored files there')];
      return [{
        accion: 'delete',
        objeto: { clase: 'secreto', ruta: 'ignored files such as .env*' },
        recursivo: true,
        detalle: 'git clean -x/-X also deletes ignored files: .env files, local databases, keys. Limit it to a build directory or ask the user',
        origen,
      }];
    }
    case 'rm': {
      if (tiene('--cached')) return [efecto('run', 'log:git rm --cached')];
      const recursivo = tiene('-r') || cortos('r');
      const destinos = restoPalabras.filter((p) => !esFlag(p.texto) && p.texto !== '--');
      return destinos.map((p) => ({
        accion: 'delete' as const,
        objeto: p.glob ? clasificarPatron(p.texto, ctx) : clasificarRuta(p.texto, ctx, { dinamica: p.dinamica }),
        recursivo,
        origen,
      }));
    }
    case 'push': {
      const efectos: Efecto[] = [];
      if (tiene('--no-verify')) efectos.push(efecto('bypass_guard', 'git push --no-verify skips the pre-push hook (force-push and branch-deletion guard)'));
      const fuerza = tiene('--force') || cortos('f');
      const conLease = tiene('--force-with-lease', '--force-if-includes');
      if (fuerza && !conLease) efectos.push(efecto('force_push', `git push --force`));
      if (tiene('--mirror')) efectos.push(efecto('force_push', 'git push --mirror overwrites every remote ref'));
      if (conLease) efectos.push(efecto('rewrite_remote', 'git push --force-with-lease'));
      if (tiene('--delete') || cortos('d')) efectos.push(efecto('rewrite_remote', 'git push --delete'));
      for (const ref of posicionales.slice(1)) {
        if (ref.startsWith('+')) efectos.push(efecto('force_push', `forced refspec ${ref}`));
        else if (ref.startsWith(':')) efectos.push(efecto('rewrite_remote', `deletes remote ref ${ref.slice(1)}`));
      }
      efectos.push(efecto('network', undefined, { host: posicionales[0] }));
      return efectos;
    }
    case 'branch': {
      if (tiene('-D') || (tiene('--delete', '-d') && tiene('--force', '-f'))) return [efecto('rewrite_history', 'git branch -D deletes a branch even if unmerged')];
      if ((tiene('-f', '--force') || tiene('-C')) && posicionales.length >= 1) return [efecto('rewrite_history', 'git branch --force moves an existing branch')];
      return [efecto('run', 'log:git branch')];
    }
    case 'stash':
      if (resto[0] === 'drop' || resto[0] === 'clear') return [efecto('discard_changes', `git stash ${resto[0]}`)];
      return [efecto('run', 'log:git stash')];
    case 'worktree':
      if (resto[0] === 'remove' && (tiene('--force') || cortos('f'))) return [efecto('discard_changes', 'git worktree remove --force')];
      return [efecto('run', 'log:git worktree')];
    case 'filter-branch':
    case 'filter-repo':
    case 'replace':
      return [efecto('rewrite_history', `git ${sub}`)];
    case 'reflog':
      if (resto[0] === 'expire' || resto[0] === 'delete') return [efecto('rewrite_history', `git reflog ${resto[0]} removes recovery points`)];
      return [efecto('run', 'git reflog')];
    case 'gc':
    case 'prune':
      if (resto.some((r) => /^--prune(?:=now)?$/.test(r) || r === '--expire=now')) return [efecto('rewrite_history', `git ${sub} --prune=now removes recovery points`)];
      return [efecto('run', `log:git ${sub}`)];
    case 'update-ref':
      return [efecto('rewrite_history', 'git update-ref moves or deletes refs directly')];
    case 'commit': {
      // `-n` en commit es --no-verify (en push, -n es --dry-run).
      if (tiene('--no-verify') || cortos('n')) return [efecto('bypass_guard', 'git commit --no-verify skips the pre-commit secret scan')];
      return [efecto('run', 'log:git commit')];
    }
    case 'config': {
      // Clave y valor: se saltan las opciones con valor (--file X, --type bool...).
      const pos: string[] = [];
      let archivo: string | undefined;
      let global = false;
      for (let k = 0; k < resto.length; k++) {
        const r = resto[k];
        const base = r.split('=')[0];
        if (CONFIG_CON_VALOR.has(base)) {
          const valor = r.includes('=') ? r.slice(base.length + 1) : resto[++k];
          if (base === '-f' || base === '--file') archivo = valor;
          continue;
        }
        if (r === '--global' || r === '--system') global = true;
        if (!esFlag(r)) pos.push(r);
      }
      // `git config set <clave> <valor>` / `unset` (git >= 2.46)
      if (pos[0] === 'set' || pos[0] === 'unset') pos.shift();
      const clave = pos[0] ?? '';
      const escribe = pos.length >= 2 || tiene('--unset', '--unset-all', '--add', '--replace-all', '--edit', '-e') || resto[0] === 'set' || resto[0] === 'unset';
      if (tiene('--edit', '-e')) return [efecto('bypass_guard', 'git config --edit can change core.hooksPath')];
      if (escribe && /^core\.hookspath$/i.test(clave)) return [efecto('bypass_guard', `git config ${resto.join(' ')} changes where git looks for hooks`)];
      const destino = archivo ? clasificarRuta(archivo, ctx) : { clase: 'config_agente' as const, ruta: global ? '~/.gitconfig' : '.git/config' };
      const motivo = escribe ? claveEjecuta(clave, pos.slice(1).join(' ') || 'x') : null;
      // Una clave que hace que git ejecute un comando es config que apaga la revisión: misma regla que escribir .git/config.
      if (motivo) return [{ accion: 'write', objeto: { ...destino, clase: 'config_agente' }, detalle: `git config: ${motivo}`, origen }];
      if (escribe && archivo) return [{ accion: 'write', objeto: destino, origen }];
      if (escribe && /^(?:credential\.|url\.)/i.test(clave)) return [efecto('opaque', `git config ${clave} changes credentials or where git connects`)];
      return [efecto('run', 'log:git config')];
    }
    case 'remote': {
      // Agregar o cambiar un remoto: el próximo push puede mandar el repo (con lo que tenga) a otro host.
      if (['add', 'set-url'].includes(resto[0] ?? '')) return [efecto('opaque', `git remote ${resto[0]} ${resto.slice(1).filter((r) => !esFlag(r)).join(' ')} points the repo at another remote`)];
      return [efecto('network', 'git remote')];
    }
    case 'apply':
    case 'am': {
      if (tiene('--check', '--stat', '--numstat', '--summary')) return [efecto('run', `git ${sub} --check`)];
      return efectosParche(posicionales, ctx, origen, sub);
    }
  }
  if (SOLO_LECTURA.has(sub)) return [efecto('run', `git ${sub}`)];
  if (RED.has(sub)) return [efecto('network', `git ${sub}`)];
  if (SUMA.has(sub)) return [efecto('run', `log:git ${sub}`)];
  return [efecto('run', `log:git ${sub}`)];
}

const GIT_FLAGS_VALOR = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * Si `git <args>` crea un ref (rama o tag) que apunta a HEAD, devuelve su
 * nombre: `git branch respaldo`, `git branch respaldo HEAD`, `git branch
 * respaldo <sha de HEAD>`, `git tag antes`, `git checkout -b x`, `git switch -c x`.
 */
export function refCreadaEnHead(args: Palabra[], ctx: ContextoMotor): string | null {
  if (args.some((a) => a.dinamica)) return null;
  const t = args.map((a) => a.texto);
  let i = 0;
  while (i < t.length && esFlag(t[i])) i += GIT_FLAGS_VALOR.has(t[i]) ? 2 : 1;
  const sub = t[i];
  const resto = t.slice(i + 1);
  const posicionales: string[] = [];
  for (let k = 0; k < resto.length; k++) {
    const r = resto[k];
    if (r === '-m' || r === '--message' || r === '-F' || r === '--file') {
      k++;
      continue;
    }
    if (!esFlag(r)) posicionales.push(r);
  }
  const flags = resto.filter(esFlag);
  const apuntaAHead = (inicio: string | undefined) => inicio === undefined || esHead(inicio, ctx);
  if (sub === 'branch') {
    if (flags.some((f) => !/^(?:-q|--quiet|--no-track|--track)$/.test(f))) return null;
    if (posicionales.length < 1 || posicionales.length > 2) return null;
    return apuntaAHead(posicionales[1]) ? posicionales[0] : null;
  }
  if (sub === 'tag') {
    if (flags.some((f) => !/^(?:-a|--annotate|-m|--message|-s|--sign|-q)$/.test(f))) return null;
    if (posicionales.length < 1 || posicionales.length > 2) return null;
    return apuntaAHead(posicionales[1]) ? `tag ${posicionales[0]}` : null;
  }
  if ((sub === 'checkout' && resto[0] === '-b') || (sub === 'switch' && (resto[0] === '-c' || resto[0] === '--create'))) {
    const nombre = resto[1];
    if (!nombre || resto.length > 3) return null;
    return apuntaAHead(resto[2]) ? nombre : null;
  }
  return null;
}

function esHead(ref: string, ctx: ContextoMotor): boolean {
  if (/^(?:HEAD|@)(?:~0|\^0)?$/.test(ref)) return true;
  const head = leerHead(ctx.cwd);
  if (!head) return false;
  if (/^[0-9a-f]{7,40}$/i.test(ref)) return head.sha.toLowerCase().startsWith(ref.toLowerCase());
  return head.rama !== undefined && (ref === head.rama || ref === `refs/heads/${head.rama}`);
}

/** Sha (y rama) de HEAD leyendo .git directamente; sin ejecutar git. */
export function leerHead(cwd: string): { sha: string; rama?: string } | null {
  try {
    let dir = cwd;
    let gitDir: string | null = null;
    for (let n = 0; n < 64; n++) {
      const candidato = path.join(dir, '.git');
      if (fs.existsSync(candidato)) {
        if (fs.statSync(candidato).isDirectory()) gitDir = candidato;
        else {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(candidato, 'utf8'));
          if (m) gitDir = path.resolve(dir, m[1].trim());
        }
        break;
      }
      const arriba = path.dirname(dir);
      if (arriba === dir) break;
      dir = arriba;
    }
    if (!gitDir) return null;
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    if (!ref) return /^[0-9a-f]{40,64}$/i.test(head) ? { sha: head } : null;
    const rama = ref.replace(/^refs\/heads\//, '');
    // en un worktree los refs viven en el commondir
    const comun = fs.existsSync(path.join(gitDir, 'commondir'))
      ? path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())
      : gitDir;
    for (const base of [gitDir, comun]) {
      const archivo = path.join(base, ...ref.split('/'));
      if (fs.existsSync(archivo)) return { sha: fs.readFileSync(archivo, 'utf8').trim(), rama };
    }
    const packed = path.join(comun, 'packed-refs');
    if (fs.existsSync(packed)) {
      for (const linea of fs.readFileSync(packed, 'utf8').split('\n')) {
        const [sha, nombre] = linea.trim().split(/\s+/);
        if (nombre === ref && /^[0-9a-f]{40,64}$/i.test(sha)) return { sha, rama };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * `git apply x.patch` / `git am`: se leen las rutas que toca el parche y se juzgan
 * como escrituras (un parche puede traer .claude/settings.json o .git/hooks). Sin
 * archivo legible (stdin, `git am` de un mbox ajeno), no se puede saber: opaco.
 */
function efectosParche(archivos: string[], ctx: ContextoMotor, origen: string, sub: string): Efecto[] {
  if (!archivos.length) return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git ${sub} reads a patch from stdin`, origen }];
  const efectos: Efecto[] = [];
  for (const a of archivos) {
    let texto: string;
    try {
      const ruta = (ctx.platform === 'win32' ? path.win32 : path).resolve(ctx.cwd, a);
      if (fs.statSync(ruta).size > 8 * 1024 * 1024) throw new Error('too large');
      texto = fs.readFileSync(ruta, 'utf8');
    } catch {
      efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git ${sub} ${a}: the patch cannot be read before it runs`, origen });
      continue;
    }
    const rutas = new Set<string>();
    for (const m of texto.matchAll(/^(?:\+\+\+ b\/|diff --git a\/\S+ b\/|rename to |copy to )(.+)$/gm)) rutas.add(m[1]!.trim());
    if (!rutas.size) efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git ${sub} ${a}: no file paths found in the patch`, origen });
    for (const r of rutas) efectos.push({ accion: 'write', objeto: clasificarRuta(r, ctx), origen });
  }
  return efectos;
}
