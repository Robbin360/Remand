/*
 * PORTED CODE — flag tables adapted from kenryu42/cc-safety-net (MIT License),
 * src/gate/analyzer/interpreters.ts (CODE_FLAGS, CLUSTERED_CODE_FLAGS,
 * SHORT_VALUE_FLAGS, PROGRAM_FLAGS), commit deaf9af.
 * Copyright (c) 2026 J Liew. See NOTICE at the repo root.
 * Changes: reduced to the flags Remand needs to find inline code or the
 * script an interpreter runs; added php, deno, bun and powershell; Remand naming.
 */
import type { Lenguaje } from './tipos.js';

/** Familia de intérprete según el nombre del programa (python3.12 -> python). */
export function familiaInterprete(programa: string): Lenguaje | null {
  if (/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/.test(programa)) return 'python';
  if (programa === 'node' || programa === 'nodejs' || programa === 'bun') return 'node';
  if (programa === 'deno') return 'deno';
  if (/^ruby\d*(?:\.\d+)*$/.test(programa)) return 'ruby';
  if (/^perl\d*(?:\.\d+)*$/.test(programa)) return 'perl';
  if (/^php\d*(?:\.\d+)*$/.test(programa)) return 'php';
  if (programa === 'powershell' || programa === 'pwsh') return 'powershell';
  return null;
}

/** Flags que llevan el código en línea como siguiente argumento. */
export const FLAGS_CODIGO: Record<Lenguaje, ReadonlySet<string>> = {
  python: new Set(['-c']),
  node: new Set(['-e', '--eval', '-p', '--print']),
  deno: new Set([]),
  ruby: new Set(['-e']),
  perl: new Set(['-e', '-E']),
  php: new Set(['-r']),
  powershell: new Set(['-c', '-command', '-encodedcommand', '-enc', '-e', '-ec']),
};

/** Letras que, agrupadas (`-Bc`), indican código en línea. */
export const LETRAS_CODIGO: Partial<Record<Lenguaje, ReadonlySet<string>>> = {
  python: new Set(['c']),
  node: new Set(['e', 'p']),
  ruby: new Set(['e']),
  perl: new Set(['e', 'E']),
};

/** Flags cortas que consumen el argumento siguiente (no son el script). */
export const FLAGS_CON_VALOR: Record<Lenguaje, ReadonlySet<string>> = {
  python: new Set(['-W', '-X', '-Q']),
  node: new Set(['-C', '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--input-type', '--conditions', '--title']),
  deno: new Set(['--config', '-c', '--import-map']),
  ruby: new Set(['-C', '-E', '-F', '-I', '-r']),
  perl: new Set(['-F', '-I', '-M', '-m']),
  php: new Set(['-c', '-d', '-z']),
  powershell: new Set(['-executionpolicy', '-ep', '-file', '-f', '-workingdirectory', '-wd', '-configurationname', '-outputformat', '-inputformat', '-windowstyle']),
};

/** `python -m modulo`: corre un módulo, no un script. */
export const FLAGS_MODULO: Partial<Record<Lenguaje, ReadonlySet<string>>> = {
  python: new Set(['-m']),
};
