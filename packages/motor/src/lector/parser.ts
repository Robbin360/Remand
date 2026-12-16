/**
 * Parser de shell POSIX "suficiente" para decidir efectos.
 *
 * Separa `&&`, `||`, `;`, `&`, saltos de línea y tuberías; entra en
 * subshells `( )`, grupos `{ }`, sustituciones `$( )`, `` ` ` `` y `<( )`;
 * quita comillas simples, dobles y ANSI-C `$'..'`; lee heredocs; recuerda
 * asignaciones literales (`x=rm; $x ...`) para resolver variables.
 *
 * No ejecuta nada. Lo que no puede saberse queda marcado como dinámico, y lo
 * que no entiende queda en `problemas`: el motor trata eso como opaco (ask).
 *
 * Diseño propio de Remand. Ideas tomadas de claude-warden (MIT: recorrer
 * sustituciones y `sh -c`) y de cc-safety-net (MIT: escapes ANSI-C, ver
 * ./ansi-c.ts).
 *
 * PORTED SNIPPET — the `$(cat <<EOF ... EOF)` regex in `leerSustitucion` is
 * adapted from banyudu/claude-warden (MIT License), src/parser.ts
 * (`preprocessCatHeredocs`), commit 8f7f2a4. Copyright (c) 2026 Yudu.
 * See NOTICE at the repo root.
 */
import { leerEscapeAnsi } from './ansi-c.js';
import { evaluarSustitucionLiteral } from './literal.js';
import type { Conector, Grupo, Nodo, OperadorRedireccion, Palabra, Programa, Redireccion, Tuberia, ComandoCrudo } from './tipos.js';

export interface OpcionesLector {
  /** Profundidad máxima de anidamiento ($(), sh -c, eval...). */
  profundidadMax?: number;
  /** Largo máximo de la entrada. Más largo = problema (opaco). */
  largoMax?: number;
}

/** Valor de variable conocido por el lector: literal o "se sabe que cambia". */
export type Alcance = Map<string, string | null>;

const PROFUNDIDAD_MAX = 8;
const LARGO_MAX = 64 * 1024;
const CORTES = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);
const NOMBRE_VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
// En Windows la barra invertida suele ser separador de ruta, no un escape.
const ES_WINDOWS = process.platform === 'win32';

export function leerPrograma(fuenteOriginal: string, opciones: OpcionesLector = {}, alcance: Alcance = new Map(), profundidad = 0): Programa {
  // Scripts con CRLF (Windows): el `\r` no debe quedar pegado a la última
  // palabra (`then\r` se leía como un programa llamado `then\r`).
  const fuente = fuenteOriginal.replace(/\r\n?/g, '\n');
  const largoMax = opciones.largoMax ?? LARGO_MAX;
  if (fuente.length > largoMax) {
    return { fuente, tuberias: [], problemas: [`entrada demasiado larga (${fuente.length} > ${largoMax})`] };
  }
  const lector = new Lector(fuente, 0, fuente.length, { ...opciones, profundidadMax: opciones.profundidadMax ?? PROFUNDIDAD_MAX }, alcance, profundidad);
  const programa = lector.programa(null);
  if (lector.pos < fuente.length) programa.problemas.push(`texto sin consumir en la posición ${lector.pos}`);
  return programa;
}

interface HeredocPendiente {
  redireccion: Redireccion;
  delimitador: string;
  quitarTabs: boolean;
}

class Lector {
  pos: number;
  private readonly problemas: string[] = [];
  private pendientes: HeredocPendiente[] = [];

  constructor(
    private readonly src: string,
    inicio: number,
    private readonly fin: number,
    private readonly opciones: Required<Pick<OpcionesLector, 'profundidadMax'>> & OpcionesLector,
    private readonly alcance: Alcance,
    private readonly profundidad: number
  ) {
    this.pos = inicio;
  }

  /** Lee una lista de tuberías hasta `cierre` (`)` o `}`), o hasta el fin. */
  programa(cierre: ')' | null): Programa {
    const inicio = this.pos;
    const tuberias: Tuberia[] = [];
    let previo: Conector | undefined;
    for (;;) {
      this.saltarBlancosYComentarios();
      if (this.pos >= this.fin) break;
      const c = this.src[this.pos];
      if (c === '\n') {
        this.pos++;
        this.consumirHeredocs();
        if (tuberias.length) tuberias[tuberias.length - 1].siguiente ??= '\n';
        continue;
      }
      if (cierre && c === cierre) break;
      if (c === ';' || (c === '&' && this.src[this.pos + 1] !== '&' && this.src[this.pos + 1] !== '>')) {
        // separador suelto (p. ej. `; ;`): se ignora
        this.pos++;
        continue;
      }
      const tuberia = this.tuberia(cierre, previo);
      if (!tuberia.etapas.length) {
        this.problemas.push(`no se pudo leer un comando en la posición ${this.pos}`);
        this.pos++;
        continue;
      }
      tuberia.siguiente = this.conector();
      previo = tuberia.siguiente;
      tuberias.push(tuberia);
    }
    if (this.pendientes.length) {
      this.problemas.push(`heredoc sin terminar (${this.pendientes.map((p) => p.delimitador).join(', ')})`);
      this.pendientes = [];
    }
    return { fuente: this.src.slice(inicio, this.pos), tuberias, problemas: this.problemas };
  }

  private conector(): Conector | undefined {
    this.saltarBlancos();
    const dos = this.src.slice(this.pos, this.pos + 2);
    if (dos === '&&' || dos === '||') {
      this.pos += 2;
      return dos;
    }
    const c = this.src[this.pos];
    if (c === ';') {
      this.pos++;
      return ';';
    }
    if (c === '&') {
      this.pos++;
      return '&';
    }
    if (c === '\n') {
      this.pos++;
      this.consumirHeredocs();
      return '\n';
    }
    return undefined;
  }

  private tuberia(cierre: ')' | null, previo: Conector | undefined): Tuberia {
    const etapas: Nodo[] = [];
    for (;;) {
      this.saltarBlancos();
      const nodo = this.nodo(cierre, previo, etapas.length > 0);
      if (!nodo) break;
      etapas.push(nodo);
      this.saltarBlancos();
      const dos = this.src.slice(this.pos, this.pos + 2);
      if (dos === '||') break;
      if (dos === '|&') {
        this.pos += 2;
        continue;
      }
      if (this.src[this.pos] === '|') {
        this.pos++;
        // un salto de línea tras `|` continúa la tubería
        this.saltarBlancosYComentarios(true);
        continue;
      }
      break;
    }
    // Asignaciones en tuberías corren en subshell: su valor no es confiable.
    if (etapas.length > 1) {
      for (const etapa of etapas) {
        if (etapa.tipo === 'simple' && etapa.palabras.length === 0) {
          for (const a of etapa.asignaciones) this.alcance.set(a.nombre, null);
        }
      }
    }
    return { etapas };
  }

  private nodo(cierre: ')' | null, previo: Conector | undefined, enTuberia: boolean): Nodo | null {
    const c = this.src[this.pos];
    if (c === undefined || this.pos >= this.fin) return null;
    if (c === ')' || c === '\n' || c === ';' || c === '|' || (c === '&' && this.src[this.pos + 1] !== '>')) return null;
    if (c === '(' && this.src[this.pos + 1] === '(') {
      // aritmética ((...)): no tiene efectos de archivo; se lee como palabra dinámica
      const finArit = this.buscarCierre(this.pos + 2, '(', ')');
      const texto = this.src.slice(this.pos, finArit + 1);
      this.pos = finArit + 2;
      return {
        tipo: 'simple',
        asignaciones: [],
        palabras: [palabraDinamica(texto)],
        redirecciones: [],
        sustituciones: [],
      };
    }
    if (c === '(') {
      this.pos++;
      if (this.profundidad + 1 > this.opciones.profundidadMax) {
        this.problemas.push('anidamiento demasiado profundo');
        this.pos = this.buscarCierre(this.pos, '(', ')') + 1;
        return { tipo: 'grupo', cuerpo: { fuente: '', tuberias: [], problemas: ['anidamiento demasiado profundo'] }, redirecciones: [] };
      }
      const hijo = new Lector(this.src, this.pos, this.fin, this.opciones, new Map(this.alcance), this.profundidad + 1);
      const cuerpo = hijo.programa(')');
      this.pos = hijo.pos;
      if (this.src[this.pos] === ')') this.pos++;
      else this.problemas.push('subshell sin cerrar');
      const grupo: Grupo = { tipo: 'grupo', cuerpo, redirecciones: [] };
      this.leerRedireccionesFinales(grupo.redirecciones);
      return grupo;
    }
    return this.comandoSimple(cierre, previo, enTuberia);
  }

  private comandoSimple(cierre: ')' | null, previo: Conector | undefined, enTuberia: boolean): ComandoCrudo | null {
    const cmd: ComandoCrudo = { tipo: 'simple', asignaciones: [], palabras: [], redirecciones: [], sustituciones: [] };
    for (;;) {
      this.saltarBlancos();
      if (this.pos >= this.fin) break;
      const c = this.src[this.pos];
      if (c === '\n' || c === ';' || c === '|' || c === ')' || (c === '&' && this.src[this.pos + 1] !== '>')) break;
      if (c === '(' && !(this.src[this.pos - 1] === '<' || this.src[this.pos - 1] === '>')) {
                if (cmd.palabras.length === 1 && this.src[this.pos + 1] === ')') {
          // `f() { ...; }`: se descarta el nombre y se lee el cuerpo como comandos
          cmd.palabras = [];
          this.pos += 2;
          continue;
        }
        this.problemas.push(`paréntesis inesperado en la posición ${this.pos}`);
        this.pos++;
        continue;
      }
      if (c === '#' && (this.pos === 0 || /\s/.test(this.src[this.pos - 1]))) {
        this.saltarComentario();
        continue;
      }
      const redir = this.intentarRedireccion(cmd.sustituciones);
      if (redir) {
        cmd.redirecciones.push(redir);
        continue;
      }
      if ((c === '<' || c === '>') && this.src[this.pos + 1] === '(') {
        // sustitución de proceso <(...) / >(...)
        this.pos++;
        cmd.palabras.push(this.palabra(cmd.sustituciones));
        continue;
      }
      const palabra = this.palabra(cmd.sustituciones);
      if (!palabra.texto && !palabra.conComillas && !palabra.dinamica) {
        this.problemas.push(`carácter inesperado '${this.src[this.pos]}' en la posición ${this.pos}`);
        this.pos++;
        continue;
      }
      const asignacion = cmd.palabras.length === 0 ? comoAsignacion(palabra, this.textoCrudoUltimaPalabra) : null;
      if (asignacion) cmd.asignaciones.push(asignacion);
      else cmd.palabras.push(palabra);
    }
    if (!cmd.palabras.length && !cmd.asignaciones.length && !cmd.redirecciones.length) return null;
    // Sólo asignaciones: actualizan el alcance (`x=rm; $x -rf src`).
    if (!cmd.palabras.length) {
      const confiable = !enTuberia && previo !== '||' && previo !== '&';
      for (const a of cmd.asignaciones) {
        this.alcance.set(a.nombre, confiable && !a.valor.dinamica ? a.valor.texto : null);
      }
    } else if (cmd.palabras[0]?.texto === 'export' || cmd.palabras[0]?.texto === 'readonly' || cmd.palabras[0]?.texto === 'declare' || cmd.palabras[0]?.texto === 'local') {
      for (const p of cmd.palabras.slice(1)) {
        const igual = p.texto.indexOf('=');
        if (igual > 0 && NOMBRE_VAR.test(p.texto.slice(0, igual))) {
          this.alcance.set(p.texto.slice(0, igual), p.dinamica ? null : p.texto.slice(igual + 1));
        }
      }
    } else if (cmd.palabras[0]?.texto === 'read' || cmd.palabras[0]?.texto === 'unset') {
      for (const p of cmd.palabras.slice(1)) if (NOMBRE_VAR.test(p.texto)) this.alcance.set(p.texto, null);
    }
    void cierre;
    return cmd;
  }

  private textoCrudoUltimaPalabra = '';

  /** Lee una palabra completa, quitando comillas y resolviendo lo que se pueda. */
  private palabra(sustituciones: Programa[]): Palabra {
    const inicio = this.pos;
    const p: Palabra = { texto: '', dinamica: false, glob: false, variables: [], conComillas: false, decodificada: false };
    while (this.pos < this.fin) {
      const c = this.src[this.pos];
      if (CORTES.has(c)) {
        // `<(` / `>(` dentro de una palabra sólo al principio (ya manejado)
        if (c === '(' && this.pos === inicio) {
          this.leerSustitucion(p, sustituciones, this.pos);
          continue;
        }
        break;
      }
      if (c === '\\') {
        const sig = this.src[this.pos + 1];
        if (sig === '\n') {
          this.pos += 2;
          continue;
        }
        // `C:\Users\...`, `.\scripts\x.py`: en Windows la barra es parte de
        // la ruta. No la colapsamos como haría un shell POSIX.
        if (ES_WINDOWS && sig !== undefined && /[A-Za-z0-9._~:/\\-]/.test(sig)) {
          p.texto += c;
          this.pos++;
          continue;
        }
        if (sig !== undefined) p.texto += sig;
        this.pos += 2;
        continue;
      }
      if (c === "'") {
        p.conComillas = true;
        const cierre = this.src.indexOf("'", this.pos + 1);
        if (cierre < 0 || cierre >= this.fin) {
          this.problemas.push('comilla simple sin cerrar');
          p.texto += this.src.slice(this.pos + 1, this.fin);
          this.pos = this.fin;
          break;
        }
        p.texto += this.src.slice(this.pos + 1, cierre);
        this.pos = cierre + 1;
        continue;
      }
      if (c === '"') {
        p.conComillas = true;
        this.pos++;
        this.leerDobles(p, sustituciones);
        continue;
      }
      if (c === '$') {
        this.leerDolar(p, sustituciones, false);
        continue;
      }
      if (c === '`') {
        this.leerBacktick(p, sustituciones);
        continue;
      }
      if (c === '*' || c === '?' || c === '[') p.glob = true;
      if (c === '{' && /[,.]/.test(this.src.slice(this.pos, this.src.indexOf('}', this.pos) + 1))) p.glob = true;
      p.texto += c;
      this.pos++;
    }
    this.textoCrudoUltimaPalabra = this.src.slice(inicio, this.pos);
    return p;
  }

  private leerDobles(p: Palabra, sustituciones: Programa[]): void {
    while (this.pos < this.fin) {
      const c = this.src[this.pos];
      if (c === '"') {
        this.pos++;
        return;
      }
      if (c === '\\') {
        const sig = this.src[this.pos + 1];
        if (sig === '\n') {
          this.pos += 2;
          continue;
        }
        if (sig === '$' || sig === '`' || sig === '"' || sig === '\\') {
          p.texto += sig;
          this.pos += 2;
          continue;
        }
        p.texto += c;
        this.pos++;
        continue;
      }
      if (c === '$') {
        this.leerDolar(p, sustituciones, true);
        continue;
      }
      if (c === '`') {
        this.leerBacktick(p, sustituciones);
        continue;
      }
      p.texto += c;
      this.pos++;
    }
    this.problemas.push('comilla doble sin cerrar');
  }

  private leerDolar(p: Palabra, sustituciones: Programa[], enDobles: boolean): void {
    const sig = this.src[this.pos + 1];
    if (sig === "'" && !enDobles) {
      // ANSI-C $'...'
      p.conComillas = true;
      let i = this.pos + 2;
      while (i < this.fin && this.src[i] !== "'") {
        if (this.src[i] === '\\') {
          const esc = leerEscapeAnsi(this.src, i + 1, this.fin);
          p.texto += esc.texto;
          i = esc.siguiente;
          continue;
        }
        p.texto += this.src[i];
        i++;
      }
      if (i >= this.fin) this.problemas.push("comilla $'...' sin cerrar");
      this.pos = i + 1;
      return;
    }
    if (sig === '"' && !enDobles) {
      // $"..." (traducción de locale): como comillas dobles
      this.pos += 2;
      p.conComillas = true;
      this.leerDobles(p, sustituciones);
      return;
    }
    if (sig === '(' && this.src[this.pos + 2] === '(') {
      const fin = this.buscarCierre(this.pos + 3, '(', ')');
      p.texto += this.src.slice(this.pos, fin + 2);
      p.dinamica = true;
      this.pos = fin + 2;
      return;
    }
    if (sig === '(') {
      this.leerSustitucion(p, sustituciones, this.pos + 1);
      return;
    }
    if (sig === '{') {
      const fin = this.buscarCierre(this.pos + 2, '{', '}');
      const dentro = this.src.slice(this.pos + 2, fin);
      this.pos = fin + 1;
      if (NOMBRE_VAR.test(dentro)) this.resolverVariable(p, dentro);
      else {
        p.texto += '${' + dentro + '}';
        p.dinamica = true;
        p.variables.push(dentro.match(/^[#!]?([A-Za-z_][A-Za-z0-9_]*)/)?.[1] ?? dentro);
      }
      return;
    }
    const nombre = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.src.slice(this.pos + 1, Math.min(this.fin, this.pos + 257)))?.[0];
    if (nombre) {
      this.pos += 1 + nombre.length;
      this.resolverVariable(p, nombre);
      return;
    }
    if (sig !== undefined && /[0-9@*#?$!-]/.test(sig)) {
      p.texto += '$' + sig;
      p.dinamica = true;
      p.variables.push(sig);
      this.pos += 2;
      return;
    }
    p.texto += '$';
    this.pos++;
  }

  private resolverVariable(p: Palabra, nombre: string): void {
    const valor = this.alcance.get(nombre);
    if (typeof valor === 'string') {
      p.texto += valor;
      return;
    }
    p.texto += '$' + nombre;
    p.dinamica = true;
    p.variables.push(nombre);
  }

  /** `abre` apunta al `(` de `$(`, `<(` o `>(`. */
  private leerSustitucion(p: Palabra, sustituciones: Programa[], abre: number): void {
    const textoCat = /^\(cat\s+<<-?\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\1\s*\)/.exec(this.src.slice(abre, this.fin));
    if (textoCat) {
      // Idea de claude-warden: `$(cat <<EOF ... EOF)` es texto, no un programa.
      p.texto += textoCat[2];
      this.pos = abre + textoCat[0].length;
      return;
    }
    if (this.profundidad + 1 > this.opciones.profundidadMax) {
      this.problemas.push('anidamiento demasiado profundo');
      this.pos = this.buscarCierre(abre + 1, '(', ')') + 1;
      p.dinamica = true;
      return;
    }
    const hijo = new Lector(this.src, abre + 1, this.fin, this.opciones, new Map(this.alcance), this.profundidad + 1);
    const programa = hijo.programa(')');
    this.pos = hijo.pos;
    if (this.src[this.pos] === ')') this.pos++;
    else this.problemas.push('sustitución $( ) sin cerrar');
    sustituciones.push(programa);
    const literal = evaluarSustitucionLiteral(programa);
    if (literal !== null) {
      p.texto += literal;
      p.decodificada = true;
      return;
    }
    p.texto += '$(' + programa.fuente + ')';
    p.dinamica = true;
  }

  private leerBacktick(p: Palabra, sustituciones: Programa[]): void {
    let i = this.pos + 1;
    let interior = '';
    while (i < this.fin && this.src[i] !== '`') {
      if (this.src[i] === '\\' && i + 1 < this.fin) {
        interior += this.src[i + 1];
        i += 2;
        continue;
      }
      interior += this.src[i];
      i++;
    }
    if (i >= this.fin) this.problemas.push('backtick sin cerrar');
    this.pos = i + 1;
    if (this.profundidad + 1 > this.opciones.profundidadMax) {
      this.problemas.push('anidamiento demasiado profundo');
      p.dinamica = true;
      return;
    }
    const programa = leerPrograma(interior, this.opciones, new Map(this.alcance), this.profundidad + 1);
    sustituciones.push(programa);
    const literal = evaluarSustitucionLiteral(programa);
    if (literal !== null) {
      p.texto += literal;
      p.decodificada = true;
      return;
    }
    p.texto += '`' + interior + '`';
    p.dinamica = true;
  }

  private intentarRedireccion(sustituciones: Programa[]): Redireccion | null {
    const m = /^(\d{0,2})(&>>|&>|>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.exec(this.src.slice(this.pos, Math.min(this.fin, this.pos + 8)));
    if (!m) return null;
    // `<(` y `>(` son sustitución de proceso, no redirección
    const despues = this.src[this.pos + m[0].length];
    if ((m[2] === '<' || m[2] === '>') && despues === '(') return null;
    this.pos += m[0].length;
    this.saltarBlancos();
    const operador = m[2] as OperadorRedireccion;
    const destino = this.palabra(sustituciones);
    const redir: Redireccion = { operador, destino };
    if (m[1]) redir.fd = Number(m[1]);
    if (operador === '<<' || operador === '<<-') {
      this.pendientes.push({ redireccion: redir, delimitador: destino.texto, quitarTabs: operador === '<<-' });
    } else if (operador === '<<<') {
      redir.cuerpo = destino.texto;
    }
    return redir;
  }

  private leerRedireccionesFinales(destino: Redireccion[]): void {
    for (;;) {
      this.saltarBlancos();
      const r = this.intentarRedireccion([]);
      if (!r) return;
      destino.push(r);
    }
  }

  private consumirHeredocs(): void {
    for (const pendiente of this.pendientes) {
      const lineas: string[] = [];
      let cerrado = false;
      while (this.pos < this.fin) {
        let finLinea = this.src.indexOf('\n', this.pos);
        if (finLinea < 0 || finLinea > this.fin) finLinea = this.fin;
        let linea = this.src.slice(this.pos, finLinea);
        this.pos = Math.min(finLinea + 1, this.fin);
        if (pendiente.quitarTabs) linea = linea.replace(/^\t+/, '');
        if (linea === pendiente.delimitador) {
          cerrado = true;
          break;
        }
        lineas.push(linea);
      }
      pendiente.redireccion.cuerpo = lineas.join('\n');
      if (!cerrado) this.problemas.push(`heredoc '${pendiente.delimitador}' sin terminar`);
    }
    this.pendientes = [];
  }

  /** Índice del cierre que balancea, respetando comillas. Devuelve fin-1 si no hay. */
  private buscarCierre(desde: number, abre: string, cierra: string): number {
    let nivel = 1;
    let i = desde;
    while (i < this.fin) {
      const c = this.src[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === "'") {
        const fin = this.src.indexOf("'", i + 1);
        i = fin < 0 ? this.fin : fin + 1;
        continue;
      }
      if (c === '"') {
        i++;
        while (i < this.fin && this.src[i] !== '"') i += this.src[i] === '\\' ? 2 : 1;
        i++;
        continue;
      }
      if (c === abre) nivel++;
      else if (c === cierra) {
        nivel--;
        if (nivel === 0) return i;
      }
      i++;
    }
    this.problemas.push(`'${abre}' sin cerrar`);
    return this.fin - 1;
  }

  private saltarBlancos(): void {
    while (this.pos < this.fin) {
      const c = this.src[this.pos];
      if (c === ' ' || c === '\t' || c === '\r') this.pos++;
      else if (c === '\\' && this.src[this.pos + 1] === '\n') this.pos += 2;
      else break;
    }
  }

  private saltarBlancosYComentarios(tambienSaltos = false): void {
    for (;;) {
      this.saltarBlancos();
      const c = this.src[this.pos];
      if (c === '#') {
        this.saltarComentario();
        continue;
      }
      if (tambienSaltos && c === '\n') {
        this.pos++;
        this.consumirHeredocs();
        continue;
      }
      return;
    }
  }

  private saltarComentario(): void {
    const fin = this.src.indexOf('\n', this.pos);
    this.pos = fin < 0 || fin > this.fin ? this.fin : fin;
  }
}

function comoAsignacion(palabra: Palabra, crudo: string): { nombre: string; valor: Palabra } | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(crudo);
  if (!m) return null;
  const igual = palabra.texto.indexOf('=');
  if (igual < 0) return null;
  const valorTexto = palabra.texto.slice(igual + 1).replace(/^=/, '');
  return {
    nombre: m[1],
    valor: { ...palabra, texto: valorTexto },
  };
}

function palabraDinamica(texto: string): Palabra {
  return { texto, dinamica: true, glob: false, variables: [], conComillas: false, decodificada: false };
}
