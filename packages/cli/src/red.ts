/**
 * `remand red lista | aprobar <host> [--proyecto <ruta>] | olvidar <host> [--proyecto <ruta>]`
 *
 * Hosts aprendidos para la red fuera del sandbox. Viven en `red-aprobados.json`, junto
 * a la política (`~/.remand/` de fábrica), nunca dentro del proyecto. Sólo estos
 * comandos los escriben: el hook los lee y, cuando pide aprobación por un host
 * desconocido, sugiere el `remand red aprobar ...` exacto sin correrlo.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hookEnvironment } from '@remand/hook-claude/env';
import { red, redAprobados } from '@remand/motor';
import { validarHost } from '@remand/sandbox/config';

const AYUDA = `remand red: hosts aprendidos para la red fuera del sandbox.

  remand red lista                                  Hosts aprendidos y de qué proyecto
  remand red aprobar <host> [--proyecto <ruta>]     Permitir siempre <host> (sólo en esa carpeta con --proyecto)
  remand red olvidar <host> [--proyecto <ruta>]     Sacar <host> de la lista

Se guardan en red-aprobados.json, en el mismo directorio que la política. El hook
nunca escribe ese archivo. Un envío con forma de secreto sigue pidiendo aprobación
aunque el host esté aprendido.
`;

function salir(texto: string, codigo: number): number {
  (codigo === 0 ? process.stdout : process.stderr).write(texto);
  return codigo;
}

function expandir(ruta: string, home: string): string {
  if (ruta === '~') return home;
  if (ruta.startsWith('~/')) return path.join(home, ruta.slice(2));
  return path.resolve(ruta);
}

function realOResuelta(ruta: string): string {
  try {
    return fs.realpathSync.native(ruta);
  } catch {
    return path.resolve(ruta);
  }
}

/** Escritura atómica (temporal + rename), 0600. */
function guardar(ruta: string, archivo: redAprobados.ArchivoRedAprobados): void {
  fs.mkdirSync(path.dirname(ruta), { recursive: true, mode: 0o700 });
  const temporal = `${ruta}.${process.pid}.tmp`;
  fs.writeFileSync(temporal, `${JSON.stringify(archivo, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporal, ruta);
}

export function correrRed(args: string[], io: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): number {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') return salir(AYUDA, sub ? 0 : 2);
  const entorno = hookEnvironment(env);
  const ruta = redAprobados.rutaRedAprobados(env, entorno.homeDir);
  const leido = redAprobados.leerRedAprobados(ruta);

  if (sub === 'lista') {
    if (leido.error) process.stderr.write(`aviso: ${leido.error}\n`);
    const lineas = [`archivo: ${ruta}`];
    if (redAprobados.archivoDentroDelProyecto(ruta, cwd)) lineas.push('aviso: el archivo está dentro de este proyecto y el hook lo ignora aquí');
    if (!leido.archivo.hosts.length) lineas.push('sin hosts aprendidos');
    for (const h of leido.archivo.hosts) lineas.push(`${h.host}  ${h.proyecto ? `proyecto ${h.proyecto}` : 'todos los proyectos'}  desde ${h.desde || '?'}`);
    lineas.push(`lista base: ${red.HOSTS_BASE.join(', ')}`);
    return salir(`${lineas.join('\n')}\n`, 0);
  }

  if (sub !== 'aprobar' && sub !== 'olvidar') return salir(`remand red: subcomando desconocido '${sub}'\n\n${AYUDA}`, 2);
  const resto = args.slice(1);
  let proyecto: string | undefined;
  const posicionales: string[] = [];
  for (let i = 0; i < resto.length; i++) {
    const a = resto[i]!;
    if (a === '--proyecto') {
      const v = resto[++i];
      if (!v) return salir('remand red: --proyecto necesita una ruta\n', 2);
      proyecto = realOResuelta(expandir(v, entorno.homeDir));
    } else if (a.startsWith('--proyecto=')) {
      proyecto = realOResuelta(expandir(a.slice('--proyecto='.length), entorno.homeDir));
    } else if (a.startsWith('-')) {
      return salir(`remand red: opción desconocida '${a}'\n`, 2);
    } else posicionales.push(a);
  }
  if (posicionales.length !== 1) return salir(`uso: remand red ${sub} <host> [--proyecto <ruta>]\n`, 2);
  const host = red.normalizarHost(posicionales[0]!);
  if (leido.error) return salir(`remand red: ${leido.error}; arreglalo o bórralo antes de cambiarlo\n`, 1);

  if (sub === 'aprobar') {
    if (entorno.strict) return salir('remand red: en modo estricto la red la decide la política firmada; no se aprenden hosts\n', 1);
    const error = validarHost(posicionales[0]!.trim()) ?? validarHost(host);
    if (error) return salir(`remand red: ${error}\n`, 2);
    if (redAprobados.archivoDentroDelProyecto(ruta, cwd) || (proyecto && redAprobados.dentroDe(proyecto, ruta))) {
      return salir(`remand red: ${ruta} queda dentro del proyecto; el agente podría escribirlo. Usa una política fuera del proyecto (REMAND_POLICY_PATH / REMAND_HOME)\n`, 1);
    }
    const archivo = leido.archivo;
    if (archivo.hosts.some((h) => h.host === host && h.proyecto === proyecto)) {
      return salir(`${host} ya estaba aprendido${proyecto ? ` para ${proyecto}` : ''}\n`, 0);
    }
    archivo.hosts.push({ host, ...(proyecto ? { proyecto } : {}), desde: new Date().toISOString(), comando: ['remand', 'red', ...args].join(' ') });
    guardar(ruta, archivo);
    const base = red.hostPermitido(host, red.HOSTS_BASE) ? ' (ya estaba en la lista base)' : '';
    return salir(`aprendido: ${host}${proyecto ? ` en ${proyecto}` : ' en todos los proyectos'}${base}\narchivo: ${ruta}\n`, 0);
  }

  // olvidar
  const antes = leido.archivo.hosts.length;
  const hosts = leido.archivo.hosts.filter((h) => !(h.host === host && (proyecto === undefined || h.proyecto === proyecto)));
  if (hosts.length === antes) return salir(`${host} no estaba aprendido${proyecto ? ` para ${proyecto}` : ''}\n`, 1);
  guardar(ruta, { version: 1, hosts });
  return salir(`olvidado: ${host} (${antes - hosts.length} entrada${antes - hosts.length === 1 ? '' : 's'})\n`, 0);
}

/** Resumen para `remand doctor`: cuántos hosts aprendidos y de qué proyecto. */
export function resumenRed(env: NodeJS.ProcessEnv, homeDir: string, cwd: string): { estado: 'ok' | 'aviso'; detalle: string } {
  const ruta = redAprobados.rutaRedAprobados(env, homeDir);
  const leido = redAprobados.leerRedAprobados(ruta);
  if (leido.error) return { estado: 'aviso', detalle: leido.error };
  if (redAprobados.archivoDentroDelProyecto(ruta, cwd)) return { estado: 'aviso', detalle: `${ruta} está dentro del proyecto: el hook lo ignora aquí` };
  const hosts = leido.archivo.hosts;
  if (!hosts.length) return { estado: 'ok', detalle: `0 hosts aprendidos (${ruta})` };
  const porProyecto = new Map<string, number>();
  for (const h of hosts) porProyecto.set(h.proyecto ?? 'todos los proyectos', (porProyecto.get(h.proyecto ?? 'todos los proyectos') ?? 0) + 1);
  const partes = [...porProyecto.entries()].map(([p, n]) => `${n} en ${p}`);
  const aqui = redAprobados.hostsAprobadosPara(leido.archivo, cwd).length;
  return { estado: 'ok', detalle: `${hosts.length} host(s) aprendido(s): ${partes.join(', ')}; ${aqui} valen en este proyecto` };
}
