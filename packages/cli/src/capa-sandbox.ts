/**
 * `remand doctor` / `remand estado` para la capa 2 (sandbox). Reemplaza el lugar
 * reservado de capas.ts (mismo id).
 *
 * - estado: chequeo rápido sin arrancar nada (plataforma, programas en el PATH,
 *   sección "sandbox" de la política).
 * - doctor: además arma el sandbox de verdad en un proceso aparte
 *   (`remand sandbox verificar`: arranca y apaga sandbox-runtime con sus proxies, no
 *   ejecuta ningún comando).
 */
import { spawnSync } from 'node:child_process';
import { hookEnvironment } from '@remand/hook-claude/env';
import { loadHookPolicy } from '@remand/hook-claude/policy-store';
import { CONFIG_POR_DEFECTO, describirModoRemand, leerConfigSandbox } from '@remand/sandbox/config';
import type { Chequeo, Contexto } from './registro.js';
import { registrarCapa } from './registro.js';
import { enPath } from './util.js';

const capa = 'sandbox';
const TIMEOUT_MS = 30_000;

function programasFaltantes(ctx: Contexto): string[] {
  if (process.platform === 'linux') return ['bwrap', 'socat', 'rg'].filter((p) => !enPath(p, ctx.env));
  if (process.platform === 'darwin') return ['sandbox-exec', 'rg'].filter((p) => !enPath(p, ctx.env) && !(p === 'sandbox-exec' && enPath(p, { PATH: '/usr/bin' })));
  return [];
}

function chequearConfig(ctx: Contexto): Chequeo {
  const env = hookEnvironment({ ...ctx.env, HOME: ctx.home, USERPROFILE: ctx.env.USERPROFILE ?? ctx.home });
  const cargada = loadHookPolicy(env);
  if (!cargada.snapshot) {
    return { capa, nombre: 'configuración', estado: 'ok', detalle: `valores de fábrica ($HOME oculto, red sólo al modelo y registros, .env/.git/hooks de sólo lectura; ${describirModoRemand(CONFIG_POR_DEFECTO.remand)})` };
  }
  const seccion = (cargada.snapshot as unknown as Record<string, unknown>).sandbox;
  const lectura = leerConfigSandbox(seccion);
  if (lectura.errores.length) return { capa, nombre: 'configuración', estado: 'fallo', detalle: `la sección "sandbox" de la política no es válida (el sandbox no arrancaría): ${lectura.errores.join('; ')}` };
  return { capa, nombre: 'configuración', estado: 'ok', detalle: seccion === undefined ? `valores de fábrica; ${describirModoRemand(lectura.config.remand)}` : `hogar ${lectura.config.hogar}, git ${lectura.config.git}, ${describirModoRemand(lectura.config.remand)}, ${lectura.config.red.permitir.length} host(s) extra` };
}

export function verificarSandbox(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[] {
  if (process.platform === 'win32') {
    return [{ capa, nombre: 'disponible', estado: 'no-instalado', detalle: 'Windows nativo no está soportado; usa WSL2' }];
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return [{ capa, nombre: 'disponible', estado: 'no-instalado', detalle: `plataforma ${process.platform} no soportada` }];
  }
  const chequeos: Chequeo[] = [chequearConfig(ctx)];
  const faltan = programasFaltantes(ctx);
  if (faltan.length) {
    chequeos.unshift({ capa, nombre: 'disponible', estado: 'aviso', detalle: `faltan ${faltan.join(', ')} en el PATH: 'remand sandbox' no puede arrancar (las demás capas siguen activas)` });
    return chequeos;
  }
  if (!opciones.ejecutar) {
    chequeos.unshift({ capa, nombre: 'disponible', estado: 'ok', detalle: `programas presentes (${process.platform}); úsalo con 'remand sandbox -- <agente>'` });
    return chequeos;
  }
  const r = spawnSync(ctx.node, [ctx.js, 'sandbox', 'verificar', '--proyecto', ctx.proyecto], {
    cwd: ctx.proyecto,
    env: ctx.env,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  });
  const salida = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().replace(/\s*\n\s*/g, ' ');
  if (r.error) {
    chequeos.unshift({ capa, nombre: 'disponible', estado: 'aviso', detalle: `no se pudo probar: ${r.error.message}` });
  } else if (r.status === 0) {
    chequeos.unshift({ capa, nombre: 'disponible', estado: 'ok', detalle: `se arma de verdad (${salida.replace(/^.*sandbox OK/, 'sandbox OK')}); úsalo con 'remand sandbox -- <agente>'` });
  } else {
    chequeos.unshift({ capa, nombre: 'disponible', estado: 'aviso', detalle: `no se puede armar en esta máquina: ${salida} (las demás capas siguen activas)` });
  }
  return chequeos;
}

registrarCapa({ id: 'sandbox', nombre: 'sandbox (capa 2)', verificar: verificarSandbox });
