/**
 * Efectos de `git`: distingue lo que pierde trabajo (commits locales,
 * cambios sin commitear, el remoto) de lo que sólo lee o suma.
 */
import type { Palabra } from '../lector/index.js';
import { clasificarPatron, clasificarRuta } from './objetos.js';
import type { ContextoMotor, Efecto } from './tipos.js';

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

export function efectosGit(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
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

  if (!sub) return [efecto('run', 'log:git')];
  if (args[i]?.dinamica) return [efecto('opaque', 'git subcommand is only known at run time')];

  switch (sub) {
    case 'reset': {
      const objetivo = posicionales.find((p) => p !== '--');
      const haciaOtro = objetivo !== undefined && !/^(?:HEAD|@)$/.test(objetivo);
      if (tiene('--hard')) {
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
      return [efecto('discard_changes', ignorados ? 'git clean -x deletes untracked AND ignored files (including .env files)' : 'git clean deletes untracked files')];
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
    case 'config': {
      const clave = posicionales[0] ?? '';
      const escribe = posicionales.length >= 2 || tiene('--unset', '--unset-all', '--add', '--replace-all');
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
