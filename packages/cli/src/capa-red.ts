/**
 * `remand doctor` / `remand estado`: red fuera del sandbox. Cuántos hosts aprendidos
 * hay (`remand red aprobar`) y de qué proyecto, y el modo de `sandbox.red.fueraDelSandbox`.
 */
import { hookEnvironment } from '@remand/hook-claude/env';
import { loadHookPolicy } from '@remand/hook-claude/policy-store';
import { red } from '@remand/motor';
import type { Chequeo, Contexto } from './registro.js';
import { registrarCapa } from './registro.js';
import { resumenRed } from './red.js';

const capa = 'red fuera del sandbox';

export function verificarRed(ctx: Contexto): Chequeo[] {
  const env = { ...ctx.env, HOME: ctx.home, USERPROFILE: ctx.env.USERPROFILE ?? ctx.home };
  const entorno = hookEnvironment(env);
  const politica = loadHookPolicy(entorno);
  const seccion = politica.snapshot ? (politica.snapshot as unknown as Record<string, unknown>).sandbox : undefined;
  const modo = red.redDeConfig(seccion, ctx.proyecto).fuera;
  const aprendidos = resumenRed(env, entorno.homeDir, ctx.proyecto);
  return [
    { capa, nombre: 'modo', estado: 'ok', detalle: `fueraDelSandbox = ${modo}${modo === 'preguntar' ? ' (fábrica)' : ''}` },
    { capa, nombre: 'hosts aprendidos', estado: aprendidos.estado, detalle: aprendidos.detalle },
  ];
}

registrarCapa({ id: 'red', nombre: capa, verificar: verificarRed });
