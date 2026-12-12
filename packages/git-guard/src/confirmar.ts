import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Variables que los agentes de código dejan en el entorno de los comandos que
 * lanzan. Si alguna está, git-guard asume que quien empuja es un agente y no
 * acepta confirmaciones (ni la variable ni la terminal). Es "mejor esfuerzo":
 * el motor (capa 1) bloquea que el agente las borre (`unset`, `env -u`, `env -i`).
 */
export const MARCAS_AGENTE = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'OPENCODE',
  'CURSOR_AGENT',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'REMAND_AGENTE',
];

export const VARIABLE_CONFIRMAR = 'REMAND_GIT_CONFIRMAR';

export interface Confirmacion {
  ok: boolean;
  via?: 'variable' | 'terminal';
  motivo: string;
}

export interface OpcionesConfirmar {
  env?: NodeJS.ProcessEnv;
  /** Terminal a usar (por defecto /dev/tty). Sólo para pruebas con una pty real. */
  tty?: string;
  /** No intentar la terminal (p. ej. en CI). */
  sinTerminal?: boolean;
}

export function marcasDeAgente(env: NodeJS.ProcessEnv): string[] {
  return MARCAS_AGENTE.filter((m) => env[m] !== undefined && env[m] !== '');
}

/**
 * Pide que una persona confirme una operación peligrosa.
 * 1. Si hay marcas de agente en el entorno: no se acepta nada.
 * 2. `REMAND_GIT_CONFIRMAR=1` (o si/sí/yes) en el entorno de quien empuja.
 * 3. Si hay una terminal real (/dev/tty): se muestra un código al azar y hay que tipearlo.
 */
export function confirmarHumano(descripcion: string, opciones: OpcionesConfirmar = {}): Confirmacion {
  const env = opciones.env ?? process.env;
  const marcas = marcasDeAgente(env);
  if (marcas.length) {
    return {
      ok: false,
      motivo: `este comando viene de una sesión de agente (${marcas.join(', ')}): la confirmación no se acepta desde ahí. Si fuiste tú, hazlo en tu propia terminal.`,
    };
  }
  const valor = (env[VARIABLE_CONFIRMAR] ?? '').trim().toLowerCase();
  if (['1', 'si', 'sí', 'yes', 'y', 's'].includes(valor)) return { ok: true, via: 'variable', motivo: `confirmado con ${VARIABLE_CONFIRMAR}` };
  if (opciones.sinTerminal || process.platform === 'win32') {
    return { ok: false, motivo: `no hay confirmación humana (usa ${VARIABLE_CONFIRMAR}=1 en tu terminal)` };
  }
  const tty = opciones.tty ?? '/dev/tty';
  let fd: number;
  try {
    fd = fs.openSync(tty, 'r+');
  } catch {
    return { ok: false, motivo: `no hay una terminal donde preguntar (usa ${VARIABLE_CONFIRMAR}=1 en tu terminal)` };
  }
  try {
    const codigo = String(crypto.randomInt(1000, 10000));
    fs.writeSync(fd, `\nremand git-guard: ${descripcion}\nPara confirmar que eres tú (no el agente), escribe ${codigo} y Enter (cualquier otra cosa cancela): `);
    const respuesta = leerLinea(fd);
    if (respuesta.trim() === codigo) {
      fs.writeSync(fd, 'Confirmado.\n');
      return { ok: true, via: 'terminal', motivo: 'confirmado en la terminal' };
    }
    fs.writeSync(fd, 'Cancelado.\n');
    return { ok: false, motivo: 'el código no coincide; operación cancelada' };
  } catch (error) {
    return { ok: false, motivo: `no se pudo preguntar en la terminal (${error instanceof Error ? error.message : String(error)})` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* nada */
    }
  }
}

function leerLinea(fd: number): string {
  const buf = Buffer.alloc(1);
  let linea = '';
  const limite = Date.now() + 120_000;
  while (linea.length < 256 && Date.now() < limite) {
    let leidos = 0;
    try {
      leidos = fs.readSync(fd, buf, 0, 1, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      throw error;
    }
    if (leidos === 0) break;
    const c = buf.toString('utf8');
    if (c === '\n' || c === '\r') break;
    linea += c;
  }
  return linea;
}
