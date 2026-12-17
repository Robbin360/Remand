/**
 * Almacén en el llavero del sistema, sin dependencias nativas: se llama a la
 * herramienta del sistema operativo. El valor nunca va en argv (se vería en
 * `ps`): se pasa por stdin.
 *
 *   macOS     `security -i` lee los comandos por stdin; el valor va como
 *             `b64:<base64>` para no depender de comillas.
 *   Linux     `secret-tool store` lee el valor por stdin (libsecret: GNOME
 *             Keyring, KWallet con el puente de Secret Service).
 *   Windows   PowerShell con el script por stdin y la API PasswordVault
 *             (Credential Manager, "credenciales web"). Verificado a mano en
 *             Windows 11 con PowerShell 5.1; no funciona en PowerShell 7 sin WinRT.
 *
 * Todas las entradas usan el servicio `remand` y la cuenta = nombre. Los
 * nombres se guardan aparte (`indice.json`, sin valores) porque listar el
 * llavero sin sacar los valores no es portable.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { boveda as reglas } from '@remand/motor';
import type { Almacen } from './almacen.js';
import { conLock } from './lock.js';
import { ErrorBoveda, escribirPrivado, validarNombre } from './util.js';

export type SistemaLlavero = 'macos' | 'libsecret' | 'windows';

export interface ResultadoEjecutor {
  status: number | null;
  stdout: string;
  stderr: string;
}
export type Ejecutor = (comando: string, args: string[], entrada?: string) => ResultadoEjecutor;

export function ejecutorPorDefecto(env: NodeJS.ProcessEnv = process.env): Ejecutor {
  return (comando, args, entrada) => {
    const r = spawnSync(comando, args, { input: entrada ?? '', encoding: 'utf8', env, timeout: 20_000, windowsHide: true });
    if (r.error) return { status: null, stdout: '', stderr: r.error.message };
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
}

export function tieneComando(nombre: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const d of dirs) {
    for (const e of exts) {
      try {
        fs.accessSync(path.join(d, nombre + e), fs.constants.X_OK);
        return true;
      } catch {
        // sigue
      }
    }
  }
  return false;
}

const SERVICIO = reglas.SERVICIO_LLAVERO;
const codificar = (v: string) => `b64:${Buffer.from(v, 'utf8').toString('base64')}`;
function decodificar(v: string): string {
  const t = v.replace(/\r?\n$/, '');
  if (!t.startsWith('b64:')) throw new ErrorBoveda('la entrada del llavero no tiene el formato de Remand');
  return Buffer.from(t.slice(4), 'base64').toString('utf8');
}

export class AlmacenLlavero implements Almacen {
  constructor(
    readonly tipo: SistemaLlavero,
    private readonly dir: string,
    private readonly ejecutar: Ejecutor,
    private readonly opciones: { sinIndice?: boolean } = {}
  ) {}

  obtener(nombre: string): string | undefined {
    validarNombre(nombre);
    const r = this.correr('obtener', nombre);
    if (r.status !== 0) {
      if (this.noExiste(r)) return undefined;
      throw new ErrorBoveda(`el llavero (${this.tipo}) no pudo leer '${nombre}': ${resumen(r)}`);
    }
    if (this.tipo === 'libsecret' && r.stdout === '') return undefined; // secret-tool lookup sin resultado: exit 1 o vacío
    return decodificar(r.stdout);
  }

  guardar(nombre: string, valor: string): void {
    validarNombre(nombre);
    conLock(path.join(this.dir, 'indice.json.lock'), () => {
      const r = this.correr('guardar', nombre, valor);
      if (r.status !== 0) throw new ErrorBoveda(`el llavero (${this.tipo}) no pudo guardar '${nombre}': ${resumen(r)}`);
      if (!this.opciones.sinIndice) this.indice(new Set([...this.leerIndice(), nombre]));
    });
  }

  quitar(nombre: string): boolean {
    validarNombre(nombre);
    return conLock(path.join(this.dir, 'indice.json.lock'), () => {
      const existia = this.obtener(nombre) !== undefined;
      if (existia) {
        const r = this.correr('quitar', nombre);
        if (r.status !== 0 && !this.noExiste(r)) throw new ErrorBoveda(`el llavero (${this.tipo}) no pudo borrar '${nombre}': ${resumen(r)}`);
      }
      if (!this.opciones.sinIndice) {
        const nombres = this.leerIndice();
        const estaba = nombres.delete(nombre);
        this.indice(nombres);
        return existia || estaba;
      }
      return existia;
    });
  }

  nombres(): string[] {
    return [...this.leerIndice()].sort();
  }

  private correr(op: 'obtener' | 'guardar' | 'quitar', nombre: string, valor?: string): ResultadoEjecutor {
    if (this.tipo === 'macos') {
      if (op === 'guardar') {
        // `security -i`: comandos por stdin; el valor no aparece en la línea de comandos de ningún proceso.
        return this.ejecutar('security', ['-i'], `add-generic-password -U -a ${nombre} -s ${SERVICIO} -w ${codificar(valor ?? '')}\n`);
      }
      if (op === 'obtener') return this.ejecutar('security', ['find-generic-password', '-a', nombre, '-s', SERVICIO, '-w']);
      return this.ejecutar('security', ['delete-generic-password', '-a', nombre, '-s', SERVICIO]);
    }
    if (this.tipo === 'libsecret') {
      if (op === 'guardar') return this.ejecutar('secret-tool', ['store', '--label', `remand ${nombre}`, 'service', SERVICIO, 'account', nombre], codificar(valor ?? ''));
      if (op === 'obtener') return this.ejecutar('secret-tool', ['lookup', 'service', SERVICIO, 'account', nombre]);
      return this.ejecutar('secret-tool', ['clear', 'service', SERVICIO, 'account', nombre]);
    }
    // Windows: el script (con el valor) va por stdin, no en argv.
    const tipoVault = '[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null';
    const v = '$v = New-Object Windows.Security.Credentials.PasswordVault';
    const script =
      op === 'guardar'
        ? `${tipoVault}\n${v}\ntry { $v.Remove($v.Retrieve('${SERVICIO}','${nombre}')) } catch {}\n$v.Add((New-Object Windows.Security.Credentials.PasswordCredential('${SERVICIO}','${nombre}','${codificar(valor ?? '')}')))\n`
        : op === 'obtener'
          ? `${tipoVault}\n${v}\ntry { $c = $v.Retrieve('${SERVICIO}','${nombre}') } catch { exit 44 }\n$c.RetrievePassword()\n[Console]::Out.Write($c.Password)\n`
          : `${tipoVault}\n${v}\ntry { $v.Remove($v.Retrieve('${SERVICIO}','${nombre}')) } catch { exit 44 }\n`;
    return this.ejecutar('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], script);
  }

  private noExiste(r: ResultadoEjecutor): boolean {
    if (this.tipo === 'macos') return r.status === 44 || /could not be found/i.test(r.stderr);
    if (this.tipo === 'libsecret') return r.status === 1 && !r.stderr.trim();
    return r.status === 44;
  }

  private rutaIndice(): string {
    return path.join(this.dir, 'indice.json');
  }

  private leerIndice(): Set<string> {
    try {
      const d = JSON.parse(fs.readFileSync(this.rutaIndice(), 'utf8')) as { nombres?: string[] };
      return new Set((d.nombres ?? []).filter((n) => reglas.NOMBRE_VALIDO.test(n)));
    } catch {
      return new Set();
    }
  }

  private indice(nombres: Set<string>): void {
    escribirPrivado(this.rutaIndice(), JSON.stringify({ backend: this.tipo, nombres: [...nombres].sort() }, null, 2) + '\n');
  }
}

function resumen(r: ResultadoEjecutor): string {
  // nunca se repite stdout (podría traer un valor); sólo el error
  return (r.stderr || `salida ${r.status ?? 'sin código'}`).trim().split('\n')[0].slice(0, 200);
}
