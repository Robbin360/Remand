/**
 * Tipos del lector: la forma en que Remand ve una línea de shell antes de
 * decidir nada. El lector no juzga; sólo separa, desenvuelve y marca lo que
 * no puede saberse sin ejecutar (palabras dinámicas, problemas de parseo).
 */

/** Una palabra de shell ya sin comillas. */
export interface Palabra {
  /** Texto literal resultante. Las expansiones no resueltas quedan como `$NOMBRE`. */
  texto: string;
  /** Contiene algo que sólo se conoce al ejecutar ($VAR sin valor, $(...), `...`, $((...))). */
  dinamica: boolean;
  /** Tiene comodines sin comillas (*, ?, [..]). */
  glob: boolean;
  /** Variables sin resolver que aparecen en la palabra. */
  variables: string[];
  /** Hubo comillas en algún tramo (afecta si `x=y` es asignación, etc.). */
  conComillas: boolean;
  /** Parte del texto salió de decodificar un literal (p. ej. `$(echo ... | base64 -d)`). */
  decodificada: boolean;
}

export type OperadorRedireccion = '>' | '>>' | '>|' | '<' | '<>' | '&>' | '&>>' | '>&' | '<&' | '<<' | '<<-' | '<<<';

export interface Redireccion {
  fd?: number;
  operador: OperadorRedireccion;
  /** Destino (archivo, fd duplicado o delimitador del heredoc). */
  destino: Palabra;
  /** Cuerpo de un heredoc (<<, <<-) o el texto de un here-string (<<<). */
  cuerpo?: string;
}

/** Comando simple tal como aparece en la línea (antes de quitar envoltorios). */
export interface ComandoCrudo {
  tipo: 'simple';
  asignaciones: Array<{ nombre: string; valor: Palabra }>;
  palabras: Palabra[];
  redirecciones: Redireccion[];
  /** Programas dentro de $(...), `...`, <(...) que aparecen en sus palabras. */
  sustituciones: Programa[];
}

/** `( ... )` o `{ ...; }`: un grupo que corre una lista de comandos. */
export interface Grupo {
  tipo: 'grupo';
  cuerpo: Programa;
  redirecciones: Redireccion[];
}

export type Nodo = ComandoCrudo | Grupo;

export type Conector = '&&' | '||' | ';' | '&' | '\n';

export interface Tuberia {
  /** Etapas unidas por `|` o `|&`. */
  etapas: Nodo[];
  /** Conector que sigue a esta tubería (o undefined al final). */
  siguiente?: Conector;
}

export interface Programa {
  fuente: string;
  tuberias: Tuberia[];
  /** Problemas de parseo. Si hay alguno, el motor trata el programa como opaco. */
  problemas: string[];
}

export type Lenguaje = 'python' | 'node' | 'ruby' | 'perl' | 'php' | 'powershell' | 'deno';

/** Un comando ya desenvuelto: el programa que de verdad corre y sus argumentos. */
export interface Invocacion {
  /** Nombre normalizado (basename, minúsculas, sin `.exe`). '' si no hay comando. */
  programa: string;
  /** Primera palabra después de quitar envoltorios, tal como vino. */
  nombreOriginal: Palabra | null;
  args: Palabra[];
  /** Envoltorios quitados, en orden (sudo, env, timeout, nohup...). */
  envoltorios: string[];
  asignaciones: Array<{ nombre: string; valor: Palabra }>;
  redirecciones: Redireccion[];
  /** El nombre del programa no es literal (p. ej. `$x -rf src`). */
  nombreDinamico: boolean;
  /** Corre código en línea de un intérprete (`python -c`, `node -e`...). */
  codigo?: { lenguaje: Lenguaje; fuente: string; dinamico: boolean };
  /** Corre un archivo con un intérprete (`python a.py`, `bash x.sh`, `./x`). */
  script?: Palabra;
  /** Programa de shell anidado (`sh -c`, `eval`, `bash <<EOF`). */
  anidado?: Programa;
  /** Recibe argumentos por stdin (xargs) y por lo tanto no se conocen. */
  argsDesdeStdin: boolean;
}

/** Una invocación ubicada en su contexto (tubería y profundidad). */
export interface NodoInvocacion {
  invocacion: Invocacion;
  /** Otras invocaciones de la misma tubería, en orden. */
  tuberia: Invocacion[];
  posicion: number;
  profundidad: number;
  /** Cómo se llegó aquí: 'linea', 'sh -c', 'sustitucion', 'grupo', 'eval', 'heredoc'. */
  via: string;
}
