import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Dónde está el binario del hook (`remand-hook.js` en el repo, `remand` instalado), para escribirlo en
 * .claude/settings.json y para lanzar el flush en segundo plano.
 *
 * Orden: lo que registró el propio binario al arrancar, `REMAND_HOOK_JS`, y si
 * no, el paquete hermano `@remand/cli` (mismo layout en el monorepo y en
 * node_modules/@remand/).
 */
let registrado: string | undefined;

export function registrarBinHook(ruta: string): void {
  registrado = path.resolve(ruta);
}

export function rutaBinHook(): string {
  if (registrado) return registrado;
  const env = process.env.REMAND_HOOK_JS;
  if (env && fs.existsSync(env)) return path.resolve(env);
  const aqui = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(aqui, '..', '..', 'cli', 'build', 'bin', 'remand-hook.js');
}
