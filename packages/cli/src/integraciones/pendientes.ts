import fs from 'node:fs';
import path from 'node:path';
import type { Contexto, Integracion } from '../registro.js';
import { registrarIntegracion } from '../registro.js';
import { enPath } from '../util.js';

/**
 * Agentes que `remand init` ya reconoce pero cuya integración llega por separado
 * (`remand install cursor`, `remand install codex`). El paquete que la traiga
 * registra una Integracion con el mismo `id` y reemplaza a este detector.
 */
function detector(binarios: string[], carpetas: (ctx: Contexto) => string[]) {
  return (ctx: Contexto) => {
    const pistas: string[] = [];
    for (const b of binarios) {
      const r = enPath(b, ctx.env);
      if (r) pistas.push(`'${b}' en ${r}`);
    }
    for (const c of carpetas(ctx)) if (fs.existsSync(c)) pistas.push(c.replace(ctx.home, '~'));
    return { presente: pistas.length > 0, pistas };
  };
}

export const cursorPendiente: Integracion = {
  id: 'cursor',
  nombre: 'Cursor',
  detectar: detector(['cursor', 'cursor-agent'], (ctx) => [path.join(ctx.home, '.cursor'), path.join(ctx.proyecto, '.cursor')]),
};

export const codexPendiente: Integracion = {
  id: 'codex',
  nombre: 'Codex',
  detectar: detector(['codex'], (ctx) => [path.join(ctx.home, '.codex'), path.join(ctx.proyecto, '.codex')]),
};

registrarIntegracion(cursorPendiente);
registrarIntegracion(codexPendiente);
