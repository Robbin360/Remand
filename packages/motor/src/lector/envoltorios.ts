/**
 * Desenvuelve un comando crudo hasta el programa que de verdad corre:
 * quita `sudo`, `env VAR=x`, `timeout 5`, `nohup`, `xargs`..., y abre
 * `sh -c '...'`, `eval`, `cmd /c`, `bash <<EOF` y el código en línea de
 * intérpretes (`python -c`, `node -e`...).
 *
 * Ideas de claude-warden (MIT: re-parsear `sh -c`) y squidbrake
 * (Apache-2.0: tratar `cmd /c` y PowerShell como shells). Código propio.
 */
import { FLAGS_CODIGO, FLAGS_CON_VALOR, FLAGS_MODULO, LETRAS_CODIGO, familiaInterprete } from './interpretes.js';
import { leerPrograma, type Alcance, type OpcionesLector } from './parser.js';
import type { ComandoCrudo, Invocacion, NodoInvocacion, Palabra, Programa } from './tipos.js';

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'busybox']);
const PALABRAS_RESERVADAS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', 'in']);

interface Envoltorio {
  /** Flags que consumen el siguiente argumento. */
  conValor: ReadonlySet<string>;
  /** Cuántos argumentos posicionales consume antes del comando (timeout 5 cmd). */
  posicionales?: number;
}

const ENVOLTORIOS: Record<string, Envoltorio> = {
  sudo: { conValor: new Set(['-u', '-g', '-h', '-C', '-p', '-U', '-r', '-t', '-T', '-D', '--user', '--group', '--host', '--prompt', '--chdir']) },
  doas: { conValor: new Set(['-u', '-C']) },
  env: { conValor: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']) },
  command: { conValor: new Set([]) },
  builtin: { conValor: new Set([]) },
  exec: { conValor: new Set(['-a']) },
  nohup: { conValor: new Set([]) },
  time: { conValor: new Set(['-f', '-o', '--format', '--output']) },
  nice: { conValor: new Set(['-n', '--adjustment']) },
  ionice: { conValor: new Set(['-c', '-n', '-p', '--class', '--classdata']) },
  timeout: { conValor: new Set(['-s', '-k', '--signal', '--kill-after']), posicionales: 1 },
  stdbuf: { conValor: new Set(['-i', '-o', '-e']) },
  setsid: { conValor: new Set([]) },
  caffeinate: { conValor: new Set(['-t', '-w']) },
  unbuffer: { conValor: new Set([]) },
  chronic: { conValor: new Set([]) },
  xargs: { conValor: new Set(['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-e', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--replace']) },
};

export function nombrePrograma(texto: string): string {
  const base = texto.split(/[\\/]/).pop() ?? texto;
  return base.toLowerCase().replace(/\.exe$/, '');
}

/** Convierte un comando crudo en su invocación real. */
export function desenvolver(cmd: ComandoCrudo, opciones: OpcionesLector, profundidad: number): Invocacion {
  let palabras = [...cmd.palabras];
  const envoltorios: string[] = [];
  const asignaciones = [...cmd.asignaciones];
  let argsDesdeStdin = false;

  for (let vuelta = 0; vuelta < 16 && palabras.length; vuelta++) {
    const primera = palabras[0];
    if (primera.dinamica) break;
    const nombre = nombrePrograma(primera.texto);
    if (PALABRAS_RESERVADAS.has(primera.texto)) {
      palabras = palabras.slice(1);
      continue;
    }
    const env = ENVOLTORIOS[nombre];
    if (!env) break;
    if ((nombre === 'command' || nombre === 'builtin') && palabras[1] && /^-[vV]/.test(palabras[1].texto)) break; // consulta, no ejecuta
    let i = 1;
    let posicionales = env.posicionales ?? 0;
    while (i < palabras.length) {
      const t = palabras[i].texto;
      if (t === '--') {
        i++;
        break;
      }
      if (nombre === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        const igual = t.indexOf('=');
        asignaciones.push({ nombre: t.slice(0, igual), valor: { ...palabras[i], texto: t.slice(igual + 1) } });
        i++;
        continue;
      }
      if (nombre === 'env' && (t === '-S' || t === '--split-string') && palabras[i + 1]) {
        // `env -S "rm -rf src"`: el resto es una línea a re-partir
        const resto = leerPrograma(palabras[i + 1].texto, opciones, new Map(), profundidad + 1);
        const primeraEtapa = resto.tuberias[0]?.etapas[0];
        if (primeraEtapa?.tipo === 'simple') {
          palabras = [...primeraEtapa.palabras, ...palabras.slice(i + 2)];
          i = 0;
        }
        break;
      }
      if (t.startsWith('-') && t.length > 1) {
        i += env.conValor.has(t) ? 2 : 1;
        continue;
      }
      if (posicionales > 0) {
        posicionales--;
        i++;
        continue;
      }
      break;
    }
    if (i >= palabras.length) break; // `env`, `time`, `sudo -l` solos: el envoltorio es el comando
    envoltorios.push(nombre);
    if (nombre === 'xargs') argsDesdeStdin = true;
    palabras = palabras.slice(i);
  }

  const inv: Invocacion = {
    programa: '',
    nombreOriginal: palabras[0] ?? null,
    args: palabras.slice(1),
    envoltorios,
    asignaciones,
    redirecciones: cmd.redirecciones,
    nombreDinamico: Boolean(palabras[0]?.dinamica),
    argsDesdeStdin,
  };
  if (!palabras.length) return inv;
  inv.programa = palabras[0].dinamica ? '' : nombrePrograma(palabras[0].texto);
  if (PALABRAS_RESERVADAS.has(inv.programa) || ['fi', 'done', 'esac', 'for', 'case', 'function'].includes(inv.programa)) {
    // `for x in ...` / `case` / `function f`: la cabecera no ejecuta nada por sí misma
    inv.programa = `:${inv.programa}`;
    return inv;
  }
  abrirAnidados(inv, opciones, profundidad);
  return inv;
}

function abrirAnidados(inv: Invocacion, opciones: OpcionesLector, profundidad: number): void {
  const args = inv.args;
  const textos = args.map((a) => a.texto);
  const anidar = (fuente: string) => leerPrograma(fuente, opciones, new Map(), profundidad + 1);
  const stdinTexto = inv.redirecciones.find((r) => (r.operador === '<<' || r.operador === '<<-' || r.operador === '<<<') && r.cuerpo !== undefined)?.cuerpo;

  if (SHELLS.has(inv.programa)) {
    for (let i = 0; i < textos.length; i++) {
      const t = textos[i];
      if (t === '-c' || (/^-[A-Za-z]*c[A-Za-z]*$/.test(t) && !t.startsWith('--'))) {
        const codigo = args[i + 1];
        if (codigo) {
          inv.anidado = anidar(codigo.texto);
          if (codigo.dinamica) inv.anidado.problemas.push('código de `sh -c` dinámico');
        }
        return;
      }
      if (t === '-o' || t === '+o') {
        i++;
        continue;
      }
      if (t.startsWith('-') || t.startsWith('+')) continue;
      inv.script = args[i];
      return;
    }
    if (stdinTexto !== undefined) inv.anidado = anidar(stdinTexto);
    return;
  }

  if (inv.programa === 'eval') {
    inv.anidado = anidar(textos.join(' '));
    if (args.some((a) => a.dinamica)) inv.anidado.problemas.push('código de `eval` dinámico');
    return;
  }

  if (inv.programa === 'cmd' && textos.length) {
    const i = textos.findIndex((t) => /^\/[ck]$/i.test(t));
    if (i >= 0) {
      inv.anidado = anidar(textos.slice(i + 1).join(' '));
      return;
    }
  }

  if (inv.programa === 'source' || inv.programa === '.') {
    if (args[0]) inv.script = args[0];
    return;
  }

  const familia = familiaInterprete(inv.programa);
  if (!familia) return;

  if (familia === 'deno') {
    if (textos[0] === 'eval' && args[1]) inv.codigo = { lenguaje: 'deno', fuente: args[1].texto, dinamico: args[1].dinamica };
    else if (textos[0] === 'run') {
      const script = args.slice(1).find((a) => !a.texto.startsWith('-'));
      if (script) inv.script = script;
    }
    return;
  }

  const codigo = FLAGS_CODIGO[familia];
  const conValor = FLAGS_CON_VALOR[familia];
  const letras = LETRAS_CODIGO[familia];
  const modulo = FLAGS_MODULO[familia];
  for (let i = 0; i < textos.length; i++) {
    const t = familia === 'powershell' ? textos[i].toLowerCase() : textos[i];
    if (codigo.has(t)) {
      const valor = args[i + 1];
      if (!valor) return;
      let fuente = familia === 'powershell' ? textos.slice(i + 1).join(' ') : valor.texto;
      if (familia === 'powershell' && /^-(?:encodedcommand|enc|e|ec)$/.test(t)) {
        fuente = Buffer.from(valor.texto, 'base64').toString('utf16le');
      }
      inv.codigo = { lenguaje: familia, fuente, dinamico: valor.dinamica };
      return;
    }
    if (letras && /^-[A-Za-z]+$/.test(t) && [...t.slice(1)].some((l) => letras.has(l))) {
      const valor = args[i + 1];
      if (valor) inv.codigo = { lenguaje: familia, fuente: valor.texto, dinamico: valor.dinamica };
      return;
    }
    if (modulo?.has(t)) return; // `python -m pytest`: el motor mira args
    if (conValor.has(t)) {
      i++;
      continue;
    }
    if (familia === 'powershell' && !t.startsWith('-')) {
      // `powershell Remove-Item x`: el resto es un comando
      inv.codigo = { lenguaje: familia, fuente: textos.slice(i).join(' '), dinamico: args.slice(i).some((a) => a.dinamica) };
      return;
    }
    if (t === '-') break;
    if (t.startsWith('-')) continue;
    inv.script = args[i];
    return;
  }
  if (stdinTexto !== undefined) inv.codigo = { lenguaje: familia, fuente: stdinTexto, dinamico: false };
}

/**
 * Recorre un programa y devuelve todas las invocaciones, incluidas las de
 * sustituciones, grupos, `sh -c`, `eval` y heredocs de shell.
 */
export function recorrer(programa: Programa, opciones: OpcionesLector = {}, profundidad = 0, via = 'linea'): NodoInvocacion[] {
  const salida: NodoInvocacion[] = [];
  for (const tuberia of programa.tuberias) {
    const enTuberia: Invocacion[] = [];
    const nodos: Array<{ inv: Invocacion; extra: NodoInvocacion[] }> = [];
    for (const etapa of tuberia.etapas) {
      if (etapa.tipo === 'grupo') {
        // El grupo cuenta como una etapa: se representa con un pseudo-programa
        const inv: Invocacion = {
          programa: ':grupo',
          nombreOriginal: null,
          args: [],
          envoltorios: [],
          asignaciones: [],
          redirecciones: etapa.redirecciones,
          nombreDinamico: false,
          anidado: etapa.cuerpo,
          argsDesdeStdin: false,
        };
        enTuberia.push(inv);
        nodos.push({ inv, extra: recorrer(etapa.cuerpo, opciones, profundidad + 1, 'grupo') });
        continue;
      }
      const inv = desenvolver(etapa, opciones, profundidad);
      enTuberia.push(inv);
      const extra: NodoInvocacion[] = [];
      for (const sub of etapa.sustituciones) extra.push(...recorrer(sub, opciones, profundidad + 1, 'sustitucion'));
      if (inv.anidado) extra.push(...recorrer(inv.anidado, opciones, profundidad + 1, viaAnidado(inv)));
      nodos.push({ inv, extra });
    }
    nodos.forEach(({ inv, extra }, posicion) => {
      salida.push(...extra);
      salida.push({ invocacion: inv, tuberia: enTuberia, posicion, profundidad, via });
    });
  }
  return salida;
}

function viaAnidado(inv: Invocacion): string {
  if (inv.programa === 'eval') return 'eval';
  if (inv.programa === 'cmd') return 'cmd /c';
  if (inv.args.length === 0) return 'heredoc';
  return `${inv.programa} -c`;
}

/** Todos los problemas de parseo, también los de programas anidados. */
export function problemasDe(programa: Programa, opciones: OpcionesLector = {}): string[] {
  const problemas = [...programa.problemas];
  for (const nodo of recorrer(programa, opciones)) {
    if (nodo.invocacion.anidado) problemas.push(...nodo.invocacion.anidado.problemas);
  }
  return [...new Set(problemas)];
}

export type { Alcance, Palabra };
