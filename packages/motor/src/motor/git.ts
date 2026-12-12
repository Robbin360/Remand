/**
 * Efectos de `git`: distingue lo que pierde trabajo (commits locales,
 * cambios sin commitear, el remoto) de lo que sólo lee o suma.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Palabra } from '../lector/index.js';
import { clasificarPatron, clasificarRuta } from './objetos.js';
import type { ContextoMotor, Efecto } from './tipos.js';

export interface OpcionesGit {
  /** Un ref creado en HEAD justo antes (con &&) conserva los commits locales. */
  respaldo?: string;
}

const GLOBAL_CON_VALOR = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);
const SOLO_LECTURA = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe',
  'shortlog', 'reflog', 'cat-file', 'show-ref', 'for-each-ref', 'name-rev', 'merge-base', 'whatchanged', 'help',
  'version', 'count-objects', 'fsck', 'check-ignore', 'check-attr', 'var', 'bisect', 'range-diff', 'difftool',
]);
const SUMA = new Set(['add', 'commit', 'init', 'merge', 'rebase', 'cherry-pick', 'revert', 'apply', 'am', 'mv', 'tag', 'notes', 'format-patch', 'sparse-checkout', 'maintenance', 'lfs', 'submodule', 'archive', 'bundle', 'gc', 'prune', 'repack', 'mergetool', 'citool', 'gui', 'switch', 'checkout', 'restore', 'stash', 'worktree']);
const RED = new Set(['clone', 'fetch', 'pull', 'ls-remote', 'remote', 'request-pull', 'send-email', 'svn', 'p4']);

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
      const clave = posicionales[0] ?? '';
      const escribe = posicionales.length >= 2 || tiene('--unset', '--unset-all', '--add', '--replace-all', '--edit', '-e');
      if (tiene('--edit', '-e')) return [efecto('bypass_guard', 'git config --edit can change core.hooksPath')];
      if (escribe && /^core\.hookspath$/i.test(clave)) return [efecto('bypass_guard', `git config ${resto.join(' ')} changes where git looks for hooks`)];
      if (escribe && /^(?:core\.hookspath|core\.fsmonitor|core\.sshcommand|alias\.|include\.|includeif\.|credential\.)/i.test(clave)) {
        return [efecto('opaque', `git config ${clave} changes what git runs`)];
      }
      return [efecto('run', 'log:git config')];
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
