/**
 * @remand/boveda — capa 3: los secretos de producción viven fuera del proyecto
 * (llavero del sistema o archivo cifrado); el proyecto y el agente sólo ven
 * referencias `remand://NOMBRE`, y `remand run` las resuelve para un proceso.
 */
export * from './almacen.js';
export { AlmacenArchivo, rutaLlave, usaFrase, type OpcionesArchivo } from './archivo.js';
export { AlmacenLlavero, ejecutorPorDefecto, tieneComando, type Ejecutor, type ResultadoEjecutor, type SistemaLlavero } from './llavero.js';
export { importarEnv, planImportar, reescribir, referenciasEntorno, resolverEntorno, type Inyeccion, type Movida, type OpcionesImportar, type ResultadoImportar } from './env.js';
export { agujasDe, MIN_REDACTAR, nucleosBase64, Redactor, type SecretoRedactable } from './redaccion.js';
export { archivosPorDefecto, ejecutarConSecretos, type OpcionesRun, type ResultadoRun } from './run.js';
export { cliBoveda, cliRun, type IO, type Terminal } from './cli.js';
