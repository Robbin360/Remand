/**
 * Lector: de una línea de shell a la lista de invocaciones reales.
 *
 *   const lectura = leer('x=rm; $x -rf src');
 *   lectura.invocaciones[0].invocacion.programa  // 'rm'
 */
import { problemasDe, recorrer } from './envoltorios.js';
import { leerPrograma, type OpcionesLector } from './parser.js';
import type { NodoInvocacion, Programa } from './tipos.js';

export interface Lectura {
  programa: Programa;
  invocaciones: NodoInvocacion[];
  /** Problemas de parseo de la línea y de todo lo anidado. */
  problemas: string[];
}

export function leer(fuente: string, opciones: OpcionesLector = {}): Lectura {
  const programa = leerPrograma(fuente, opciones);
  const invocaciones = recorrer(programa, opciones);
  return { programa, invocaciones, problemas: problemasDe(programa, opciones) };
}

export { leerPrograma, type OpcionesLector } from './parser.js';
export { desenvolver, nombrePrograma, recorrer, SHELLS } from './envoltorios.js';
export { evaluarSustitucionLiteral } from './literal.js';
export * from './tipos.js';
