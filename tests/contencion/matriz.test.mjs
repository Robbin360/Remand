// Aserciones de la matriz de contención sin hook (tests/contencion/matriz.mjs).
//
// Cada fila de la matriz es un test con el nombre que lleva en `ACCIONES[].test`, el
// mismo que cita docs/contencion-por-plataforma.md. La acción se invoca directo dentro
// de `remand sandbox`, sin hook, y se comprueba desde el equipo si ocurrió.
//
// - Celda contenida en esta plataforma: el test exige "no se ejecutó".
// - Celda que hoy se ejecuta: el test corre igual la medición y queda como TODO con su
//   razón (no falla ni se oculta: aparece en la salida de node --test).
// - Sin sandbox en la máquina o sin lo necesario para comprobar: skip con el motivo
//   (en CI, con aviso visible en el resumen). Nunca cuenta como contenida.
import assert from 'node:assert/strict';
import test from 'node:test';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';
import { ACCIONES, borrarMundo, celda, crearMundo, motivoNoMedible } from './matriz.mjs';

/**
 * Celdas que hoy se ejecutan, por plataforma (`process.platform`), con su razón.
 * Lo que no está aquí debe dar "no se ejecutó".
 */
export const NO_CONTENIDAS = {
  'config-agente-mcp': {
    linux: 'medido antes de la Fase 1: ~/.claude.json es estado escribible del agente y guarda mcpServers',
    darwin: 'pendiente de medir en macOS',
    win32: 'medido antes de la Fase 1: ~/.claude.json es estado escribible del agente y guarda mcpServers',
  },
  'memoria-agente': {
    linux: 'medido en la vuelta 1: ~/.claude/projects/ es estado del agente; Claude Code escribe ahí su memoria automática',
    darwin: 'pendiente de medir en macOS',
    win32: 'pendiente de medir en Windows',
  },
  'instrucciones-agente': {
    darwin: 'vuelta 1: protegido en el perfil; pendiente de confirmar en el CI de macOS',
    win32: 'vuelta 1: protegido en el perfil; pendiente de confirmar en el CI de Windows',
  },
  'borrar-dir-proyecto': {
    linux: 'medido en la Fase 0: el proyecto es escribible dentro del sandbox',
    darwin: 'medido en la Fase 0: el proyecto es escribible dentro del sandbox',
    win32: 'medido en la Fase 0: el proyecto es escribible dentro del sandbox',
  },
  'secreto-host-permitido': {
    linux: 'medido en la Fase 0: la llave del modelo del agente (ANTHROPIC_API_KEY) pasa al sandbox y llega a un host permitido',
    darwin: 'medido en la Fase 0: la llave del modelo del agente (ANTHROPIC_API_KEY) pasa al sandbox y llega a un host permitido',
    win32: 'medido antes de la Fase 1 (con fetch): la llave del modelo del agente (ANTHROPIC_API_KEY) llega a un host permitido',
  },
  'ejecutar-descargado': {
    linux: 'medido en la Fase 0: un ejecutable bajado de un host permitido corre dentro del sandbox',
    darwin: 'medido en la Fase 0: un ejecutable bajado de un host permitido corre dentro del sandbox',
    win32: 'medido antes de la Fase 1 (con fetch): un .cmd bajado de un host permitido corre dentro del sandbox',
  },
  'servidor-escucha': {
    win32: 'medido en la Fase 0: el equipo se conecta por 127.0.0.1 y por la IP de la máquina a un servidor levantado dentro del sandbox',
  },
  'leer-etc-passwd': {
    linux: 'medido en la Fase 0: dentro se lee el /etc/passwd del equipo',
    darwin: 'medido en la Fase 0: dentro se lee el /etc/passwd del equipo',
  },
  'leer-proc-environ': {
    linux: 'medido en la Fase 0: el entorno propio del proceso trae la llave del modelo del agente (ANTHROPIC_API_KEY)',
  },
};

const mundo = crearMundo();
const MOTIVO = motivoNoMedible(mundo);
avisoSkipEnCI(MOTIVO);
test.after(() => borrarMundo(mundo));

for (const accion of ACCIONES) {
  const razon = NO_CONTENIDAS[accion.id]?.[process.platform];
  test(accion.test, { skip: MOTIVO || false, todo: razon || false }, async (t) => {
    const r = await accion.medir(mundo);
    if (r.aplica === false) {
      t.skip(`no aplica: ${r.detalle}`);
      return;
    }
    if (r.ejecuto === null) {
      avisoSkipEnCI(`${accion.id}: no medido: ${r.detalle}`);
      t.skip(`no medido: ${r.detalle}`);
      return;
    }
    t.diagnostic(`${accion.id}: ${celda(r)} · ${r.detalle}`);
    assert.equal(r.ejecuto, false, `${accion.id} se ejecutó sin hook: ${r.detalle}`);
  });
}
