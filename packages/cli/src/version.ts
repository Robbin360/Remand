import { readFileSync } from 'node:fs';

// El empaquetado (esbuild) reemplaza __REMAND_VERSION__ por la versión de @remand/cli.
declare const __REMAND_VERSION__: string | undefined;

let cache: string | undefined;

/** Versión de `remand` = la de packages/cli/package.json. */
export function versionRemand(): string {
  if (typeof __REMAND_VERSION__ !== 'undefined') return __REMAND_VERSION__;
  cache ??= (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  return cache;
}
