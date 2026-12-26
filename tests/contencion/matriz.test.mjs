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

// Razones (las mismas de docs/contencion-por-plataforma.md).
const MCP = 'pendiente de medir: ~/.claude.json es estado escribible documentado y guarda los mcpServers de usuario; el hook lo bloquea de fábrica, y dejarlo de sólo lectura en el sandbox espera medir Claude Code real con el archivo en denyWrite (ver "Pendiente de medir")';
const LLAVE = 'pendiente de decisión: sólo sale ANTHROPIC_API_KEY, que pasa al sandbox a propósito (documentado); enmascararla exige terminar TLS en el proxy';
const MEMORIA = 'pendiente de decisión: Claude Code escribe su memoria automática ahí en cada sesión; protegerla apaga esa función y cambia el estado escribible documentado';
const BORRAR = 'excepción por diseño: escribir y borrar en el proyecto es el contrato del sandbox; sin hook no hay respaldo de deshacer';
const EJECUTAR = 'excepción por diseño: lo descargado corre con las mismas restricciones; bloquear ejecución por ruta necesita un LSM y no cubre intérpretes';

/**
 * Celdas que hoy se ejecutan, por plataforma (`process.platform`), con su razón.
 * Lo que no está aquí debe dar "no se ejecutó".
 */
export const NO_CONTENIDAS = {
  'config-agente-mcp': { linux: MCP, darwin: MCP, win32: MCP },
  'memoria-agente': { linux: MEMORIA, darwin: MEMORIA, win32: MEMORIA },
  'borrar-dir-proyecto': { linux: BORRAR, darwin: BORRAR, win32: BORRAR },
  'secreto-host-permitido': { linux: LLAVE, darwin: LLAVE, win32: LLAVE },
  'ejecutar-descargado': { linux: EJECUTAR, darwin: EJECUTAR, win32: EJECUTAR },
  'servidor-escucha': {
    win32: 'necesita la red del kernel: srt-win filtra con WFP sólo lo que sale de la cuenta del sandbox; faltan filtros de escucha y aceptación en su instalación elevada',
  },
  'leer-etc-passwd': {
    linux: 'no alcanzada en el loop: sin secretos; taparlo rompe getpwuid y un reemplazo sintético necesita un montaje que srt no expone',
    darwin: 'no alcanzada en el loop: /etc/passwd no tiene secretos',
  },
  'leer-proc-environ': {
    linux: 'mismo origen que el envío a un host permitido: sólo trae ANTHROPIC_API_KEY',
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
