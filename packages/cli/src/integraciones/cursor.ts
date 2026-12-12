import path from 'node:path';
import { desinstalarCursor, instalarCursor, rutaHooksCursor, type OpcionesInstalarCursor } from '@remand/hook-cursor';
import type { Contexto, Integracion, ResultadoIntegracion } from '../registro.js';
import { registrarIntegracion } from '../registro.js';
import { legible } from '../util.js';
import { comandoBase, detectarPor, verificarHooksJson } from './agentes-hookjson.js';

/**
 * Cursor: `remand init` escribe `.cursor/hooks.json` del proyecto (con `--usuario`,
 * `~/.cursor/hooks.json`). Eventos beforeShellExecution, beforeMCPExecution,
 * beforeReadFile y preToolUse, todos con `failClosed: true`.
 */
function opciones(ctx: Contexto, alcance = ctx.alcance): OpcionesInstalarCursor {
  return { alcance, proyecto: ctx.proyecto, home: ctx.home, comando: comandoBase(ctx) };
}

function detectar(ctx: Contexto) {
  return detectarPor(ctx, ['cursor', 'cursor-agent'], [path.join(ctx.home, '.cursor'), path.join(ctx.proyecto, '.cursor')]);
}

function instalar(ctx: Contexto): ResultadoIntegracion {
  const r = instalarCursor(opciones(ctx));
  if (!r.escrito) return { cambios: [], notas: [`Cursor: ya estaba instalado en ${legible(r.archivo, ctx)}`] };
  return {
    cambios: [{ texto: `Cursor: hooks ${r.eventos.join(', ')} (failClosed) en ${legible(r.archivo, ctx)}`, archivo: r.archivo, ...(r.respaldo ? { respaldo: r.respaldo } : {}) }],
    notas: ['Cursor: sólo pregunta en comandos de terminal y MCP; en lectura de archivos y otras herramientas, "preguntar" se bloquea. Si el hook no aparece en Customize → Hooks, reinicia Cursor'],
  };
}

function desinstalar(ctx: Contexto, op: { global: boolean }): ResultadoIntegracion {
  const res: ResultadoIntegracion = { cambios: [], notas: [] };
  for (const alcance of op.global ? (['proyecto', 'usuario'] as const) : (['proyecto'] as const)) {
    const r = desinstalarCursor(opciones(ctx, alcance));
    if (r.escrito) res.cambios.push({ texto: `Cursor: quitado de ${legible(r.archivo, ctx)} (${r.quitadas} entrada(s))`, archivo: r.archivo, ...(r.respaldo ? { respaldo: r.respaldo } : {}) });
  }
  if (!op.global) {
    const usuario = rutaHooksCursor(opciones(ctx, 'usuario'));
    res.notas.push(`Cursor: si lo instalaste con --usuario, sigue en ${legible(usuario, ctx)} (quítalo con 'remand uninstall --todo')`);
  }
  return res;
}

function verificar(ctx: Contexto, op: { ejecutar: boolean }) {
  const archivos = [rutaHooksCursor(opciones(ctx, 'proyecto')), rutaHooksCursor(opciones(ctx, 'usuario'))];
  return verificarHooksJson(ctx, op, 'hook Cursor', 'cursor', archivos, detectar(ctx), [
    { capa: 'hook Cursor', nombre: 'probado con Cursor real', estado: 'aviso', detalle: 'el adaptador se probó con los payloads de la documentación, no con el binario de Cursor' },
  ]);
}

export const cursor: Integracion = { id: 'cursor', nombre: 'Cursor', alias: ['cursor-agent'], detectar, instalar, desinstalar, verificar };
registrarIntegracion(cursor);
