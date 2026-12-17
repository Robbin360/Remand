/**
 * Bóveda: dónde viven los valores. Dos clases de almacén con la misma interfaz:
 *
 *  - llavero del sistema (macOS Keychain con `security`, libsecret con
 *    `secret-tool`, Windows Credential Manager con PowerShell): el valor queda
 *    en el almacén del sistema operativo; Remand sólo guarda la lista de nombres.
 *  - archivo cifrado (AES-256-GCM, llave derivada con scrypt de un archivo de
 *    llave 0600 o de una frase): funciona en cualquier sistema y en CI.
 *
 * La carpeta de la bóveda (`~/.remand/boveda` o `REMAND_BOVEDA_DIR`) queda
 * fuera del proyecto y el motor bloquea que el agente la lea o la cambie.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boveda as reglas } from '@remand/motor';
import { AlmacenArchivo, type OpcionesArchivo } from './archivo.js';
import { asegurarCarpeta, ErrorBoveda, escribirPrivado } from './util.js';
export { asegurarCarpeta, ErrorBoveda, escribirPrivado, validarNombre } from './util.js';
import { AlmacenLlavero, ejecutorPorDefecto, tieneComando, type Ejecutor, type SistemaLlavero } from './llavero.js';

export type TipoBackend = 'archivo' | SistemaLlavero;
export const BACKENDS: TipoBackend[] = ['archivo', 'macos', 'libsecret', 'windows'];

export interface Almacen {
  readonly tipo: TipoBackend;
  obtener(nombre: string): string | undefined;
  guardar(nombre: string, valor: string): void;
  quitar(nombre: string): boolean;
  nombres(): string[];
}

export interface ConfigBoveda {
  esquema: 'remand.boveda.config.v1';
  backend: TipoBackend;
  creado: string;
}

export interface OpcionesBoveda {
  /** Carpeta de la bóveda (por defecto la que calcula el motor). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Para el llavero: cómo se corren `security`/`secret-tool`/`powershell` (los tests lo cambian). */
  ejecutor?: Ejecutor;
  /** Para el archivo con frase: de dónde sale la frase (normalmente un prompt en la terminal). */
  frase?: () => string;
}

export function carpetaBoveda(opciones: OpcionesBoveda = {}): string {
  if (opciones.dir) return path.resolve(opciones.dir);
  const env = opciones.env ?? process.env;
  const home = (process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir();
  return reglas.dirBoveda({ homeDir: home, env });
}

function rutaConfig(dir: string): string {
  return path.join(dir, 'config.json');
}

export function leerConfig(dir: string): ConfigBoveda | null {
  try {
    const c = JSON.parse(fs.readFileSync(rutaConfig(dir), 'utf8')) as ConfigBoveda;
    if (c.esquema !== 'remand.boveda.config.v1' || !BACKENDS.includes(c.backend)) throw new ErrorBoveda(`config de la bóveda inválida en ${rutaConfig(dir)}`);
    return c;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Elige el almacén para una bóveda nueva. `auto`: el llavero del sistema si
 * está y responde (prueba de ida y vuelta); si no, el archivo cifrado.
 * En Windows usa Credential Manager vía Windows PowerShell 5.1 (PowerShell 7 sin
 * WinRT no sirve); la prueba de ida y vuelta falla cerrado al archivo cifrado si
 * el llavero no responde.
 */
export function elegirBackend(pedido: TipoBackend | 'auto', opciones: OpcionesBoveda = {}): { backend: TipoBackend; nota?: string } {
  if (pedido !== 'auto') return { backend: pedido };
  const plataforma = opciones.platform ?? process.platform;
  const env = opciones.env ?? process.env;
  const candidato: SistemaLlavero | null =
    plataforma === 'darwin' && tieneComando('security', env) ? 'macos'
    : plataforma === 'linux' && tieneComando('secret-tool', env) && env.DBUS_SESSION_BUS_ADDRESS ? 'libsecret'
    : plataforma === 'win32' && tieneComando('powershell', env) ? 'windows'
    : null;
  if (!candidato) return { backend: 'archivo', nota: 'no hay llavero del sistema disponible; se usa el archivo cifrado' };
  const dir = carpetaBoveda(opciones);
  try {
    const prueba = new AlmacenLlavero(candidato, dir, opciones.ejecutor ?? ejecutorPorDefecto(env), { sinIndice: true });
    const nombre = 'remand-prueba';
    prueba.guardar(nombre, 'ok');
    const leido = prueba.obtener(nombre);
    prueba.quitar(nombre);
    if (leido !== 'ok') throw new Error('la prueba de ida y vuelta no devolvió el valor');
    return { backend: candidato };
  } catch (error) {
    return { backend: 'archivo', nota: `el llavero (${candidato}) no respondió (${error instanceof Error ? error.message : String(error)}); se usa el archivo cifrado` };
  }
}

export interface ResultadoIniciar {
  dir: string;
  config: ConfigBoveda;
  nueva: boolean;
  nota?: string;
}

export function iniciarBoveda(pedido: TipoBackend | 'auto', opciones: OpcionesBoveda & { archivo?: OpcionesArchivo } = {}): ResultadoIniciar {
  const dir = carpetaBoveda(opciones);
  const previa = leerConfig(dir);
  if (previa) return { dir, config: previa, nueva: false };
  asegurarCarpeta(dir);
  const { backend, nota } = elegirBackend(pedido, opciones);
  const config: ConfigBoveda = { esquema: 'remand.boveda.config.v1', backend, creado: new Date().toISOString() };
  if (backend === 'archivo') AlmacenArchivo.crear(dir, { ...opciones.archivo, env: opciones.env, frase: opciones.archivo?.frase ?? opciones.frase });
  escribirPrivado(rutaConfig(dir), JSON.stringify(config, null, 2) + '\n');
  return { dir, config, nueva: true, nota };
}

/** Abre la bóveda existente. Error claro si todavía no se inició. */
export function abrirBoveda(opciones: OpcionesBoveda = {}): Almacen {
  const dir = carpetaBoveda(opciones);
  const config = leerConfig(dir);
  if (!config) throw new ErrorBoveda(`no hay bóveda en ${dir}; créala con: remand boveda iniciar`);
  return abrirConConfig(dir, config, opciones);
}

export function abrirConConfig(dir: string, config: ConfigBoveda, opciones: OpcionesBoveda = {}): Almacen {
  if (config.backend === 'archivo') return AlmacenArchivo.abrir(dir, { env: opciones.env, frase: opciones.frase });
  return new AlmacenLlavero(config.backend, dir, opciones.ejecutor ?? ejecutorPorDefecto(opciones.env ?? process.env));
}
