/**
 * `remand doctor` / `remand estado` para la capa 3 (bóveda de credenciales).
 * Reemplaza el lugar reservado de capas.ts (mismo id).
 */
import fs from 'node:fs';
import path from 'node:path';
import { boveda as reglas } from '@remand/motor';
import { AlmacenArchivo, leerConfig, rutaLlave, tieneComando, usaFrase } from '@remand/boveda';
import type { Chequeo, Contexto } from './registro.js';
import { registrarCapa } from './registro.js';
import { legible } from './util.js';

const capa = 'bóveda';

function dentroDe(ruta: string, base: string): boolean {
  const rel = path.relative(base, ruta);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function permisosAbiertos(ruta: string, mascara: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    return (fs.statSync(ruta).mode & mascara) !== 0;
  } catch {
    return false;
  }
}

/** `.env*` del proyecto (raíz y un nivel) con valores que parecen secretos reales. */
function envConValores(proyecto: string): Array<{ ruta: string; claves: string[] }> {
  const salida: Array<{ ruta: string; claves: string[] }> = [];
  const mirar = (dir: string) => {
    let nombres: string[] = [];
    try {
      nombres = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of nombres) {
      if (!/^\.env(\..+)?$/i.test(n) || /\.(example|sample|template|dist|defaults?)$/i.test(n)) continue;
      const r = reglas.inspeccionarEnv(path.join(dir, n));
      if (r?.estado === 'valores') salida.push({ ruta: path.join(dir, n), claves: r.claves });
    }
  };
  mirar(proyecto);
  return salida;
}

export function verificarBoveda(ctx: Contexto, opciones: { ejecutar: boolean }): Chequeo[] {
  const dir = reglas.dirBoveda({ homeDir: ctx.home, env: ctx.env });
  const chequeos: Chequeo[] = [];
  const envs = envConValores(ctx.proyecto);
  const avisoEnv = (): Chequeo | null =>
    envs.length
      ? {
          capa,
          nombre: 'secretos en .env',
          estado: 'aviso',
          detalle: `${envs.map((e) => `${legible(e.ruta, ctx)} (${e.claves.length})`).join(', ')} tienen valores en texto plano: 'remand boveda importar <archivo>' los mueve a la bóveda`,
        }
      : null;

  let config;
  try {
    config = leerConfig(dir);
  } catch (error) {
    return [{ capa, nombre: 'bóveda', estado: 'fallo', detalle: error instanceof Error ? error.message : String(error) }];
  }
  if (!config) {
    chequeos.push({ capa, nombre: 'bóveda', estado: 'no-instalado', detalle: `sin iniciar (se crearía en ${legible(dir, ctx)}): 'remand boveda iniciar'` });
    const a = avisoEnv();
    if (a) chequeos.push(a);
    return chequeos;
  }

  if (dentroDe(dir, ctx.proyecto)) {
    chequeos.push({ capa, nombre: 'ubicación', estado: 'fallo', detalle: `la bóveda está dentro del proyecto (${legible(dir, ctx)}): el agente la vería. Muévela con REMAND_BOVEDA_DIR fuera del repo` });
  }
  if (permisosAbiertos(dir, 0o077)) chequeos.push({ capa, nombre: 'permisos', estado: 'fallo', detalle: `${legible(dir, ctx)} es accesible por otros usuarios (debería ser 0700)` });

  if (config.backend === 'archivo') {
    if (usaFrase(dir)) {
      chequeos.push({ capa, nombre: 'almacén', estado: 'ok', detalle: `archivo cifrado (AES-256-GCM) con frase en ${legible(dir, ctx)}; la frase se pide al usarla` });
    } else {
      const llave = rutaLlave(dir, ctx.env);
      if (!fs.existsSync(llave)) {
        chequeos.push({ capa, nombre: 'almacén', estado: 'fallo', detalle: `falta la llave ${legible(llave, ctx)}: sin ella la bóveda no se abre` });
      } else if (permisosAbiertos(llave, 0o077)) {
        chequeos.push({ capa, nombre: 'almacén', estado: 'fallo', detalle: `la llave ${legible(llave, ctx)} es legible por otros usuarios (debería ser 0600)` });
      } else if (opciones.ejecutar) {
        try {
          const n = AlmacenArchivo.abrir(dir, { env: ctx.env }).nombres().length;
          chequeos.push({ capa, nombre: 'almacén', estado: 'ok', detalle: `archivo cifrado (AES-256-GCM) en ${legible(dir, ctx)}; se abre bien, ${n} secreto(s)` });
        } catch (error) {
          chequeos.push({ capa, nombre: 'almacén', estado: 'fallo', detalle: `no se puede abrir: ${error instanceof Error ? error.message : String(error)}` });
        }
      } else {
        chequeos.push({ capa, nombre: 'almacén', estado: 'ok', detalle: `archivo cifrado (AES-256-GCM) en ${legible(dir, ctx)}` });
      }
    }
  } else {
    const programa = config.backend === 'macos' ? 'security' : config.backend === 'libsecret' ? 'secret-tool' : 'powershell';
    chequeos.push(
      tieneComando(programa, ctx.env)
        ? { capa, nombre: 'almacén', estado: config.backend === 'windows' ? 'aviso' : 'ok', detalle: `llavero del sistema (${config.backend}, vía '${programa}')${config.backend === 'windows' ? '; sin probar en un Windows real' : ''}` }
        : { capa, nombre: 'almacén', estado: 'fallo', detalle: `la bóveda usa el llavero ${config.backend} pero '${programa}' no está en el PATH` },
    );
  }
  const permitidos = reglas.leerPermitidos({ homeDir: ctx.home, env: ctx.env }).length;
  chequeos.push({ capa, nombre: 'remand run', estado: 'ok', detalle: permitidos ? `${permitidos} comando(s) permitidos sin preguntar` : 'ningún comando permitido sin preguntar (el agente pide permiso cada vez)' });
  const a = avisoEnv();
  if (a) chequeos.push(a);
  return chequeos;
}

registrarCapa({ id: 'boveda', nombre: 'bóveda (capa 3)', verificar: verificarBoveda });
