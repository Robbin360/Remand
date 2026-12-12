import { coincide } from './config.js';
import { CERO, correrGit } from './git.js';

export interface RefEmpujada {
  localRef: string;
  localSha: string;
  remotoRef: string;
  remotoSha: string;
}

export interface Problema {
  tipo: 'force-push' | 'borrar-rama' | 'borrar-ref';
  ref: string;
  motivo: string;
}

/** Líneas de stdin del pre-push: `<ref local> <sha local> <ref remoto> <sha remoto>`. */
export function leerRefs(entrada: string): RefEmpujada[] {
  const refs: RefEmpujada[] = [];
  for (const linea of entrada.split(/\r?\n/)) {
    const partes = linea.trim().split(/\s+/);
    if (partes.length !== 4) continue;
    const [localRef, localSha, remotoRef, remotoSha] = partes;
    refs.push({ localRef, localSha, remotoRef, remotoSha });
  }
  return refs;
}

export function nombreRama(ref: string): string | null {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

/**
 * Qué del push necesita una persona:
 * - borrar cualquier rama (o tag) en el remoto;
 * - reescribir (no fast-forward) una rama protegida. Si el commit remoto no está
 *   en este clon no se puede comprobar: en una rama protegida se trata como forzado
 *   (es justo el caso en que se pisaría trabajo ajeno que no bajaste).
 */
export function evaluarPrePush(repo: string, refs: RefEmpujada[], ramasProtegidas: string[]): Problema[] {
  const problemas: Problema[] = [];
  for (const r of refs) {
    const rama = nombreRama(r.remotoRef);
    if (CERO.test(r.localSha)) {
      if (CERO.test(r.remotoSha)) continue; // nada que borrar
      problemas.push(
        rama !== null
          ? { tipo: 'borrar-rama', ref: r.remotoRef, motivo: `borra la rama remota '${rama}'` }
          : { tipo: 'borrar-ref', ref: r.remotoRef, motivo: `borra el ref remoto '${r.remotoRef}'` }
      );
      continue;
    }
    if (rama === null || CERO.test(r.remotoSha)) continue; // rama nueva o no es rama
    if (!coincide(rama, ramasProtegidas)) continue;
    const ancestro = correrGit(repo, ['merge-base', '--is-ancestor', r.remotoSha, r.localSha]);
    if (ancestro.status === 0) continue; // fast-forward
    const conocido = correrGit(repo, ['cat-file', '-e', `${r.remotoSha}^{commit}`]).ok;
    problemas.push({
      tipo: 'force-push',
      ref: r.remotoRef,
      motivo: conocido
        ? `reescribe la rama protegida '${rama}' (force-push: ${r.remotoSha.slice(0, 8)} no queda en la historia)`
        : `puede pisar la rama protegida '${rama}': el commit remoto ${r.remotoSha.slice(0, 8)} no está en este clon (haz git fetch)`,
    });
  }
  return problemas;
}
