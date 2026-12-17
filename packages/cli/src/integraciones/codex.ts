import path from 'node:path';
import { citarParteCodex, desinstalarCodex, instalarCodex, rutaHooksCodex, type OpcionesInstalarCodex } from '@remand/hook-codex';
import type { Contexto, Integracion, ResultadoIntegracion } from '../registro.js';
import { registrarIntegracion } from '../registro.js';
import { legible } from '../util.js';
import { detectarPor, verificarHooksJson } from './agentes-hookjson.js';

/**
 * Codex CLI: los hooks viven en `$CODEX_HOME/hooks.json` (por defecto `~/.codex`), así
 * que `remand init` instala ahí (vale para todos los proyectos). Codex no corre un hook
 * nuevo hasta que la persona lo aprueba en /hooks.
 */
function codexHome(ctx: Contexto): string {
  const v = ctx.env.CODEX_HOME;
  return v && path.isAbsolute(v) ? v : path.join(ctx.home, '.codex');
}

function opciones(ctx: Contexto, alcance: 'usuario' | 'proyecto' = 'usuario'): OpcionesInstalarCodex {
  return { alcance, proyecto: ctx.proyecto, codexHome: codexHome(ctx), comando: `${citarParteCodex(ctx.node)} ${citarParteCodex(ctx.js)}` };
}

function detectar(ctx: Contexto) {
  return detectarPor(ctx, ['codex'], [codexHome(ctx), path.join(ctx.proyecto, '.codex')]);
}

function instalar(ctx: Contexto): ResultadoIntegracion {
  const r = instalarCodex(opciones(ctx));
  const notas = r.avisos.map((a) => `Codex: ${a}`);
  if (!r.escrito) return { cambios: [], notas: [`Codex: ya estaba instalado en ${legible(r.archivo, ctx)}`, ...notas] };
  return {
    cambios: [{ texto: `Codex: hook PreToolUse en ${legible(r.archivo, ctx)} (vale para todos tus proyectos)`, archivo: r.archivo, ...(r.respaldo ? { respaldo: r.respaldo } : {}) }],
    notas: [...notas, 'Codex: si el hook falla o tarda, Codex deja pasar la acción (no tiene "fallar cerrado")'],
  };
}

function desinstalar(ctx: Contexto, op: { global: boolean }): ResultadoIntegracion {
  const res: ResultadoIntegracion = { cambios: [], notas: [] };
  const r = desinstalarCodex(opciones(ctx, 'proyecto'));
  if (r.escrito) res.cambios.push({ texto: `Codex: quitado de ${legible(r.archivo, ctx)}`, archivo: r.archivo, ...(r.respaldo ? { respaldo: r.respaldo } : {}) });
  if (op.global) {
    const u = desinstalarCodex(opciones(ctx, 'usuario'));
    if (u.escrito) res.cambios.push({ texto: `Codex: quitado de ${legible(u.archivo, ctx)}`, archivo: u.archivo, ...(u.respaldo ? { respaldo: u.respaldo } : {}) });
  } else {
    res.notas.push(`Codex: el hook global sigue en ${legible(rutaHooksCodex(opciones(ctx)), ctx)} (quítalo con 'remand uninstall --todo')`);
  }
  return res;
}

function verificar(ctx: Contexto, op: { ejecutar: boolean }) {
  const archivos = [rutaHooksCodex(opciones(ctx, 'usuario')), rutaHooksCodex(opciones(ctx, 'proyecto'))];
  return verificarHooksJson(ctx, op, 'hook Codex', 'codex', archivos, detectar(ctx), [
    { capa: 'hook Codex', nombre: 'aprobado en Codex', estado: 'aviso', detalle: "Remand no puede ver si lo aprobaste en /hooks de Codex; hasta que lo apruebes NO protege, y si falla Codex deja pasar" },
  ]);
}

export const codex: Integracion = { id: 'codex', nombre: 'Codex', alias: ['codex-cli'], global: true, detectar, instalar, desinstalar, verificar };
registrarIntegracion(codex);
