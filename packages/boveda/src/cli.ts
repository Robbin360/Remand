/**
 * Comandos de la bóveda para el binario `remand`:
 *
 *   remand boveda iniciar [--backend auto|archivo|macos|libsecret|windows] [--frase]
 *   remand boveda estado | lista | permitidos
 *   remand boveda agregar NOMBRE [--reemplazar]      (valor por stdin o terminal, nunca argv)
 *   remand boveda quitar NOMBRE
 *   remand boveda importar [.env] [--prefijo P] [--todas] [--reemplazar] [--simular] [--sin-respaldo]
 *   remand boveda exportar [NOMBRE...]                (sólo con terminal y confirmación)
 *   remand boveda permitir [--proyecto] -- <cmd> [args]
 *   remand boveda no-permitir -- <cmd> [args]
 *   remand run [--env-file F]... [--sin-redaccion] -- <cmd> [args]
 */
import fs from 'node:fs';
import path from 'node:path';
import tty from 'node:tty';
import { boveda as reglas } from '@remand/motor';
import { configDeshacer, crearRespaldo, raizProyecto } from '@remand/deshacer';
import { abrirConConfig, BACKENDS, carpetaBoveda, iniciarBoveda, leerConfig, type Almacen, type TipoBackend } from './almacen.js';
import { rutaLlave, usaFrase } from './archivo.js';
import { importarEnv, referenciasEntorno } from './env.js';
import { archivosPorDefecto, ejecutarConSecretos } from './run.js';
import { ErrorBoveda, escribirPrivado, validarNombre } from './util.js';

export interface IO {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Terminal para preguntas (frase, confirmaciones). null = no hay. */
  terminal: () => Terminal | null;
}

export interface Terminal {
  preguntar(texto: string, oculto: boolean): Promise<string>;
  cerrar(): void;
}

function ioPorDefecto(): IO {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd(), terminal: terminalDelSistema };
}

const AYUDA = `Bóveda de Remand: los secretos viven fuera del proyecto; el agente ve remand://NOMBRE.

Uso:
  remand boveda iniciar [--backend auto|archivo|macos|libsecret|windows] [--frase]
  remand boveda estado                         Dónde está y qué almacén usa
  remand boveda lista                          Nombres (nunca valores)
  remand boveda agregar NOMBRE [--reemplazar]  Lee el valor por stdin o lo pide sin eco
  remand boveda quitar NOMBRE
  remand boveda importar [.env] [--prefijo P] [--todas] [--reemplazar] [--simular] [--sin-respaldo]
                                               Mueve los valores secretos a la bóveda y deja remand://NOMBRE
  remand boveda exportar [NOMBRE...]           Muestra valores (sólo con terminal y confirmación)
  remand boveda permitir [--proyecto] -- <cmd> [args]   El agente puede correr "remand run -- <cmd>" sin preguntar
  remand boveda no-permitir -- <cmd> [args]
  remand boveda permitidos
  remand run [--env-file F]... [--sin-redaccion] -- <cmd> [args]
                                               Corre <cmd> con las referencias resueltas y la salida redactada

Variables: REMAND_BOVEDA_DIR (carpeta), REMAND_BOVEDA_LLAVE (archivo de llave fuera de la carpeta).
`;

export async function cliBoveda(args: string[], io: IO = ioPorDefecto()): Promise<number> {
  const sub = args[0] ?? 'ayuda';
  const resto = args.slice(1);
  const out = (t: string) => io.stdout.write(t);
  const err = (t: string) => io.stderr.write(t);
  const opciones = { env: io.env };
  try {
    switch (sub) {
      case 'iniciar':
      case 'init': {
        const backend = (valorFlag(resto, '--backend') ?? 'auto') as TipoBackend | 'auto';
        if (backend !== 'auto' && !BACKENDS.includes(backend)) throw new ErrorBoveda(`backend desconocido '${backend}' (${BACKENDS.join(', ')})`);
        let frase: string | undefined;
        const dir = carpetaBoveda(opciones);
        if (resto.includes('--frase') && !leerConfig(dir)) frase = await pedirFraseNueva(io);
        const r = iniciarBoveda(backend, { ...opciones, archivo: { conFrase: Boolean(frase), frase: () => frase ?? '' } });
        if (r.nota) err(`remand boveda: ${r.nota}\n`);
        out(r.nueva ? `Bóveda creada en ${r.dir} (almacén: ${describirBackend(r.config.backend)}).\n` : `Ya había una bóveda en ${r.dir} (almacén: ${describirBackend(r.config.backend)}).\n`);
        if (r.nueva && r.config.backend === 'archivo' && !frase) out(`  Llave: ${rutaLlave(r.dir, io.env)} (0600). Sin ella no se puede abrir: respáldala fuera del proyecto.\n`);
        return 0;
      }
      case 'estado':
      case 'status': {
        const dir = carpetaBoveda(opciones);
        const config = leerConfig(dir);
        if (!config) {
          out(`No hay bóveda todavía (se crearía en ${dir}). Empieza con: remand boveda iniciar\n`);
          return 0;
        }
        out(`Bóveda: ${dir}\n  almacén: ${describirBackend(config.backend)}\n  creada:  ${config.creado}\n`);
        if (config.backend === 'archivo') out(`  llave:   ${usaFrase(dir) ? 'frase (se pide al abrir)' : rutaLlave(dir, io.env)}\n`);
        out(`  remand run permitidos: ${reglas.leerPermitidos({ homeDir: '', env: { ...io.env, REMAND_BOVEDA_DIR: dir } }).length}\n`);
        return 0;
      }
      case 'lista':
      case 'list': {
        const almacen = await abrir(io, false);
        if (!almacen) return 0;
        const nombres = almacen.nombres();
        out(nombres.length ? `${nombres.join('\n')}\n` : 'La bóveda está vacía.\n');
        return 0;
      }
      case 'agregar':
      case 'add': {
        const nombre = resto.find((a) => !a.startsWith('-'));
        if (!nombre) throw new ErrorBoveda('falta el nombre: remand boveda agregar NOMBRE  (el valor va por stdin, nunca en la línea de comandos)');
        if (resto.filter((a) => !a.startsWith('-')).length > 1) {
          throw new ErrorBoveda('el valor no se pasa como argumento (quedaría en el historial y en `ps`): usa  printf %s "$VALOR" | remand boveda agregar NOMBRE  o escríbelo cuando lo pida');
        }
        validarNombre(nombre);
        const almacen = await abrir(io, true);
        if (!almacen) return 1;
        if (almacen.obtener(nombre) !== undefined && !resto.includes('--reemplazar')) throw new ErrorBoveda(`'${nombre}' ya existe; usa --reemplazar para cambiarlo`);
        const valor = await leerValor(io, nombre);
        if (!valor) throw new ErrorBoveda('valor vacío: no se guardó nada');
        almacen.guardar(nombre, valor);
        out(`Guardado ${nombre} (${valor.length} caracteres). En .env usa: ${nombre}=${reglas.PREFIJO_REFERENCIA}${nombre}\n`);
        if (valor.length < 4) err('remand boveda: aviso: valores de menos de 4 caracteres no se redactan en la salida de remand run\n');
        return 0;
      }
      case 'quitar':
      case 'remove':
      case 'rm': {
        const nombre = resto.find((a) => !a.startsWith('-'));
        if (!nombre) throw new ErrorBoveda('falta el nombre: remand boveda quitar NOMBRE');
        const almacen = await abrir(io, false);
        if (!almacen) return 1;
        out(almacen.quitar(nombre) ? `Quitado ${nombre}.\n` : `${nombre} no estaba en la bóveda.\n`);
        return 0;
      }
      case 'importar':
      case 'import': {
        const prefijo = valorFlag(resto, '--prefijo');
        const posicionales = resto.filter((a, i) => !a.startsWith('-') && resto[i - 1] !== '--prefijo');
        const archivo = path.resolve(io.cwd, posicionales[0] ?? '.env');
        const simular = resto.includes('--simular');
        const almacen = await abrir(io, !simular);
        if (!almacen) return 1;
        const r = importarEnv(archivo, almacen, {
          prefijo,
          todas: resto.includes('--todas'),
          reemplazar: resto.includes('--reemplazar'),
          simular,
          respaldar: resto.includes('--sin-respaldo') ? undefined : (ruta) => respaldarArchivo(ruta, io, args),
        });
        const rel = path.relative(io.cwd, r.archivo) || r.archivo;
        if (!r.movidas.length) {
          out(`Nada que mover en ${rel}: no quedan valores que parezcan secretos.${r.dejadas.length ? ` (Se dejaron: ${r.dejadas.join(', ')}; usa --todas para moverlas también.)` : ''}\n`);
          return 0;
        }
        out(`${simular ? '[simulación] Se moverían' : 'Movidas'} ${r.movidas.length} variable(s) de ${rel} a la bóveda:\n`);
        for (const m of r.movidas) out(`  ${m.clave} -> remand://${m.nombre}${m.reutilizada ? ' (ya estaba, mismo valor)' : ''}\n`);
        if (r.dejadas.length) out(`Se dejaron con su valor (no parecen secretos): ${r.dejadas.join(', ')}\n`);
        if (!simular) {
          if (r.respaldo) {
            out(`Respaldo previo: ${r.respaldo} (para volver: remand deshacer ${r.respaldo}).\n`);
            out(`  Ojo: ese respaldo guarda el ${path.basename(r.archivo)} ORIGINAL con los valores reales en .remand/. Cuando verifiques que todo funciona, bórralo: remand deshacer limpiar --todo\n`);
          }
          out(`Ahora corre tu app con: remand run -- <comando>\n`);
        }
        return 0;
      }
      case 'exportar':
      case 'export': {
        const term = io.terminal();
        if (!term) throw new ErrorBoveda('exportar muestra secretos en texto plano y sólo funciona en una terminal interactiva (no desde un agente ni un script)');
        try {
          const almacen = await abrir(io, false, term);
          if (!almacen) return 1;
          const pedidos = resto.filter((a) => !a.startsWith('-'));
          const nombres = pedidos.length ? pedidos : almacen.nombres();
          for (const n of nombres) validarNombre(n);
          const respuesta = await term.preguntar(
            `Vas a ver ${nombres.length} secreto(s) en texto plano (${nombres.slice(0, 5).join(', ')}${nombres.length > 5 ? ', ...' : ''}).\nSi esto lo pidió un agente de IA, NO confirmes. Escribe "exportar" para seguir: `,
            false
          );
          if (respuesta.trim() !== 'exportar') {
            err('Cancelado.\n');
            return 2;
          }
          for (const n of nombres) {
            const v = almacen.obtener(n);
            if (v === undefined) err(`remand boveda: ${n} no está en la bóveda\n`);
            else out(`${n}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"\n`);
          }
          return 0;
        } finally {
          term.cerrar();
        }
      }
      case 'permitir':
      case 'no-permitir': {
        const i = resto.indexOf('--');
        const comando = i >= 0 ? resto.slice(i + 1) : resto.filter((a) => a !== '--proyecto');
        if (!comando.length) throw new ErrorBoveda(`falta el comando: remand boveda ${sub} -- npm test`);
        const opcionesAntes = i >= 0 ? resto.slice(0, i) : resto;
        const proyecto = opcionesAntes.includes('--proyecto') ? raizProyecto(io.cwd) : undefined;
        const dir = carpetaBoveda(opciones);
        const ctx = { homeDir: '', env: { ...io.env, REMAND_BOVEDA_DIR: dir } };
        const lista = reglas.leerPermitidos(ctx);
        const igual = (p: reglas.PermisoRun) => p.comando.join('\u0000') === comando.join('\u0000') && (sub === 'no-permitir' || p.proyecto === proyecto);
        const nueva = sub === 'permitir' ? [...lista.filter((p) => !igual(p)), { comando, ...(proyecto ? { proyecto } : {}) }] : lista.filter((p) => !igual(p));
        escribirPrivado(reglas.archivoPermitidos(ctx), JSON.stringify({ esquema: 'remand.boveda.run-permitidos.v1', permitidos: nueva }, null, 2) + '\n');
        out(sub === 'permitir'
          ? `Permitido: remand run -- ${comando.join(' ')}${proyecto ? ` (sólo en ${proyecto})` : ''}. El agente lo puede correr sin preguntar; su salida se redacta.\n`
          : `Quitado de la lista: ${comando.join(' ')} (${lista.length - nueva.length} entrada(s)).\n`);
        return 0;
      }
      case 'permitidos': {
        const lista = reglas.leerPermitidos({ homeDir: '', env: { ...io.env, REMAND_BOVEDA_DIR: carpetaBoveda(opciones) } });
        out(lista.length ? lista.map((p) => `  remand run -- ${p.comando.join(' ')}${p.proyecto ? `   (sólo en ${p.proyecto})` : ''}`).join('\n') + '\n' : 'No hay comandos permitidos: remand run desde el agente siempre pregunta.\n');
        return 0;
      }
      case 'ayuda':
      case 'help':
      case '--help':
      case '-h':
        out(AYUDA);
        return 0;
      default:
        err(`remand boveda: subcomando desconocido '${sub}'\n\n${AYUDA}`);
        return 2;
    }
  } catch (error) {
    err(`remand boveda: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export interface OpcionesCliRun {
  /**
   * Dentro de `remand sandbox`: resuelve una referencia en el proceso de Remand del
   * host, que vuelve a juzgar el comando exacto. Sin esto se abre la bóveda local.
   */
  resolverBroker?: (nombre: string, args: string[], cwd: string) => Promise<string | undefined>;
}

export async function cliRun(args: string[], io: IO = ioPorDefecto(), opciones: OpcionesCliRun = {}): Promise<number> {
  const archivos: string[] = [];
  let sinRedaccion = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--env-file' || a === '-e') archivos.push(args[++i] ?? '');
    else if (a === '--sin-redaccion' || a === '--no-redact') sinRedaccion = true;
    else if (a === '--help' || a === '-h') {
      io.stdout.write('Uso: remand run [--env-file F]... [--sin-redaccion] -- <comando> [args]\n');
      return 0;
    } else if (a.startsWith('-')) {
      io.stderr.write(`remand run: opción desconocida '${a}' (¿faltó el -- antes del comando?)\n`);
      return 2;
    } else break;
  }
  const argv = args.slice(i);
  try {
    let almacen: Almacen | (() => Almacen);
    if (opciones.resolverBroker) {
      // Dentro del sandbox: pedir cada referencia al broker, que vuelve a juzgar el
      // comando exacto. No se abre la bóveda local (el agente no puede leerla).
      const pedidas = referenciasEntorno(io.env, archivosPorDefecto(io.cwd, archivos.length ? archivos : undefined));
      const valores = new Map<string, string>();
      for (const nombre of new Set(pedidas.values())) {
        const valor = await opciones.resolverBroker(nombre, args, io.cwd);
        if (valor === undefined) {
          throw new ErrorBoveda(`el broker no permitió resolver '${nombre}' para este comando exacto; permite el comando con 'remand boveda permitir' o corre 'remand run' fuera del sandbox`);
        }
        valores.set(nombre, valor);
      }
      almacen = {
        tipo: 'archivo',
        obtener: (nombre) => valores.get(nombre),
        guardar: () => { throw new ErrorBoveda('la bóveda dentro del sandbox es de sólo lectura'); },
        quitar: () => { throw new ErrorBoveda('la bóveda dentro del sandbox es de sólo lectura'); },
        nombres: () => { throw new ErrorBoveda('la bóveda dentro del sandbox es de sólo lectura'); },
      };
    } else {
      const dir = carpetaBoveda({ env: io.env });
      let abierto: Almacen | undefined;
      let frase: string | undefined;
      const config = leerConfig(dir);
      if (config?.backend === 'archivo' && usaFrase(dir)) frase = await pedirFrase(io);
      almacen = () => {
        if (!config) throw new ErrorBoveda(`hay referencias remand:// pero no hay bóveda en ${dir}; créala con: remand boveda iniciar`);
        abierto ??= abrirConConfig(dir, config, { env: io.env, frase: () => frase ?? '' });
        return abierto;
      };
    }
    const r = await ejecutarConSecretos({
      argv,
      cwd: io.cwd,
      archivosEnv: archivos.length ? archivos : undefined,
      sinRedaccion,
      env: io.env,
      almacen,
      stdout: io.stdout as never,
      stderr: io.stderr as never,
    });
    return r.codigo;
  } catch (error) {
    io.stderr.write(`remand run: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

// ---------------------------------------------------------------------------

async function abrir(io: IO, crearSiFalta: boolean, term?: Terminal): Promise<Almacen | null> {
  const dir = carpetaBoveda({ env: io.env });
  let config = leerConfig(dir);
  if (!config) {
    if (!crearSiFalta) {
      io.stdout.write(`No hay bóveda todavía. Créala con: remand boveda iniciar\n`);
      return null;
    }
    const r = iniciarBoveda('auto', { env: io.env });
    if (r.nota) io.stderr.write(`remand boveda: ${r.nota}\n`);
    io.stderr.write(`remand boveda: bóveda nueva en ${r.dir} (almacén: ${describirBackend(r.config.backend)})\n`);
    config = r.config;
  }
  let frase: string | undefined;
  if (config.backend === 'archivo' && usaFrase(dir)) frase = await pedirFrase(io, term);
  return abrirConConfig(dir, config, { env: io.env, frase: () => frase ?? '' });
}

function describirBackend(b: TipoBackend): string {
  return { archivo: 'archivo cifrado (AES-256-GCM)', macos: 'llavero de macOS', libsecret: 'libsecret (Secret Service)', windows: 'Windows Credential Manager' }[b];
}

function valorFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function leerValor(io: IO, nombre: string): Promise<string> {
  if (!io.stdin.isTTY) {
    const texto = await leerTodo(io.stdin);
    return texto.replace(/\r?\n$/, '');
  }
  const term = io.terminal();
  if (!term) throw new ErrorBoveda('no hay terminal para pedir el valor; pásalo por stdin');
  try {
    const a = await term.preguntar(`Valor de ${nombre} (no se muestra): `, true);
    const b = await term.preguntar('Repítelo: ', true);
    if (a !== b) throw new ErrorBoveda('los valores no coinciden');
    return a;
  } finally {
    term.cerrar();
  }
}

async function pedirFrase(io: IO, term?: Terminal): Promise<string> {
  const t = term ?? io.terminal();
  if (!t) throw new ErrorBoveda('esta bóveda usa una frase y no hay terminal para pedirla');
  try {
    return await t.preguntar('Frase de la bóveda: ', true);
  } finally {
    if (!term) t.cerrar();
  }
}

async function pedirFraseNueva(io: IO): Promise<string> {
  const t = io.terminal();
  if (!t) throw new ErrorBoveda('--frase necesita una terminal para pedir la frase');
  try {
    const a = await t.preguntar('Frase nueva (mínimo 12 caracteres): ', true);
    const b = await t.preguntar('Repítela: ', true);
    if (a !== b) throw new ErrorBoveda('las frases no coinciden');
    return a;
  } finally {
    t.cerrar();
  }
}

function leerTodo(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((listo, fallo) => {
    const partes: Buffer[] = [];
    stream.on('data', (c: Buffer | string) => partes.push(typeof c === 'string' ? Buffer.from(c) : c));
    stream.on('end', () => listo(Buffer.concat(partes).toString('utf8')));
    stream.on('error', fallo);
  });
}

function respaldarArchivo(ruta: string, io: IO, args: string[]): string | undefined {
  const config = configDeshacer(io.env);
  if (!config.activo) {
    io.stderr.write('remand boveda: deshacer está apagado (REMAND_DESHACER=0): se importa sin respaldo\n');
    return undefined;
  }
  const raiz = raizProyecto(path.dirname(ruta));
  const m = crearRespaldo(
    { rutas: [{ absoluta: ruta, motivo: 'antes de remand boveda importar' }], git: null, sinCobertura: [] },
    { comando: `remand boveda ${args.join(' ')}`, herramienta: 'remand boveda importar', agente: 'humano', cliente: 'cli', cwd: io.cwd, motivo: `antes de importar ${path.basename(ruta)} a la bóveda` },
    raiz,
    config
  );
  if (!m) throw new ErrorBoveda(`no se pudo respaldar ${ruta}; no se tocó nada (usa --sin-respaldo si de verdad no lo quieres)`);
  return m.id;
}

/** Terminal real: stdin si es TTY; si no, /dev/tty (así `cat x | remand ...` igual puede pedir la frase). */
function terminalDelSistema(): Terminal | null {
  let entrada: tty.ReadStream;
  let salida: NodeJS.WritableStream;
  let propio = false;
  if (process.stdin.isTTY) {
    entrada = process.stdin as tty.ReadStream;
    salida = process.stderr;
  } else {
    if (process.platform === 'win32') return null;
    try {
      const fd = fs.openSync('/dev/tty', 'r+');
      entrada = new tty.ReadStream(fd);
      salida = new tty.WriteStream(fd);
      propio = true;
    } catch {
      return null;
    }
  }
  return {
    preguntar(texto, oculto) {
      return new Promise((listo, fallo) => {
        salida.write(texto);
        let valor = '';
        const crudo = oculto && typeof entrada.setRawMode === 'function';
        if (crudo) entrada.setRawMode(true);
        entrada.resume();
        const alTerminar = (e?: Error) => {
          entrada.off('data', alDato);
          if (crudo) entrada.setRawMode(false);
          entrada.pause();
          if (oculto) salida.write('\n');
          if (e) fallo(e);
          else listo(valor);
        };
        const alDato = (c: Buffer) => {
          for (const ch of c.toString('utf8')) {
            if (ch === '\u0003') return alTerminar(new ErrorBoveda('cancelado'));
            if (ch === '\r' || ch === '\n' || ch === '\u0004') return alTerminar();
            if (ch === '\u007f' || ch === '\b') valor = valor.slice(0, -1);
            else valor += ch;
          }
        };
        entrada.on('data', alDato);
      });
    },
    cerrar() {
      if (propio) entrada.destroy();
    },
  };
}
