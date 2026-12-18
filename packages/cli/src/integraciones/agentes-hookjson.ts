import fs from 'node:fs';
import path from 'node:path';
import { citarParte, esObjeto, leerConfigJson } from '@remand/hook-claude/config-json';
import type { Chequeo, Contexto } from '../registro.js';
import { sondearHook } from '../sonda.js';
import { enPath, legible, partirComando } from '../util.js';

/** Comando base que escriben los instaladores de Cursor/Codex: `"<node>" "<remand.js>"`. */
export function comandoBase(ctx: Pick<Contexto, 'node' | 'js'>): string {
  return `${citarParte(ctx.node)} ${citarParte(ctx.js)}`;
}

/** Detector por binario en el PATH y carpetas de config. */
export function detectarPor(ctx: Contexto, binarios: string[], carpetas: string[]) {
  const pistas: string[] = [];
  for (const b of binarios) {
    const r = enPath(b, ctx.env);
    if (r) pistas.push(`'${b}' en ${r}`);
  }
  for (const c of carpetas) if (fs.existsSync(c)) pistas.push(legible(c, ctx));
  return { presente: pistas.length > 0, pistas };
}

/** Todos los `command` de un hooks.json (formato de Cursor o de Codex). */
export function comandosEnHooks(archivo: string): string[] {
  let config: Record<string, unknown>;
  try {
    config = leerConfigJson(archivo);
  } catch {
    return [];
  }
  const salida: string[] = [];
  const visitar = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(visitar);
    else if (esObjeto(v)) {
      if (typeof v.command === 'string') salida.push(v.command);
      for (const hijo of Object.values(v)) if (typeof hijo === 'object') visitar(hijo);
    }
  };
  visitar(esObjeto(config.hooks) ? config.hooks : {});
  return salida;
}

/**
 * Chequeo común: ¿hay una entrada de Remand en alguno de los hooks.json? ¿apunta a un
 * remand que existe? ¿responde y bloquea? (la sonda usa `remand pre`, el mismo motor
 * que llama el adaptador `remand hook <agente>`).
 */
export function verificarHooksJson(
  ctx: Contexto,
  opciones: { ejecutar: boolean },
  capa: string,
  agente: 'cursor' | 'codex',
  archivos: string[],
  presente: { presente: boolean; pistas: string[] },
  extra: Chequeo[] = [],
): Chequeo[] {
  const patron = new RegExp(`\\bhook ${agente}\\s*$`);
  for (const archivo of archivos) {
    const comando = comandosEnHooks(archivo).find((c) => patron.test(c) && /remand-hook|remand/i.test(c));
    if (!comando) continue;
    const partes = partirComando(comando);
    const js = partes.find((p) => /\.(m?js)$/.test(p) && fs.existsSync(p)) ?? partes.find((p) => /\.(m?js)$/.test(p));
    const node = partes[0] && js && partes[0] !== js ? partes[0] : 'node';
    if (js && !fs.existsSync(js)) {
      return [{ capa, nombre: 'hook instalado', estado: 'fallo', detalle: `${legible(archivo, ctx)} apunta a ${js}, que no existe. Corre 'remand init' de nuevo` }];
    }
    const chequeos: Chequeo[] = [{ capa, nombre: 'hook instalado', estado: 'ok', detalle: `${legible(archivo, ctx)} -> ${js ?? comando}` }, ...extra];
    if (opciones.ejecutar && js) chequeos.push(...sondearHook(capa, node, js, ctx.proyecto, 'generic', ctx.env));
    return chequeos;
  }
  return [
    presente.presente
      ? { capa, nombre: 'hook instalado', estado: 'fallo', detalle: `${capa.replace('hook ', '')} está (${presente.pistas.join(', ')}) pero sin el hook de Remand: corre 'remand init'` }
      : { capa, nombre: 'hook instalado', estado: 'no-instalado', detalle: `${capa.replace('hook ', '')} no detectado` },
  ];
}

export function dentroDeHome(ctx: Pick<Contexto, 'home'>, ...partes: string[]): string {
  return path.join(ctx.home, ...partes);
}
