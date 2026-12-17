/** Utilidades compartidas de la bóveda (sin estado). */
import fs from 'node:fs';
import path from 'node:path';
import { boveda as reglas } from '@remand/motor';

export class ErrorBoveda extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorBoveda';
  }
}

export function validarNombre(nombre: string): void {
  if (!reglas.NOMBRE_VALIDO.test(nombre)) {
    throw new ErrorBoveda(`nombre inválido '${nombre}': usa letras, números, _ . - (empieza con letra o _ y hasta 128 caracteres)`);
  }
}

/** Crea la carpeta con permisos 0700 (sólo el usuario). */
export function asegurarCarpeta(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
}

/** Escritura atómica con permisos 0600: archivo temporal en la misma carpeta + rename. */
export function escribirPrivado(ruta: string, contenido: string | Buffer): void {
  asegurarCarpeta(path.dirname(ruta));
  const tmp = `${ruta}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, contenido);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renombrarPrivado(tmp, ruta);
}

/**
 * En Windows un `rename` sobre un archivo recién escrito puede recibir un EPERM
 * transitorio (lector/defender). Se reintenta poco y fail-closed si persiste.
 */
function renombrarPrivado(origen: string, destino: string): void {
  for (let intento = 0;; intento++) {
    try {
      fs.renameSync(origen, destino);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (intento >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (intento + 1));
    }
  }
}

