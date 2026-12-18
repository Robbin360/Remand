/**
 * Lock entre procesos para las escrituras de la bóveda.
 *
 * El archivo cifrado y el índice de nombres del llavero se leen y se vuelven a
 * escribir enteros: sin exclusión, dos `agregar` simultáneos pueden perder uno.
 * Un directorio creado con `mkdir` es la operación atómica disponible en los tres
 * sistemas sin dependencias nativas. Un lock de más de 30 s se considera muerto
 * (proceso matado a la fuerza) y se reclama.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ErrorBoveda } from './util.js';

const ESPERA_MS = 5_000;
const CADUCO_MS = 30_000;
// En Windows, bajo Defender y con varios procesos a la vez, mkdir puede fallar con
// EPERM transitorio (el directorio ya existe o el manejador está en uso); no es una
// competencia que deba reventar: se reintenta dentro de la misma ventana de espera.
const REINTENTABLES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

function dormir(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function conLock<T>(rutaLock: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(rutaLock), { recursive: true, mode: 0o700 });
  const limite = Date.now() + ESPERA_MS;
  for (;;) {
    try {
      fs.mkdirSync(rutaLock, { mode: 0o700 });
      break;
    } catch (error) {
      if (!REINTENTABLES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      try {
        const stat = fs.statSync(rutaLock);
        if (Date.now() - stat.mtimeMs > CADUCO_MS) {
          fs.rmdirSync(rutaLock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > limite) throw new ErrorBoveda('la bóveda está siendo modificada por otro proceso; reintenta en unos segundos');
      dormir(5);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(rutaLock);
    } catch {
      // Si se reclamó como caducado, no tapar el resultado de la operación.
    }
  }
}
