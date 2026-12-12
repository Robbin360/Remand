import fs from 'node:fs';
import path from 'node:path';

/**
 * Lectura y escritura de archivos de configuración JSON de otros agentes
 * (hooks.json de Cursor y de Codex) para los instaladores: nunca pisa un
 * archivo que no se puede leer, deja una copia antes de cambiarlo y escribe de
 * forma atómica.
 */

export type ObjetoJson = Record<string, unknown>;

export function esObjeto(valor: unknown): valor is ObjetoJson {
  return Boolean(valor) && typeof valor === 'object' && !Array.isArray(valor);
}

export function leerConfigJson(ruta: string): ObjetoJson {
  if (!fs.existsSync(ruta)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`no se puede leer ${ruta} como JSON: no se toca un archivo inválido`);
  }
  if (!esObjeto(parsed)) throw new Error(`${ruta} debe contener un objeto JSON`);
  return parsed;
}

/** Copia `ruta` a `ruta.remand-backup-<fecha>` si existe. Devuelve la copia o undefined. */
export function respaldarConfig(ruta: string, ahora = new Date()): string | undefined {
  if (!fs.existsSync(ruta)) return undefined;
  const sello = ahora.toISOString().replace(/[:.]/g, '-');
  let destino = `${ruta}.remand-backup-${sello}`;
  for (let i = 1; fs.existsSync(destino); i++) destino = `${ruta}.remand-backup-${sello}-${i}`;
  fs.copyFileSync(ruta, destino);
  return destino;
}

export function escribirConfigJson(ruta: string, contenido: ObjetoJson): void {
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  const temporal = `${ruta}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporal, `${JSON.stringify(contenido, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(temporal, ruta);
  } catch (error) {
    try {
      fs.rmSync(temporal, { force: true });
    } catch {
      /* se conserva el error original */
    }
    throw error;
  }
}

/** Cita una parte de un comando para la shell del sistema. */
export function citarParte(valor: string, plataforma: NodeJS.Platform = process.platform): string {
  if (plataforma === 'win32') return `"${valor.replace(/"/g, '\\"')}"`;
  return `'${valor.replace(/'/g, `'\\''`)}'`;
}
