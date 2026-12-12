/**
 * Puntos de extensión del CLI `remand`.
 *
 * - Comandos: `remand <nombre> ...`. Así entran `remand boveda`, `remand sandbox`.
 * - Integraciones: un agente (Claude Code, OpenCode, Cursor, Codex). `remand init`
 *   las detecta e instala; `remand install <id>` instala una; `doctor`, `estado` y
 *   `uninstall` las recorren. Registrar con el mismo `id` reemplaza a la anterior
 *   (por ejemplo, el paquete de Cursor reemplaza al detector "pendiente").
 * - Capas: chequeos extra para `remand doctor` / `remand estado` (sandbox, bóveda).
 *
 * Para enchufar algo nuevo: crear el módulo, llamar a `registrar*` y agregar su
 * import en `src/integraciones/index.ts` (o `src/comandos/index.ts`).
 */

export type EstadoChequeo = 'ok' | 'aviso' | 'fallo' | 'no-instalado';

export interface Chequeo {
  capa: string;
  nombre: string;
  estado: EstadoChequeo;
  detalle: string;
}

export interface Contexto {
  /** Raíz del proyecto (la del repo git si hay uno). */
  proyecto: string;
  /** Raíz del repo git, o null. */
  repo: string | null;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Cómo se ejecuta este mismo `remand`: lo que se escribe en los hooks. */
  node: string;
  js: string;
  /** Dónde instalar los hooks de agentes que lo permiten. */
  alcance: 'proyecto' | 'usuario';
}

export interface Deteccion {
  presente: boolean;
  /** Qué lo delató: binario en el PATH, carpeta de config... */
  pistas: string[];
}

export interface Cambio {
  /** Qué se hizo, en una línea y en castellano. */
  texto: string;
  archivo?: string;
  respaldo?: string;
}

export interface ResultadoIntegracion {
  cambios: Cambio[];
  notas: string[];
}

export interface Integracion {
  id: string;
  nombre: string;
  alias?: string[];
  /** true si lo que instala vale para todos los proyectos del usuario (p. ej. plugin global). */
  global?: boolean;
  detectar(ctx: Contexto): Deteccion;
  /** Sin `instalar`: el agente se detecta pero la integración todavía no existe. */
  instalar?(ctx: Contexto): ResultadoIntegracion;
  desinstalar?(ctx: Contexto, opciones: { global: boolean }): ResultadoIntegracion;
  /** Chequeos para doctor (`ejecutar=false` en `estado`: no corre el hook). */
  verificar?(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[];
}

export interface Capa {
  id: string;
  nombre: string;
  verificar(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[];
}

export interface Comando {
  nombre: string;
  alias?: string[];
  resumen: string;
  ejecutar(args: string[]): number | Promise<number>;
}

const integraciones = new Map<string, Integracion>();
const capas = new Map<string, Capa>();
const comandos = new Map<string, Comando>();

export function registrarIntegracion(i: Integracion): void {
  integraciones.set(i.id, i);
}
export function listarIntegraciones(): Integracion[] {
  return [...integraciones.values()];
}
export function buscarIntegracion(nombre: string): Integracion | undefined {
  const n = nombre.toLowerCase();
  return integraciones.get(n) ?? listarIntegraciones().find((i) => i.alias?.includes(n));
}

export function registrarCapa(c: Capa): void {
  capas.set(c.id, c);
}
export function listarCapas(): Capa[] {
  return [...capas.values()];
}

export function registrarComando(c: Comando): void {
  comandos.set(c.nombre, c);
}
export function buscarComando(nombre: string): Comando | undefined {
  return comandos.get(nombre) ?? [...comandos.values()].find((c) => c.alias?.includes(nombre));
}
export function listarComandos(): Comando[] {
  return [...comandos.values()];
}
