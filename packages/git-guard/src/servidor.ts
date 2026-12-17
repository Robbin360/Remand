/**
 * Capa 4 del lado del servidor: hook `pre-receive` para un repositorio bare.
 *
 * Un `pre-push` sólo protege el clon donde está instalado. Este hook corre en el
 * remoto y por lo tanto también ve un `git push --no-verify`, un clon sin Remand o
 * una persona que empuja desde otra máquina. No pide confirmación: en el servidor no
 * hay una terminal humana fiable; lo peligroso se rechaza.
 *
 * Reglas (con la misma lista de ramas protegidas de `.remand/git-guard.json`, que en
 * un repo bare vive en `<repo.git>/.remand/git-guard.json`):
 * - borrar cualquier rama o tag: rechazado;
 * - reescribir (no fast-forward) una rama protegida o un tag: rechazado;
 * - lo demás: permitido.
 */
import fs from 'node:fs';
import path from 'node:path';
import { coincide } from './config.js';
import { CERO, correrGit } from './git.js';

export interface RefRecibida {
  antes: string;
  despues: string;
  ref: string;
}

export interface ProblemaServidor {
  tipo: 'force-push' | 'borrar-ref' | 'force-tag';
  ref: string;
  motivo: string;
}

/** Líneas de stdin del pre-receive: `<sha anterior> <sha nuevo> <ref>`. */
export function leerRefsServidor(entrada: string): RefRecibida[] {
  const salida: RefRecibida[] = [];
  for (const linea of entrada.split(/\r?\n/)) {
    const partes = linea.trim().split(/\s+/);
    if (partes.length !== 3) continue;
    const [antes, despues, ref] = partes;
    if (!/^[0-9a-fA-F]{40,64}$/.test(antes!) || !/^[0-9a-fA-F]{40,64}$/.test(despues!) || !ref!.startsWith('refs/')) continue;
    salida.push({ antes: antes!, despues: despues!, ref: ref! });
  }
  return salida;
}

const ramaDe = (ref: string) => (ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null);
const esTag = (ref: string) => ref.startsWith('refs/tags/');

export function evaluarPreReceive(repo: string, refs: RefRecibida[], ramasProtegidas: string[]): ProblemaServidor[] {
  const problemas: ProblemaServidor[] = [];
  for (const r of refs) {
    const rama = ramaDe(r.ref);
    if (CERO.test(r.despues)) {
      if (!CERO.test(r.antes)) {
        problemas.push({ tipo: 'borrar-ref', ref: r.ref, motivo: `borra el ref '${r.ref}' del servidor` });
      }
      continue;
    }
    if (CERO.test(r.antes)) continue; // ref nuevo
    const ancestro = correrGit(repo, ['merge-base', '--is-ancestor', r.antes, r.despues]);
    if (ancestro.status === 0) continue; // fast-forward
    if (rama !== null && coincide(rama, ramasProtegidas)) {
      problemas.push({ tipo: 'force-push', ref: r.ref, motivo: `reescribe la rama protegida '${rama}' (no es fast-forward)` });
    } else if (esTag(r.ref)) {
      problemas.push({ tipo: 'force-tag', ref: r.ref, motivo: `mueve el tag '${r.ref.slice('refs/tags/'.length)}' a otro objeto` });
    }
  }
  return problemas;
}

export const MARCA_SERVIDOR = '# remand-git-guard: pre-receive (servidor)';
export const SUFIJO_PREVIO_SERVIDOR = '.remand-previo';

/** Script instalado en `<repo.git>/hooks/pre-receive`. Falla cerrado si Remand no está. */
export function scriptServidor(node: string, js: string): string {
  const comillas = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return [
    '#!/bin/sh',
    MARCA_SERVIDOR,
    '# Instalado con `remand git-guard servidor <repo.git>`; corre en el remoto, para TODOS los clones.',
    '# Si había un pre-receive antes, quedó en pre-receive.remand-previo y se llama al final.',
    `REMAND_NODE=${comillas(node)}`,
    `REMAND_JS=${comillas(js)}`,
    'if [ ! -x "$REMAND_NODE" ] || [ ! -f "$REMAND_JS" ]; then',
    '  echo "remand git-guard: no encuentro $REMAND_JS; pre-receive bloqueado por seguridad." >&2',
    '  exit 1',
    'fi',
    'remand_entrada="$(mktemp "${TMPDIR:-/tmp}/remand-pre-receive.XXXXXX")" || exit 1',
    "trap 'rm -f \"$remand_entrada\"' EXIT",
    'cat > "$remand_entrada"',
    '"$REMAND_NODE" "$REMAND_JS" git-guard pre-receive < "$remand_entrada" || exit 1',
    'remand_previo="$(dirname "$0")/pre-receive.remand-previo"',
    'if [ -x "$remand_previo" ]; then',
    '  "$remand_previo" "$@" < "$remand_entrada" || exit $?',
    'fi',
    'exit 0',
    '',
  ].join('\n');
}

export interface ResultadoServidor {
  repo: string;
  hook: string;
  accion: 'creado' | 'actualizado' | 'sin-cambios' | 'encadenado';
  previo?: string;
}

function escribirEjecutable(ruta: string, contenido: string): void {
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  const tmp = `${ruta}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contenido, { mode: 0o755 });
  fs.renameSync(tmp, ruta);
  try {
    fs.chmodSync(ruta, 0o755);
  } catch {
    /* Windows */
  }
}

/** Instala (idempotente) el pre-receive en un repo bare. Conserva el hook anterior. */
export function instalarServidor(op: { repo: string; node: string; js: string; simular?: boolean }): ResultadoServidor {
  const repo = path.resolve(op.repo);
  const bare = correrGit(repo, ['rev-parse', '--is-bare-repository']);
  if (!bare.ok || bare.stdout.trim() !== 'true') {
    throw new Error(`${repo} no es un repositorio bare (el pre-receive va en el remoto: ruta que termina en .git)`);
  }
  const rutaHooks = correrGit(repo, ['rev-parse', '--git-path', 'hooks']);
  const carpeta = path.resolve(repo, rutaHooks.ok ? rutaHooks.stdout.trim() : 'hooks');
  const hook = path.join(carpeta, 'pre-receive');
  const previo = path.join(carpeta, `pre-receive${SUFIJO_PREVIO_SERVIDOR}`);
  const contenido = scriptServidor(op.node, op.js);
  const actual = fs.existsSync(hook) ? fs.readFileSync(hook, 'utf8') : null;
  const base = { repo, hook };
  if (actual === contenido) return { ...base, accion: 'sin-cambios' };
  if (op.simular) return { ...base, accion: actual === null ? 'creado' : 'actualizado' };
  let accion: ResultadoServidor['accion'] = actual === null ? 'creado' : 'actualizado';
  if (actual !== null && !actual.includes(MARCA_SERVIDOR)) {
    // Había un hook de otro: se conserva y se encadena, como en el pre-push local.
    if (!fs.existsSync(previo)) {
      fs.renameSync(hook, previo);
      accion = 'encadenado';
    } else if (fs.readFileSync(previo, 'utf8') !== actual) {
      throw new Error(`ya existe ${previo} y no coincide con el pre-receive actual; revísalo antes de instalar`);
    }
  }
  escribirEjecutable(hook, contenido);
  return { ...base, accion, ...(accion === 'encadenado' ? { previo } : {}) };
}
