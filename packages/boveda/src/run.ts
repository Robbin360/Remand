/**
 * `remand run -- <cmd>`: corre un comando con los secretos de la bóveda en su
 * entorno y redacta su salida. El valor existe sólo en la memoria de este
 * proceso y del hijo; no se escribe en disco ni pasa por argv.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { Almacen } from './almacen.js';
import { resolverEntorno } from './env.js';
import { MIN_REDACTAR, Redactor } from './redaccion.js';

export interface OpcionesRun {
  argv: string[];
  cwd?: string;
  /** `.env` con referencias a cargar. Si no se indica ninguno, `./.env` si existe. */
  archivosEnv?: string[];
  sinRedaccion?: boolean;
  env?: NodeJS.ProcessEnv;
  almacen: Almacen | (() => Almacen);
  stdout?: Writable;
  stderr?: Writable;
}

export interface ResultadoRun {
  codigo: number;
  inyectadas: string[];
  reemplazos: number;
}

export function archivosPorDefecto(cwd: string, pedidos: string[] | undefined): string[] {
  if (pedidos?.length) return pedidos.map((a) => path.resolve(cwd, a));
  const env = path.join(cwd, '.env');
  return fs.existsSync(env) ? [env] : [];
}

export async function ejecutarConSecretos(o: OpcionesRun): Promise<ResultadoRun> {
  const cwd = o.cwd ?? process.cwd();
  const stdout = o.stdout ?? process.stdout;
  const stderr = o.stderr ?? process.stderr;
  if (!o.argv.length) throw new Error('falta el comando: remand run -- <comando> [args]');
  const inyeccion = resolverEntorno(o.env ?? process.env, archivosPorDefecto(cwd, o.archivosEnv), o.almacen);
  if (inyeccion.faltan.size) {
    const lista = [...inyeccion.faltan].map(([v, n]) => (v === n ? v : `${v} (remand://${n})`)).join(', ');
    throw new Error(`faltan en la bóveda: ${lista}. Agrégalas con: remand boveda agregar <NOMBRE>`);
  }
  const cortos = inyeccion.secretos.filter((s) => s.valor.length < MIN_REDACTAR).map((s) => s.nombre);
  if (cortos.length && !o.sinRedaccion) stderr.write(`remand run: aviso: ${cortos.join(', ')} son demasiado cortos para redactarlos en la salida\n`);

  const redactar = !o.sinRedaccion && inyeccion.secretos.length > 0;
  const hijo = spawn(o.argv[0], o.argv.slice(1), {
    cwd,
    env: inyeccion.env,
    stdio: ['inherit', redactar ? 'pipe' : 'inherit', redactar ? 'pipe' : 'inherit'],
    windowsHide: true,
  });
  // Las señales de la terminal llegan al grupo entero; reenviar las que no (kill dirigido a este proceso).
  const reenviar = (s: NodeJS.Signals) => () => {
    if (!hijo.killed) hijo.kill(s);
  };
  const manejadores = (['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]).map((s) => [s, reenviar(s)] as const);
  for (const [s, h] of manejadores) process.on(s, h);

  const redactores: Redactor[] = [];
  const cerrados: Promise<void>[] = [];
  if (redactar) {
    for (const [fuente, destino] of [[hijo.stdout!, stdout], [hijo.stderr!, stderr]] as const) {
      const r = new Redactor(inyeccion.secretos);
      redactores.push(r);
      cerrados.push(
        new Promise<void>((listo) => {
          fuente.on('data', (trozo: Buffer) => {
            const limpio = r.filtrar(trozo);
            if (limpio.length) destino.write(limpio);
          });
          fuente.on('end', () => {
            const resto = r.terminar();
            if (resto.length) destino.write(resto);
            listo();
          });
          fuente.on('error', () => listo());
        })
      );
    }
  }
  let noArranco = false;
  const codigo = await new Promise<number>((listo) => {
    hijo.on('error', (error: NodeJS.ErrnoException) => {
      noArranco = true;
      stderr.write(`remand run: no se pudo ejecutar '${o.argv[0]}': ${error.code === 'ENOENT' ? 'no existe o no está en el PATH' : error.message}\n`);
      listo(127);
    });
    hijo.on('close', (code, signal) => listo(code ?? (signal ? 128 + (signalNumero(signal) ?? 1) : 1)));
  });
  if (!noArranco) await Promise.all(cerrados);
  for (const [s, h] of manejadores) process.off(s, h);
  return { codigo, inyectadas: [...inyeccion.inyectadas.keys()], reemplazos: redactores.reduce((n, r) => n + r.reemplazos, 0) };
}

function signalNumero(s: NodeJS.Signals): number | undefined {
  return ({ SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[s];
}
