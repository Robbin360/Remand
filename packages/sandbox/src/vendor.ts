/**
 * Binarios nativos por plataforma.
 *
 * El paquete `remand` ya no lleva `apply-seccomp` ni `srt-win.exe`: cada uno
 * viaja en un paquete opcional con `os`/`cpu`, y npm instala sólo el que
 * corresponde. Este módulo es el único lugar que conoce esos nombres.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type PlataformaBinario = 'win32' | 'linux';
export type ArquitecturaBinario = 'x64' | 'arm64';

export interface PaqueteBinario {
  /** Nombre npm del paquete opcional. */
  nombre: string;
  os: PlataformaBinario;
  cpu: ArquitecturaBinario;
  /** Ruta del binario dentro del paquete. */
  archivo: string;
}

export const PAQUETES_BINARIOS: readonly PaqueteBinario[] = [
  { nombre: 'remand-win32-x64', os: 'win32', cpu: 'x64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-win32-arm64', os: 'win32', cpu: 'arm64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-linux-x64', os: 'linux', cpu: 'x64', archivo: 'bin/apply-seccomp' },
  { nombre: 'remand-linux-arm64', os: 'linux', cpu: 'arm64', archivo: 'bin/apply-seccomp' },
];

const requerirBase = createRequire(import.meta.url);
// Sólo en el checkout del monorepo (packages/sandbox/src|build); en el tarball
// publicado el bundle vive en dist/ y el fallback nunca actúa.
const ES_CHECKOUT = /\/packages\/sandbox\/(src|build)\//.test(import.meta.url);

function versionRemand(): string | undefined {
  try {
    const manifiesto = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(manifiesto, 'utf8')) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

export function paqueteBinario(plataforma: string = process.platform, arco: string = process.arch): PaqueteBinario | undefined {
  return PAQUETES_BINARIOS.find((p) => p.os === plataforma && p.cpu === arco);
}

function asegurarEjecutable(plataforma: string, binario: string): void {
  if (plataforma === 'win32') return;
  try {
    fs.accessSync(binario, fs.constants.X_OK);
  } catch {
    try {
      fs.chmodSync(binario, 0o755);
    } catch {
      throw new Error(
        `el binario ${binario} no es ejecutable y no se pudo corregir el permiso.\n` +
          `Ejecutá: chmod +x ${binario}`,
      );
    }
  }
}

/**
 * Sólo para el checkout del monorepo: los tests de sandbox usan los binarios
 * vendor/ de @anthropic-ai/sandbox-runtime directamente. En el tarball publicado
 * sandbox-runtime va bundleado y no se puede resolver, así que el fallback nunca
 * actúa allí y el paquete opcional es la única fuente.
 */
function rutaVendorDesarrollo(plataforma: string, arco: string, requerir: NodeRequire): string | undefined {
  const carpeta = plataforma === 'win32' ? 'srt-win' : plataforma === 'linux' ? 'seccomp' : undefined;
  const archivo = plataforma === 'win32' ? 'srt-win.exe' : plataforma === 'linux' ? 'apply-seccomp' : undefined;
  if (!carpeta || !archivo) return undefined;
  try {
    const manifiesto = requerir.resolve('@anthropic-ai/sandbox-runtime/package.json');
    const candidato = path.join(path.dirname(manifiesto), 'vendor', carpeta, arco, archivo);
    return fs.existsSync(candidato) ? candidato : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Devuelve la ruta absoluta al binario del paquete opcional que corresponde a
 * `plataforma`/`arco`. Si el paquete no está instalado, falla con un mensaje que
 * lo nombra y explica cómo instalarlo: nunca deja escapar un ENOENT.
 */
export function rutaBinarioPlataforma(
  plataforma: string = process.platform,
  arco: string = process.arch,
  opciones: { requerir?: NodeRequire } = {},
): string {
  const paquete = paqueteBinario(plataforma, arco);
  if (!paquete) {
    const soportadas = PAQUETES_BINARIOS.map((p) => `${p.os}/${p.cpu}`).join(', ');
    throw new Error(
      `remand no publica binarios nativos para ${plataforma}/${arco}. ` +
        `Plataformas con binario: ${soportadas}. macOS usa Seatbelt y no necesita uno.`,
    );
  }
  const requerir = opciones.requerir ?? requerirBase;
  const version = versionRemand();
  const sufijo = version ? `@${version}` : '';
  let manifiesto: string | undefined;
  try {
    manifiesto = requerir.resolve(`${paquete.nombre}/package.json`);
  } catch {
    manifiesto = undefined;
  }
  if (manifiesto === undefined) {
    const desarrollo = ES_CHECKOUT ? rutaVendorDesarrollo(plataforma, arco, requerir) : undefined;
    if (desarrollo) {
      asegurarEjecutable(plataforma, desarrollo);
      return desarrollo;
    }
    throw new Error(
      `falta el paquete opcional ${paquete.nombre}${sufijo} para ${plataforma}/${arco}.\n` +
        `El binario ${path.basename(paquete.archivo)} viaja en ese paquete, no en remand.\n` +
        `Instalalo con:\n  npm install -g ${paquete.nombre}${sufijo}\n` +
        `o, si remand está en un proyecto:\n  npm install ${paquete.nombre}${sufijo}\n` +
        `Si instalaste remand con --omit=optional o --no-optional, volvé a instalarlo sin esa opción.`,
    );
  }
  const binario = path.join(path.dirname(manifiesto), paquete.archivo);
  if (!fs.existsSync(binario)) {
    throw new Error(
      `el paquete ${paquete.nombre}${sufijo} está instalado pero no contiene ${paquete.archivo}.\n` +
        `Reinstalalo: npm install ${paquete.nombre}${sufijo}`,
    );
  }
  asegurarEjecutable(plataforma, binario);
  return binario;
}
