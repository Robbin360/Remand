import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface ResultadoGit {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Corre git sin lanzar: el que llama decide qué hacer con un fallo. */
export function correrGit(cwd: string, args: string[], opciones: { binario?: boolean } = {}): ResultadoGit {
  const r = spawnSync('git', args, {
    cwd,
    encoding: opciones.binario ? 'buffer' : 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: typeof r.stdout === 'string' ? r.stdout : r.stdout ? r.stdout.toString('latin1') : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : r.stderr ? r.stderr.toString('utf8') : '',
  };
}

/** Raíz del árbol de trabajo, o null si no es un repo git (o no hay git). */
export function raizRepo(cwd: string): string | null {
  const r = correrGit(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok ? r.stdout.trim() || null : null;
}

/** Valor de core.hooksPath tal como está configurado (sin resolver), o null. */
export function hooksPathConfigurado(repo: string): string | null {
  const r = correrGit(repo, ['config', '--get', 'core.hooksPath']);
  return r.ok ? r.stdout.trim() || null : null;
}

/** Carpeta donde git busca los hooks de este repo (respeta core.hooksPath y worktrees). */
export function carpetaHooks(repo: string): string {
  const r = correrGit(repo, ['rev-parse', '--git-path', 'hooks']);
  const salida = r.ok ? r.stdout.trim() : '.git/hooks';
  return path.resolve(repo, salida);
}

/** Carpeta .git común (en un worktree, la del repo principal). */
export function gitComun(repo: string): string | null {
  const r = correrGit(repo, ['rev-parse', '--git-common-dir']);
  return r.ok ? path.resolve(repo, r.stdout.trim()) : null;
}

export const CERO = /^0+$/;
