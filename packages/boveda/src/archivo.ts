/**
 * Almacén en archivo cifrado (sin dependencias: Node crypto).
 *
 *   <bóveda>/boveda.json   cabecera (kdf, sal, verificador) + entradas cifradas
 *   <bóveda>/llave         32 bytes aleatorios en base64, permisos 0600
 *                          (o REMAND_BOVEDA_LLAVE=/otra/ruta, o una frase)
 *
 * Cada entrada: AES-256-GCM con IV aleatorio de 12 bytes y el nombre como
 * dato asociado (AAD): mover un valor cifrado a otro nombre rompe la etiqueta.
 * La llave maestra sale de scrypt(llave o frase, sal). Con archivo de llave el
 * costo de scrypt es bajo (la llave ya tiene 256 bits de azar); con frase es alto.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Almacen } from './almacen.js';
import { conLock } from './lock.js';
import { ErrorBoveda, escribirPrivado, validarNombre } from './util.js';

const ESQUEMA = 'remand.boveda.archivo.v1';
const VERIFICADOR = 'remand-boveda-ok';

interface Cifrado {
  iv: string;
  ct: string;
  tag: string;
}

interface ArchivoBoveda {
  esquema: typeof ESQUEMA;
  kdf: { tipo: 'scrypt'; N: number; r: number; p: number; sal: string; fuente: 'llave' | 'frase' };
  verificador: Cifrado;
  entradas: Record<string, Cifrado & { actualizado: string }>;
}

export interface OpcionesArchivo {
  env?: NodeJS.ProcessEnv;
  /** Usar una frase en vez de un archivo de llave. */
  conFrase?: boolean;
  frase?: () => string;
}

/** Costos de scrypt. Frase: N=2^17 (~128 MB, ~0,3-1 s). Llave aleatoria: N=2^14 basta. */
const COSTO = { frase: { N: 1 << 17, r: 8, p: 1 }, llave: { N: 1 << 14, r: 8, p: 1 } };

export function rutaLlave(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.REMAND_BOVEDA_LLAVE ? path.resolve(env.REMAND_BOVEDA_LLAVE) : path.join(dir, 'llave');
}

export class AlmacenArchivo implements Almacen {
  readonly tipo = 'archivo' as const;
  private constructor(
    private readonly ruta: string,
    private datos: ArchivoBoveda,
    private readonly llave: Buffer
  ) {}

  static crear(dir: string, opciones: OpcionesArchivo = {}): AlmacenArchivo {
    return conLock(path.join(dir, 'boveda.json.lock'), () => AlmacenArchivo.crearSinLock(dir, opciones));
  }

  private static crearSinLock(dir: string, opciones: OpcionesArchivo): AlmacenArchivo {
    const ruta = path.join(dir, 'boveda.json');
    if (fs.existsSync(ruta)) return AlmacenArchivo.abrir(dir, opciones);
    const fuente = opciones.conFrase ? 'frase' : 'llave';
    let secreto: Buffer;
    if (fuente === 'frase') {
      const frase = opciones.frase?.();
      if (!frase || frase.length < 12) throw new ErrorBoveda('la frase de la bóveda debe tener al menos 12 caracteres');
      secreto = Buffer.from(frase, 'utf8');
    } else {
      const archivoLlave = rutaLlave(dir, opciones.env);
      if (fs.existsSync(archivoLlave)) secreto = leerLlave(archivoLlave);
      else {
        secreto = randomBytes(32);
        escribirPrivado(archivoLlave, secreto.toString('base64') + '\n');
      }
    }
    const costo = COSTO[fuente];
    const sal = randomBytes(16);
    const llave = derivar(secreto, sal, costo);
    const datos: ArchivoBoveda = {
      esquema: ESQUEMA,
      kdf: { tipo: 'scrypt', ...costo, sal: sal.toString('base64'), fuente },
      verificador: cifrar(llave, VERIFICADOR, '__verificador__'),
      entradas: {},
    };
    const almacen = new AlmacenArchivo(ruta, datos, llave);
    almacen.persistir();
    return almacen;
  }

  static abrir(dir: string, opciones: OpcionesArchivo = {}): AlmacenArchivo {
    const ruta = path.join(dir, 'boveda.json');
    let datos: ArchivoBoveda;
    try {
      datos = JSON.parse(fs.readFileSync(ruta, 'utf8')) as ArchivoBoveda;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ErrorBoveda(`falta el archivo de la bóveda (${ruta})`);
      throw new ErrorBoveda(`no se pudo leer la bóveda (${ruta}): ${(error as Error).message}`);
    }
    if (datos.esquema !== ESQUEMA || datos.kdf?.tipo !== 'scrypt') throw new ErrorBoveda(`formato de bóveda desconocido en ${ruta}`);
    let secreto: Buffer;
    if (datos.kdf.fuente === 'frase') {
      const frase = opciones.frase?.();
      if (!frase) throw new ErrorBoveda('esta bóveda usa una frase y no hay terminal para pedirla');
      secreto = Buffer.from(frase, 'utf8');
    } else {
      secreto = leerLlave(rutaLlave(dir, opciones.env));
    }
    const llave = derivar(secreto, Buffer.from(datos.kdf.sal, 'base64'), datos.kdf);
    let ok = false;
    try {
      ok = timingSafeEqual(Buffer.from(descifrar(llave, datos.verificador, '__verificador__')), Buffer.from(VERIFICADOR));
    } catch {
      ok = false;
    }
    if (!ok) throw new ErrorBoveda(datos.kdf.fuente === 'frase' ? 'frase incorrecta' : 'la llave no abre esta bóveda (¿cambió el archivo de llave?)');
    return new AlmacenArchivo(ruta, datos, llave);
  }

  obtener(nombre: string): string | undefined {
    validarNombre(nombre);
    const e = this.datos.entradas[nombre];
    if (!e) return undefined;
    try {
      return descifrar(this.llave, e, nombre);
    } catch {
      throw new ErrorBoveda(`la entrada '${nombre}' está dañada o fue manipulada (falló la verificación AES-GCM)`);
    }
  }

  guardar(nombre: string, valor: string): void {
    validarNombre(nombre);
    conLock(`${this.ruta}.lock`, () => {
      this.recargar();
      this.datos.entradas[nombre] = { ...cifrar(this.llave, valor, nombre), actualizado: new Date().toISOString() };
      this.persistir();
    });
  }

  quitar(nombre: string): boolean {
    validarNombre(nombre);
    return conLock(`${this.ruta}.lock`, () => {
      this.recargar();
      if (!(nombre in this.datos.entradas)) return false;
      delete this.datos.entradas[nombre];
      this.persistir();
      return true;
    });
  }

  nombres(): string[] {
    return Object.keys(this.datos.entradas).sort();
  }

  /** Relee antes de escribir para no pisar lo que guardó otro proceso (con `boveda.json.lock`). */
  private recargar(): void {
    try {
      const actual = JSON.parse(fs.readFileSync(this.ruta, 'utf8')) as ArchivoBoveda;
      if (actual.kdf.sal === this.datos.kdf.sal) this.datos = actual;
    } catch {
      // se queda con lo que tiene en memoria
    }
  }

  private persistir(): void {
    escribirPrivado(this.ruta, JSON.stringify(this.datos, null, 2) + '\n');
  }
}

function leerLlave(ruta: string): Buffer {
  let st: fs.Stats;
  try {
    st = fs.statSync(ruta);
  } catch {
    throw new ErrorBoveda(`falta el archivo de llave (${ruta})`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new ErrorBoveda(`el archivo de llave ${ruta} tiene permisos demasiado abiertos (${(st.mode & 0o777).toString(8)}); usa: chmod 600 ${ruta}`);
  }
  const llave = Buffer.from(fs.readFileSync(ruta, 'utf8').trim(), 'base64');
  if (llave.length < 32) throw new ErrorBoveda(`el archivo de llave ${ruta} no tiene 32 bytes en base64`);
  return llave;
}

function derivar(secreto: Buffer, sal: Buffer, c: { N: number; r: number; p: number }): Buffer {
  return scryptSync(secreto, sal, 32, { N: c.N, r: c.r, p: c.p, maxmem: 256 * 1024 * 1024 });
}

function aad(nombre: string): Buffer {
  return Buffer.from(`${ESQUEMA}|${nombre}`, 'utf8');
}

function cifrar(llave: Buffer, texto: string, nombre: string): Cifrado {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', llave, iv);
  c.setAAD(aad(nombre));
  const ct = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

function descifrar(llave: Buffer, e: Cifrado, nombre: string): string {
  const d = createDecipheriv('aes-256-gcm', llave, Buffer.from(e.iv, 'base64'));
  d.setAAD(aad(nombre));
  d.setAuthTag(Buffer.from(e.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(e.ct, 'base64')), d.final()]).toString('utf8');
}

/** ¿La bóveda en archivo de esta carpeta se abre con frase? (para pedirla antes de abrir). */
export function usaFrase(dir: string): boolean {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'boveda.json'), 'utf8')) as ArchivoBoveda;
    return d.kdf?.fuente === 'frase';
  } catch {
    return false;
  }
}
