/**
 * Evalúa, sin ejecutar nada, sustituciones que sólo transforman un literal:
 *   $(echo cm0gLXJmIHNyYw== | base64 -d)  ->  "rm -rf src"
 * Así el motor ve el comando real en vez de un "opaco". Si algo no es
 * literal o no está en la lista corta de filtros conocidos, devuelve null
 * y la palabra queda dinámica (el motor la trata como opaca).
 */
import type { Programa } from './tipos.js';

const LIMITE = 16 * 1024;

export function evaluarSustitucionLiteral(programa: Programa): string | null {
  if (programa.problemas.length || programa.tuberias.length !== 1) return null;
  const etapas = programa.tuberias[0].etapas;
  if (!etapas.length) return null;
  let salida: string | null = null;
  for (const [i, etapa] of etapas.entries()) {
    if (etapa.tipo !== 'simple' || etapa.asignaciones.length || etapa.redirecciones.length) return null;
    if (etapa.palabras.some((p) => p.dinamica || p.glob)) return null;
    const [nombre, ...args] = etapa.palabras.map((p) => p.texto);
    if (i === 0) {
      salida = productor(nombre, args);
    } else {
      salida = salida === null ? null : filtro(nombre, args, salida);
    }
    if (salida === null || salida.length > LIMITE) return null;
  }
  return salida === null ? null : salida.replace(/\n+$/, '');
}

function productor(nombre: string, args: string[]): string | null {
  if (nombre === 'echo') {
    let nuevaLinea = true;
    let resto = args;
    while (resto[0] && /^-[neE]+$/.test(resto[0])) {
      if (resto[0].includes('n')) nuevaLinea = false;
      resto = resto.slice(1);
    }
    return resto.join(' ') + (nuevaLinea ? '\n' : '');
  }
  if (nombre === 'printf') {
    if (!args.length) return null;
    const [formato, ...valores] = args;
    if (formato === '%s' || formato === '%s\\n' || formato === '%s\n') return valores.join('');
    if (!formato.includes('%') && valores.length === 0) return formato.replace(/\\n/g, '\n');
    return null;
  }
  return null;
}

function filtro(nombre: string, args: string[], entrada: string): string | null {
  if (nombre === 'base64' && args.length === 1 && ['-d', '--decode', '-D'].includes(args[0])) {
    const limpio = entrada.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=_-]*$/.test(limpio)) return null;
    return Buffer.from(limpio, 'base64').toString('utf8');
  }
  if (nombre === 'rev' && args.length === 0) {
    return entrada
      .split('\n')
      .map((l) => [...l].reverse().join(''))
      .join('\n');
  }
  if (nombre === 'xxd' && args.join(' ') === '-r -p') {
    const hex = entrada.replace(/\s+/g, '');
    if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null;
    return Buffer.from(hex, 'hex').toString('utf8');
  }
  return null;
}
