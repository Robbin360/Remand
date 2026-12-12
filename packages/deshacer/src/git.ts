/**
 * Respaldo de git para deshacer: HEAD, cambios sin commitear (`git stash
 * create`, que no toca el árbol de trabajo), puntas de ramas y stashes, todo
 * guardado bajo `refs/remand/snapshots/<id>/` para que `git gc` no lo borre.
 */
import { execFileSync } from 'node:child_process';

export interface RespaldoGit {
  /** Raíz del repo (git rev-parse --show-toplevel). */
  repo: string;
  alcance: 'trabajo' | 'refs';
  head: string | null;
  /** Rama actual; null si HEAD está suelto. */
  rama: string | null;
  /** Commit de `git stash create` (null si no había cambios sin commitear). */
  wip: string | null;
  /** refs/heads/* -> sha */
  ramas: Record<string, string>;
  /** shas de la lista de stash, del más nuevo al más viejo. */
  stashes: string[];
  /** Archivos sin seguimiento copiados (rutas relativas al repo). */
  sinSeguimiento: string[];
}

const IDENTIDAD = {
  GIT_AUTHOR_NAME: 'Remand',
  GIT_AUTHOR_EMAIL: 'remand@localhost',
  GIT_COMMITTER_NAME: 'Remand',
  GIT_COMMITTER_EMAIL: 'remand@localhost',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
};

export function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...IDENTIDAD },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
  });
}

/** Raíz del repo o null si `cwd` no está en un repo git (o git no está instalado). */
export function raizRepo(cwd: string): string | null {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel']).trim() || null;
  } catch {
    return null;
  }
}

export function leerEstadoGit(repo: string, alcance: 'trabajo' | 'refs'): Omit<RespaldoGit, 'sinSeguimiento'> {
  let head: string | null = null;
  try {
    head = git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).trim() || null;
  } catch {
    head = null; // repo sin commits
  }
  let rama: string | null = null;
  try {
    rama = git(repo, ['symbolic-ref', '-q', '--short', 'HEAD']).trim() || null;
  } catch {
    rama = null;
  }
  const ramas: Record<string, string> = {};
  for (const linea of git(repo, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads']).split('\n')) {
    const [sha, ref] = linea.trim().split(' ');
    if (sha && ref) ramas[ref.replace(/^refs\/heads\//, '')] = sha;
  }
  let stashes: string[] = [];
  try {
    stashes = git(repo, ['log', '-g', '--format=%H', 'refs/stash', '--']).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    stashes = [];
  }
  let wip: string | null = null;
  if (alcance === 'trabajo' && head) {
    // Incluye índice y árbol de trabajo de los archivos con seguimiento; no toca nada.
    wip = git(repo, ['stash', 'create', 'remand: respaldo antes de una acción destructiva']).trim() || null;
  }
  return { repo, alcance, head, rama, wip, ramas, stashes };
}

/** Archivos sin seguimiento (no ignorados), relativos al repo. */
export function listarSinSeguimiento(repo: string): string[] {
  return git(repo, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .filter((r) => !/(?:^|\/)\.remand(?:\/|$)/.test(r));
}

export function prefijoRefs(id: string): string {
  return `refs/remand/snapshots/${id}`;
}

/** Fija los refs que mantienen vivos los objetos del respaldo. Una sola llamada a git. */
export function guardarRefs(repo: string, id: string, estado: Omit<RespaldoGit, 'sinSeguimiento'>): void {
  const base = prefijoRefs(id);
  const lineas: string[] = [];
  if (estado.head) lineas.push(`create ${base}/head ${estado.head}`);
  if (estado.wip) lineas.push(`create ${base}/wip ${estado.wip}`);
  for (const [nombre, sha] of Object.entries(estado.ramas)) lineas.push(`create ${base}/ramas/${nombre} ${sha}`);
  estado.stashes.forEach((sha, i) => lineas.push(`create ${base}/stash/${i} ${sha}`));
  if (!lineas.length) return;
  git(repo, ['update-ref', '--stdin'], `${lineas.join('\n')}\n`);
}

export function borrarRefs(repo: string, id: string): void {
  const refs = git(repo, ['for-each-ref', '--format=%(refname)', `${prefijoRefs(id)}/`]).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!refs.length) return;
  git(repo, ['update-ref', '--stdin'], `${refs.map((r) => `delete ${r}`).join('\n')}\n`);
}

/**
 * Vuelve el repo al estado respaldado. Devuelve notas legibles de lo que hizo.
 * Quien llama ya respaldó el estado actual.
 */
export function restaurarGit(r: RespaldoGit): string[] {
  const notas: string[] = [];
  const actual = leerEstadoGit(r.repo, 'refs');
  // 1) Ramas borradas o movidas (no la actual: esa se maneja abajo).
  for (const [nombre, sha] of Object.entries(r.ramas)) {
    if (nombre === actual.rama) continue;
    if (actual.ramas[nombre] !== sha) {
      git(r.repo, ['update-ref', `refs/heads/${nombre}`, sha]);
      notas.push(actual.ramas[nombre] ? `rama ${nombre} vuelta a ${sha.slice(0, 12)}` : `rama ${nombre} recreada en ${sha.slice(0, 12)}`);
    }
  }
  // 2) Stashes que ya no están en la lista.
  const presentes = new Set(actual.stashes);
  for (const sha of [...r.stashes].reverse()) {
    if (presentes.has(sha)) continue;
    git(r.repo, ['stash', 'store', '-m', `remand: stash recuperado ${sha.slice(0, 12)}`, sha]);
    notas.push(`stash ${sha.slice(0, 12)} recuperado`);
  }
  // 3) La rama actual y el árbol de trabajo.
  if (r.rama && actual.rama !== r.rama) {
    throw new Error(`el respaldo es de la rama '${r.rama}' y ahora estás en '${actual.rama ?? 'HEAD suelto'}'. Cambia con: git switch ${r.rama}`);
  }
  if (r.alcance === 'trabajo') {
    if (r.head) {
      git(r.repo, ['reset', '--hard', '-q', r.head]);
      notas.push(actual.head !== r.head ? `HEAD vuelto a ${r.head.slice(0, 12)} (antes ${actual.head?.slice(0, 12) ?? 'vacío'})` : `árbol de trabajo vuelto a HEAD ${r.head.slice(0, 12)}`);
    }
    if (r.wip) {
      try {
        git(r.repo, ['stash', 'apply', '--index', '-q', r.wip]);
      } catch {
        git(r.repo, ['stash', 'apply', '-q', r.wip]);
        notas.push('cambios en el índice (staged) restaurados como no staged');
      }
      notas.push('cambios sin commitear restaurados');
    }
  } else if (r.rama && r.head && actual.head !== r.head) {
    // Sólo se movió la rama actual (filter-branch, reset --keep...): conservar los cambios locales.
    git(r.repo, ['reset', '--keep', '-q', r.head]);
    notas.push(`rama ${r.rama} vuelta a ${r.head.slice(0, 12)} (cambios locales conservados)`);
  }
  return notas;
}
