import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Chequeo, Contexto, Integracion, ResultadoIntegracion } from '../registro.js';
import { registrarIntegracion } from '../registro.js';
import { sondearHook } from '../sonda.js';
import { enPath, legible, respaldarArchivo } from '../util.js';

/**
 * OpenCode carga plugins de `~/.config/opencode/plugins/` (global: vale para todos
 * los proyectos). Remand escribe ahí `remand.js` con rutas absolutas a node y al hook.
 */
const MARCA = 'remand-opencode';

export function carpetaConfig(ctx: Pick<Contexto, 'home' | 'env'>): string {
  const xdg = ctx.env.XDG_CONFIG_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(ctx.home, '.config'), 'opencode');
}

export function rutaPlugin(ctx: Pick<Contexto, 'home' | 'env'>): string {
  return path.join(carpetaConfig(ctx), 'plugins', 'remand.js');
}

/** Fuente del plugin: junto al binario empaquetado o en el paquete @remand/opencode. */
export function fuentePlugin(js: string): string {
  const candidatos = [path.join(path.dirname(js), 'remand-opencode.js')];
  try {
    candidatos.push(createRequire(import.meta.url).resolve('@remand/opencode/remand-opencode.js'));
  } catch {
    /* no está como dependencia */
  }
  candidatos.push(path.resolve(path.dirname(js), '..', '..', '..', 'opencode', 'remand-opencode.js'));
  for (const c of candidatos) if (fs.existsSync(c)) return fs.readFileSync(c, 'utf8');
  throw new Error(`no encuentro remand-opencode.js (busqué en: ${candidatos.join(', ')})`);
}

export function generarPlugin(ctx: Pick<Contexto, 'node' | 'js'>): string {
  return fuentePlugin(ctx.js)
    .replace('"__REMAND_HOOK_JS__"', JSON.stringify(ctx.js))
    .replace('"__REMAND_NODE_BIN__"', JSON.stringify(ctx.node));
}

function instalar(ctx: Contexto): ResultadoIntegracion {
  const destino = rutaPlugin(ctx);
  const nuevo = generarPlugin(ctx);
  const actual = fs.existsSync(destino) ? fs.readFileSync(destino, 'utf8') : null;
  if (actual === nuevo) return { cambios: [], notas: [`OpenCode: ya estaba instalado en ${legible(destino, ctx)}`] };
  const respaldo = actual !== null ? respaldarArchivo(destino, actual) : undefined;
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  const tmp = `${destino}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, nuevo);
  fs.renameSync(tmp, destino);
  return {
    cambios: [{ texto: `OpenCode: plugin global en ${legible(destino, ctx)} (vale para todos tus proyectos)`, archivo: destino, ...(respaldo ? { respaldo } : {}) }],
    notas: ['OpenCode no tiene "preguntar": lo que Remand preguntaría, en OpenCode se bloquea'],
  };
}

function desinstalar(ctx: Contexto, opciones: { global: boolean }): ResultadoIntegracion {
  const destino = rutaPlugin(ctx);
  if (!fs.existsSync(destino)) return { cambios: [], notas: [] };
  const actual = fs.readFileSync(destino, 'utf8');
  if (!actual.includes(MARCA)) return { cambios: [], notas: [`OpenCode: ${legible(destino, ctx)} no es de Remand; no lo toco`] };
  if (!opciones.global) return { cambios: [], notas: [`OpenCode: el plugin global sigue en ${legible(destino, ctx)} (quítalo con 'remand uninstall --todo')`] };
  const respaldo = respaldarArchivo(destino, actual);
  fs.rmSync(destino, { force: true });
  return { cambios: [{ texto: `OpenCode: plugin quitado de ${legible(destino, ctx)}`, archivo: destino, respaldo }], notas: [] };
}

function rutasDelPlugin(texto: string): { js?: string; node?: string } {
  const lit = (nombre: string) => {
    const m = new RegExp(`const ${nombre} = ("(?:[^"\\\\]|\\\\.)*");`).exec(texto);
    if (!m) return undefined;
    try {
      const v = JSON.parse(m[1]) as string;
      return v.startsWith('__') ? undefined : v;
    } catch {
      return undefined;
    }
  };
  return { js: lit('HOOK_JS'), node: lit('NODE_BIN') };
}

function verificar(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[] {
  const capa = 'hook OpenCode';
  const destino = rutaPlugin(ctx);
  if (!fs.existsSync(destino)) {
    const det = detectar(ctx);
    return [det.presente
      ? { capa, nombre: 'plugin instalado', estado: 'fallo', detalle: `OpenCode está (${det.pistas.join(', ')}) pero sin el plugin de Remand: corre 'remand init'` }
      : { capa, nombre: 'plugin instalado', estado: 'no-instalado', detalle: 'OpenCode no detectado' }];
  }
  const { js, node } = rutasDelPlugin(fs.readFileSync(destino, 'utf8'));
  if (!js || !fs.existsSync(js)) return [{ capa, nombre: 'plugin instalado', estado: 'fallo', detalle: `${legible(destino, ctx)} apunta a ${js ?? '(nada)'}, que no existe. Corre 'remand init' de nuevo` }];
  if (node && path.isAbsolute(node) && !fs.existsSync(node)) return [{ capa, nombre: 'plugin instalado', estado: 'fallo', detalle: `el plugin usa node ${node}, que no existe` }];
  const chequeos: Chequeo[] = [{ capa, nombre: 'plugin instalado', estado: 'ok', detalle: `${legible(destino, ctx)} -> ${js}` }];
  if (opciones.ejecutar) chequeos.push(...sondearHook(capa, node ?? 'node', js, ctx.proyecto, 'opencode', ctx.env));
  return chequeos;
}

function detectar(ctx: Contexto) {
  const pistas: string[] = [];
  const bin = enPath('opencode', ctx.env);
  if (bin) pistas.push(`'opencode' en ${bin}`);
  if (fs.existsSync(carpetaConfig(ctx))) pistas.push(legible(carpetaConfig(ctx), ctx));
  if (fs.existsSync(path.join(ctx.proyecto, '.opencode')) || fs.existsSync(path.join(ctx.proyecto, 'opencode.json'))) pistas.push('config de OpenCode en el proyecto');
  return { presente: pistas.length > 0, pistas };
}

export const opencode: Integracion = {
  id: 'opencode',
  nombre: 'OpenCode',
  alias: ['open-code'],
  global: true,
  detectar,
  instalar,
  desinstalar,
  verificar,
};

registrarIntegracion(opencode);
