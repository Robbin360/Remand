// Helper de visibilidad de CI (auditoría de honestidad, docs/auditoria-honestidad.md).
//
// En CI, los skips causados por el entorno (falta de bwrap/socat/rg, userns restringido,
// llavero del sistema que no responde, binario de agente ausente) se imprimen en el
// resumen del step para que sean impossibles de ignorar: un job verde no debe poder
// ocultar una capa entera sin probar. Los skips por diseño (diferencias de plataforma
// de la matriz) no pasan por aquí: su cobertura vive en otra pierna de la matriz.
import fs from 'node:fs';

export function avisoSkipEnCI(motivo) {
  if (!motivo || !process.env.GITHUB_ACTIONS) return;
  const texto = `⚠️ TEST SKIPPED IN CI: ${String(motivo).replace(/\s+/g, ' ').trim()}`;
  process.stderr.write(`${texto}\n`);
  const resumen = process.env.GITHUB_STEP_SUMMARY;
  if (resumen) {
    try {
      fs.appendFileSync(resumen, `- ${texto}\n`);
    } catch {
      // Sin acceso al resumen (dev local con GITHUB_ACTIONS puesto a mano): el stderr basta.
    }
  }
}