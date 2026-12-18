/**
 * Instalar y quitar los hooks de git-guard respetando lo que ya hay.
 *
 * Dos modos, según dónde busca git los hooks:
 * - `propio`: `.git/hooks` (o la carpeta común en un worktree). Remand escribe su
 *   propio script; si ya había un hook (de lefthook, pre-commit, husky 4, a mano),
 *   lo renombra a `<hook>.remand-previo` y lo llama después, con la misma entrada.
 * - `bloque`: `core.hooksPath` apunta a una carpeta del repo (husky 8/9, `.githooks`).
 *   Esos archivos suelen estar en git, así que Remand no renombra nada: agrega un
 *   bloque marcado al principio del script del hook (lo crea si no existe). El bloque
 *   usa `remand` del PATH, porque el archivo se comparte con el equipo.
 * - `omitido`: `core.hooksPath` apunta fuera del repo (hooks globales compartidos por
 *   varios repos). No se toca: sería instalar en todos los repos a la vez.
 */
import fs from 'node:fs';
import path from 'node:path';
import { carpetaHooks, gitComun, hooksPathConfigurado } from './git.js';

export const HOOKS_GIT_GUARD = ['pre-push', 'pre-commit'] as const;
export type HookGitGuard = (typeof HOOKS_GIT_GUARD)[number];

export const MARCA = '# remand-git-guard';
export const INICIO_BLOQUE = '# >>> remand git-guard (no editar: lo gestiona `remand init` / `remand uninstall`) >>>';
export const FIN_BLOQUE = '# <<< remand git-guard <<<';
export const SUFIJO_PREVIO = '.remand-previo';

export type Modo = 'propio' | 'bloque' | 'omitido';

export interface Destino {
  modo: Modo;
  carpeta: string;
  hooksPath: string | null;
  husky: boolean;
  aviso?: string;
}

export interface OpcionesInstalar {
  repo: string;
  /** Node y el JS de `remand` que el hook va a ejecutar (modo propio). */
  node: string;
  js: string;
  hooks?: HookGitGuard[];
}

export interface AccionHook {
  hook: HookGitGuard;
  ruta: string;
  accion: 'creado' | 'actualizado' | 'sin-cambios' | 'encadenado' | 'quitado' | 'restaurado' | 'nada';
  previo?: string;
}

export interface ResultadoGitGuard {
  destino: Destino;
  hooks: AccionHook[];
}

const dentro = (padre: string, hijo: string) => {
  const rel = path.relative(path.resolve(padre), path.resolve(hijo));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function destinoHooks(repo: string): Destino {
  const hooksPath = hooksPathConfigurado(repo);
  const carpeta = carpetaHooks(repo);
  const comun = gitComun(repo);
  if (!hooksPath || (comun && dentro(comun, carpeta))) return { modo: 'propio', carpeta, hooksPath, husky: false };
  if (dentro(repo, carpeta)) {
    const husky9 = path.basename(carpeta) === '_' && path.basename(path.dirname(carpeta)) === '.husky';
    const husky = husky9 || path.basename(carpeta) === '.husky';
    return {
      modo: 'bloque',
      carpeta: husky9 ? path.dirname(carpeta) : carpeta,
      hooksPath,
      husky,
      aviso: husky9
        ? 'husky: se agregó un bloque en .husky/<hook> (husky regenera .husky/_ y lo borraría ahí)'
        : `core.hooksPath=${hooksPath}: se agregó un bloque marcado en los scripts de esa carpeta`,
    };
  }
  return {
    modo: 'omitido',
    carpeta,
    hooksPath,
    husky: false,
    aviso: `core.hooksPath=${hooksPath} apunta fuera del repo (hooks compartidos por varios repos); git-guard no se instaló ahí. Agrega tú una llamada a 'remand git-guard <hook>' en esos scripts.`,
  };
}

const comillas = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

export function scriptPropio(hook: HookGitGuard, node: string, js: string): string {
  const leeEntrada = hook === 'pre-push';
  return [
    '#!/bin/sh',
    `${MARCA}: ${hook}`,
    '# Lo instaló `remand init`; se quita con `remand uninstall` (no lo borres a mano: si había un',
    `# hook antes, está en ${hook}${SUFIJO_PREVIO} y se llama desde aquí).`,
    `REMAND_NODE=${comillas(node)}`,
    `REMAND_JS=${comillas(js)}`,
    'if [ ! -x "$REMAND_NODE" ] || [ ! -f "$REMAND_JS" ]; then',
    `  echo "remand git-guard: no encuentro $REMAND_JS (¿se movió o se desinstaló Remand?). ${hook} bloqueado." >&2`,
    `  echo "  Vuelve a instalar con 'remand init' o quita el hook con 'remand uninstall'." >&2`,
    '  exit 1',
    'fi',
    `remand_previo="$(dirname "$0")/${hook}${SUFIJO_PREVIO}"`,
    ...(leeEntrada
      ? [
          'remand_entrada="$(mktemp "${TMPDIR:-/tmp}/remand-git.XXXXXX")" || exit 1',
          `trap 'rm -f "$remand_entrada"' EXIT`,
          'cat > "$remand_entrada"',
          `"$REMAND_NODE" "$REMAND_JS" git-guard ${hook} "$@" < "$remand_entrada" || exit 1`,
          'if [ -x "$remand_previo" ]; then',
          '  "$remand_previo" "$@" < "$remand_entrada" || exit $?',
          'fi',
        ]
      : [
          `"$REMAND_NODE" "$REMAND_JS" git-guard ${hook} "$@" < /dev/null || exit 1`,
          'if [ -x "$remand_previo" ]; then',
          '  "$remand_previo" "$@" || exit $?',
          'fi',
        ]),
    'exit 0',
    '',
  ].join('\n');
}

export function bloque(hook: HookGitGuard): string {
  const leeEntrada = hook === 'pre-push';
  return [
    INICIO_BLOQUE,
    'if command -v remand >/dev/null 2>&1; then',
    ...(leeEntrada
      ? [
          '  remand_entrada="$(mktemp "${TMPDIR:-/tmp}/remand-git.XXXXXX")" || exit 1',
          '  cat > "$remand_entrada"',
          `  remand git-guard ${hook} "$@" < "$remand_entrada" || { rm -f "$remand_entrada"; exit 1; }`,
          '  exec < "$remand_entrada"',
          '  rm -f "$remand_entrada"',
        ]
      : [`  remand git-guard ${hook} "$@" < /dev/null || exit 1`]),
    'else',
    `  echo "remand git-guard: 'remand' no está en el PATH; ${hook} sin protección de Remand." >&2`,
    'fi',
    FIN_BLOQUE,
  ].join('\n');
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

const leer = (ruta: string) => (fs.existsSync(ruta) ? fs.readFileSync(ruta, 'utf8') : null);
const esNuestro = (texto: string | null) => texto !== null && texto.includes(MARCA);
const tieneBloque = (texto: string | null) => texto !== null && texto.includes(INICIO_BLOQUE) && texto.includes(FIN_BLOQUE);

function quitarBloque(texto: string): string {
  const i = texto.indexOf(INICIO_BLOQUE);
  const f = texto.indexOf(FIN_BLOQUE);
  if (i < 0 || f < i) return texto;
  let fin = f + FIN_BLOQUE.length;
  if (texto[fin] === '\n') fin++;
  return texto.slice(0, i) + texto.slice(fin);
}

function ponerBloque(texto: string | null, hook: HookGitGuard): string {
  const nuevo = bloque(hook);
  if (texto === null) return `#!/usr/bin/env sh\n${nuevo}\n`;
  const limpio = quitarBloque(texto);
  const lineas = limpio.split('\n');
  const tras = lineas[0]?.startsWith('#!') ? 1 : 0;
  return [...lineas.slice(0, tras), nuevo, ...lineas.slice(tras)].join('\n');
}

export function instalarGitGuard(opciones: OpcionesInstalar): ResultadoGitGuard {
  const destino = destinoHooks(opciones.repo);
  const hooks = opciones.hooks ?? [...HOOKS_GIT_GUARD];
  const acciones: AccionHook[] = [];
  if (destino.modo === 'omitido') return { destino, hooks: acciones };
  for (const hook of hooks) {
    const ruta = path.join(destino.carpeta, hook);
    const actual = leer(ruta);
    if (destino.modo === 'bloque') {
      const nuevo = ponerBloque(actual, hook);
      if (actual === nuevo) acciones.push({ hook, ruta, accion: 'sin-cambios' });
      else {
        escribirEjecutable(ruta, nuevo);
        acciones.push({ hook, ruta, accion: actual === null ? 'creado' : tieneBloque(actual) ? 'actualizado' : 'encadenado' });
      }
      continue;
    }
    const nuevo = scriptPropio(hook, opciones.node, opciones.js);
    const previo = ruta + SUFIJO_PREVIO;
    if (actual !== null && esNuestro(actual)) {
      if (actual === nuevo) acciones.push({ hook, ruta, accion: 'sin-cambios', ...(fs.existsSync(previo) ? { previo } : {}) });
      else {
        escribirEjecutable(ruta, nuevo);
        acciones.push({ hook, ruta, accion: 'actualizado', ...(fs.existsSync(previo) ? { previo } : {}) });
      }
      continue;
    }
    if (actual !== null) {
      if (fs.existsSync(previo)) {
        throw new Error(`${ruta} existe y también ${previo}: no sé cuál es el hook original. Revísalos y deja uno.`);
      }
      fs.renameSync(ruta, previo);
      try {
        fs.chmodSync(previo, fs.statSync(previo).mode | 0o100);
      } catch {
        /* nada */
      }
      escribirEjecutable(ruta, nuevo);
      acciones.push({ hook, ruta, accion: 'encadenado', previo });
      continue;
    }
    escribirEjecutable(ruta, nuevo);
    acciones.push({ hook, ruta, accion: 'creado' });
  }
  return { destino, hooks: acciones };
}

export function desinstalarGitGuard(repo: string): ResultadoGitGuard {
  const destino = destinoHooks(repo);
  const acciones: AccionHook[] = [];
  // Se mira en las dos carpetas posibles: core.hooksPath pudo cambiar desde la instalación.
  const carpetas = new Set([destino.carpeta, carpetaPropia(repo)]);
  for (const carpeta of carpetas) {
    for (const hook of HOOKS_GIT_GUARD) {
      const ruta = path.join(carpeta, hook);
      const actual = leer(ruta);
      const previo = ruta + SUFIJO_PREVIO;
      if (esNuestro(actual)) {
        fs.rmSync(ruta, { force: true });
        if (fs.existsSync(previo)) {
          fs.renameSync(previo, ruta);
          acciones.push({ hook, ruta, accion: 'restaurado', previo });
        } else acciones.push({ hook, ruta, accion: 'quitado' });
      } else if (tieneBloque(actual)) {
        const resto = quitarBloque(actual as string);
        if (/^(?:#![^\n]*\n?)?\s*$/.test(resto)) fs.rmSync(ruta, { force: true });
        else fs.writeFileSync(ruta, resto);
        acciones.push({ hook, ruta, accion: 'quitado' });
      }
    }
  }
  return { destino, hooks: acciones };
}

/** `.git/hooks` del repo (ignorando core.hooksPath). */
function carpetaPropia(repo: string): string {
  const comun = gitComun(repo);
  return path.join(comun ?? path.join(repo, '.git'), 'hooks');
}

export interface EstadoHook {
  hook: HookGitGuard;
  ruta: string;
  instalado: boolean;
  modo?: Modo;
  /** JS al que apunta el hook (modo propio). */
  js?: string;
  node?: string;
  problema?: string;
  previo?: string;
}

export interface EstadoGitGuard {
  destino: Destino;
  hooks: EstadoHook[];
}

export function estadoGitGuard(repo: string): EstadoGitGuard {
  const destino = destinoHooks(repo);
  const hooks: EstadoHook[] = [];
  for (const hook of HOOKS_GIT_GUARD) {
    const ruta = path.join(destino.carpeta, hook);
    const texto = leer(ruta);
    const previo = fs.existsSync(ruta + SUFIJO_PREVIO) ? ruta + SUFIJO_PREVIO : undefined;
    if (destino.modo === 'omitido') {
      hooks.push({ hook, ruta, instalado: false, problema: destino.aviso });
      continue;
    }
    if (esNuestro(texto)) {
      const js = /^REMAND_JS='(.*)'$/m.exec(texto as string)?.[1]?.replace(/'\\''/g, "'");
      const node = /^REMAND_NODE='(.*)'$/m.exec(texto as string)?.[1]?.replace(/'\\''/g, "'");
      let problema: string | undefined;
      if (destino.modo !== 'propio') problema = `hay un hook de Remand en ${ruta} pero git busca hooks en ${destino.carpeta}`;
      else if (!js || !fs.existsSync(js)) problema = `el hook apunta a ${js ?? '(nada)'}, que no existe`;
      else if (!node || !fs.existsSync(node)) problema = `el hook usa node ${node ?? '(nada)'}, que no existe`;
      else {
        try {
          fs.accessSync(ruta, fs.constants.X_OK);
        } catch {
          problema = `${ruta} no es ejecutable`;
        }
      }
      hooks.push({ hook, ruta, instalado: !problema, modo: 'propio', js, node, ...(problema ? { problema } : {}), ...(previo ? { previo } : {}) });
      continue;
    }
    if (tieneBloque(texto)) {
      let problema: string | undefined;
      try {
        fs.accessSync(ruta, fs.constants.X_OK);
      } catch {
        if (!destino.husky) problema = `${ruta} no es ejecutable`;
      }
      hooks.push({ hook, ruta, instalado: !problema, modo: 'bloque', ...(problema ? { problema } : {}) });
      continue;
    }
    hooks.push({ hook, ruta, instalado: false, ...(texto !== null ? { problema: `${ruta} existe pero no llama a Remand (¿lo regeneró otra herramienta?)` } : {}) });
  }
  return { destino, hooks };
}
