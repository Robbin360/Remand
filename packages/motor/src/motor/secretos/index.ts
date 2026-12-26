/**
 * Detección de secretos en escrituras y argumentos de comandos, con las reglas de
 * gitleaks (copia textual en third_party/gitleaks/gitleaks.toml, MIT).
 */
export { detectarSecretos, entropiaShannon, taparSecreto, taparSecretosConEstado, taparSecretosEnTexto } from './detector.js';
export type { HallazgoSecreto, OpcionesDetector, ResultadoSecretos, TextoTapado } from './detector.js';
export { cargarReglas, reglasGitleaks } from './reglas.js';
export type { ReglaOmitida, ReglaSecreto, ReglasCargadas } from './reglas.js';
export { hallazgosDeSecretos, textosARevisar, REGLA_COMANDO, REGLA_ESCRITURA, REGLA_INCOMPLETA, REGLA_ARGUMENTOS } from './accion.js';
export { variantes, decodificarTramos, desescapar, desPercent, normalizarUnicode } from './variantes.js';
export { traducirRe2, compilarRe2, ErrorTraduccion } from './re2.js';
