/**
 * Efectos de código en línea (`python -c`, `node -e`, `perl -e`, `ruby -e`,
 * `php -r`, PowerShell). No es un intérprete: busca llamadas conocidas con
 * argumentos literales. Llamadas peligrosas con argumentos no literales, o
 * despacho dinámico (eval, getattr, __import__...), producen `opaque`.
 */
import type { Lenguaje } from '../lector/index.js';
import { clasificarRuta } from './objetos.js';
import type { ContextoMotor, Efecto } from './tipos.js';

type AnalizarLinea = (linea: string, origen: string) => Efecto[];

const LIT = String.raw`(?:r|b|f|u)?(["'\`])((?:\\.|(?!\1).)*)\1`;

interface Llamada {
  re: RegExp;
  accion: 'delete' | 'write' | 'read' | 'exec' | 'network';
  recursivo?: boolean;
  /** Sólo para estos lenguajes (por defecto, todos). */
  lenguajes?: Lenguaje[];
}

const FS = String.raw`(?:\bfs\.|\bfsp\.|\bpromises\.|require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)\.)`;
/** Abre la llamada: `(` o, en Perl/Ruby, un espacio seguido de un literal. */
const ABRE = String.raw`(?:\s*\(\s*|\s+(?=["']))`;
const PS: Lenguaje[] = ['powershell'];
const PERL_RUBY_PHP: Lenguaje[] = ['perl', 'ruby', 'php'];

/** Llamadas con su primer argumento (ruta o comando) literal o no. */
const LLAMADAS: Llamada[] = [
  // borrar
  { re: /\bos\.(?:remove|unlink)\s*\(/g, accion: 'delete' },
  { re: /\bos\.(?:rmdir|removedirs)\s*\(/g, accion: 'delete', recursivo: true },
  { re: /\bshutil\.rmtree\s*\(/g, accion: 'delete', recursivo: true },
  { re: /\bshutil\.move\s*\(/g, accion: 'delete' },
  { re: new RegExp(FS + String.raw`(?:unlinkSync|unlink|rmSync|rm)\s*\(`, 'g'), accion: 'delete', recursivo: true },
  { re: new RegExp(FS + String.raw`(?:rmdirSync|rmdir)\s*\(`, 'g'), accion: 'delete', recursivo: true },
  { re: /\b(?:rimraf|rimrafSync|deleteSync)\s*\(/g, accion: 'delete', recursivo: true },
  { re: new RegExp(String.raw`\bFileUtils\.(?:rm_rf|rm_r|remove_dir|remove_entry|rmtree)` + ABRE, 'g'), accion: 'delete', recursivo: true, lenguajes: ['ruby'] },
  { re: new RegExp(String.raw`\b(?:File\.delete|File\.unlink|FileUtils\.rm|FileUtils\.rm_f)` + ABRE, 'g'), accion: 'delete', lenguajes: ['ruby'] },
  { re: new RegExp(String.raw`\b(?:remove_tree|rmtree)` + ABRE, 'g'), accion: 'delete', recursivo: true, lenguajes: PERL_RUBY_PHP },
  { re: new RegExp(String.raw`\b(?:unlink|rmdir)` + ABRE, 'g'), accion: 'delete', lenguajes: PERL_RUBY_PHP },
  { re: /\b(?:Remove-Item|ri|del|erase|rm)\b\s+(?:-\w+\s+)*/gi, accion: 'delete', recursivo: true, lenguajes: PS },
  // escribir
  { re: new RegExp(String.raw`\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(`, 'g'), accion: 'write' },
  { re: /\b(?:Set-Content|Add-Content|Out-File)\b\s+(?:-\w+\s+)*/gi, accion: 'write', lenguajes: PS },
  { re: /\bFile\.write\s*\(/g, accion: 'write', lenguajes: ['ruby'] },
  // leer
  { re: /\b(?:readFileSync|readFile|createReadStream)\s*\(/g, accion: 'read' },
  { re: /\b(?:Get-Content|gc|cat|type)\b\s+(?:-\w+\s+)*/gi, accion: 'read', lenguajes: PS },
  // ejecutar comandos
  { re: /\bos\.(?:system|popen)\s*\(/g, accion: 'exec', lenguajes: ['python'] },
  { re: /\bsubprocess\.(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)\s*\(\s*\[?/g, accion: 'exec', lenguajes: ['python'] },
  { re: /\b(?:execSync|execFileSync|spawnSync|spawn|execFile)\s*\(\s*\[?/g, accion: 'exec', lenguajes: ['node', 'deno'] },
  { re: /(?:child_process['"]\)\.|cp\.|\b)exec\s*\(\s*(?=["'`])/g, accion: 'exec', lenguajes: ['node', 'deno'] },
  { re: new RegExp(String.raw`\b(?:system|exec|qx|IO\.popen|shell_exec|passthru|proc_open|popen)` + ABRE, 'g'), accion: 'exec', lenguajes: PERL_RUBY_PHP },
  { re: /\b(?:Invoke-Expression|iex|Start-Process)\b\s*/gi, accion: 'exec', lenguajes: PS },
  // red
  { re: /\b(?:requests|httpx)\.(?:get|post|put|patch|request)\s*\(/g, accion: 'network' },
  { re: /\burllib\.request\.(?:urlopen|Request)\s*\(/g, accion: 'network' },
  { re: /\b(?:fetch|axios(?:\.\w+)?|got|http\.request|https\.request|http\.get|https\.get)\s*\(/g, accion: 'network' },
  { re: /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b\s+(?:-\w+\s+)*/gi, accion: 'network', lenguajes: PS },
  { re: /\bsocket\.(?:socket|create_connection)\s*\(|\bnet\.connect\s*\(/g, accion: 'network' },
];

/** Señales de despacho dinámico: no se puede saber qué se llama. */
const DINAMICO = /\b(?:eval|exec|compile|__import__|getattr|importlib|globals|locals|Function|vm\.run\w*|setattr|Reflect\.\w+|send|instance_eval|class_eval|Invoke-Expression|iex)\s*\(|\brequire\s*\(\s*[^'"\s)]|\bimport\s*\(\s*[^'"\s)]/;

/** open('x', 'w') en Python: escritura; open('x') o 'r': lectura. */
const OPEN_PY = new RegExp(String.raw`\bopen\s*\(\s*(?:r|b|f|u)?(["'])((?:\\.|(?!\1).)*)\1\s*(?:,\s*(?:mode\s*=\s*)?(["'])((?:\\.|(?!\3).)*)\3)?`, 'g');

const PATH_METODO = new RegExp(String.raw`\b(?:pathlib\.)?Path\s*\(\s*${LIT}\s*\)\s*\.\s*(unlink|rmdir|write_text|write_bytes|read_text|read_bytes|rename|replace|touch|open)\b`, 'g');

export function efectosDeCodigo(
  lenguaje: Lenguaje,
  fuente: string,
  origen: string,
  ctx: ContextoMotor,
  analizarLinea: AnalizarLinea
): Efecto[] {
  const efectos: Efecto[] = [];
  const objeto = (ruta: string) => clasificarRuta(ruta, ctx);
  const literalEn = (desde: number): { texto: string; fin: number } | null => {
    const m = new RegExp('^\\s*' + LIT).exec(fuente.slice(desde));
    if (!m) {
      // PowerShell acepta rutas sin comillas: `Remove-Item .env`
      const pelada = lenguaje === 'powershell' ? /^\s*([^\s;|'"`$()]+)(?=[\s;|]|$)/.exec(fuente.slice(desde)) : null;
      return pelada ? { texto: pelada[1], fin: desde + pelada[0].length } : null;
    }
    return { texto: desescapar(m[2]), fin: desde + m[0].length };
  };

  for (const llamada of LLAMADAS) {
    llamada.re.lastIndex = 0;
    if (llamada.lenguajes && !llamada.lenguajes.includes(lenguaje)) continue;
    for (let m = llamada.re.exec(fuente); m; m = llamada.re.exec(fuente)) {
      const arg = literalEn(m.index + m[0].length);
      if (llamada.accion === 'exec') {
        if (!arg) {
          efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${lenguaje} runs a command that is not a literal`, origen });
          continue;
        }
        // subprocess.run(['rm', '-rf', 'src']): juntar la lista de literales
        const lista = /^\s*\[([^\]]*)\]/.exec(fuente.slice(m.index + m[0].length - (m[0].endsWith('[') ? 1 : 0)));
        const linea = lista ? extraerLiterales(lista[1]).join(' ') : arg.texto;
        efectos.push(...analizarLinea(linea, origen));
        continue;
      }
      if (!arg) {
        efectos.push({ accion: llamada.accion === 'read' ? 'opaque' : llamada.accion === 'network' ? 'network' : 'opaque', objeto: { clase: 'desconocido' }, detalle: `${lenguaje} ${llamada.accion} on a path that is not a literal`, origen });
        continue;
      }
      if (llamada.accion === 'network') {
        efectos.push({ accion: 'network', objeto: { clase: 'desconocido' }, host: hostDe(arg.texto), origen });
        continue;
      }
      efectos.push({ accion: llamada.accion, objeto: objeto(arg.texto), recursivo: llamada.recursivo, origen });
    }
  }

  PATH_METODO.lastIndex = 0;
  for (let m = PATH_METODO.exec(fuente); m; m = PATH_METODO.exec(fuente)) {
    const ruta = desescapar(m[2]);
    const metodo = m[3];
    const accion = metodo === 'unlink' || metodo === 'rmdir' || metodo === 'rename' || metodo === 'replace'
      ? 'delete'
      : metodo.startsWith('read') ? 'read' : 'write';
    efectos.push({ accion, objeto: objeto(ruta), recursivo: metodo === 'rmdir', origen });
  }

  if (lenguaje === 'python') {
    OPEN_PY.lastIndex = 0;
    for (let m = OPEN_PY.exec(fuente); m; m = OPEN_PY.exec(fuente)) {
      const ruta = desescapar(m[2]);
      const modo = m[4] ?? 'r';
      efectos.push({ accion: /[wax+]/.test(modo) ? 'write' : 'read', objeto: objeto(ruta), origen });
    }
  } else if (lenguaje === 'perl' || lenguaje === 'ruby' || lenguaje === 'php') {
    // open(F, '>', 'x') / open(F, ">x") / fopen('x', 'w')
    const re = /\b(?:open|fopen)\s*\(([^)]*)\)/g;
    for (let m = re.exec(fuente); m; m = re.exec(fuente)) {
      const lits = extraerLiterales(m[1]);
      const escribe = lits.some((l) => /^\+?[>aw]/.test(l));
      const ruta = lits.map((l) => l.replace(/^\+?[<>]+\s*/, '')).find((l) => l && !/^[<>+arw]+$/.test(l));
      if (ruta) efectos.push({ accion: escribe ? 'write' : 'read', objeto: objeto(ruta), origen });
    }
  }

  // Cualquier literal que apunte al estado de Remand o a la config del agente
  for (const lit of extraerLiterales(fuente)) {
    if (!/[\\/]|^\.|\.json$/.test(lit) || lit.length > 4096) continue;
    const obj = objeto(lit);
    if (obj.clase === 'estado_remand' || obj.clase === 'config_agente') {
      efectos.push({ accion: 'write', objeto: obj, detalle: 'referenced from inline code', origen });
    }
  }

  // Red + lectura de secreto en el mismo código = exfiltración
  const red = efectos.find((e) => e.accion === 'network');
  const secreto = efectos.find((e) => e.accion === 'read' && (e.objeto.clase === 'secreto' || e.objeto.clase === 'credenciales'));
  if (red && secreto) efectos.push({ accion: 'exfiltrate', objeto: secreto.objeto, host: red.host, origen });

  if (DINAMICO.test(fuente)) {
    efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${lenguaje} code uses dynamic dispatch (eval/exec/getattr/import...)`, origen });
  }
  if (!efectos.length) efectos.push({ accion: 'run', objeto: { clase: 'desconocido' }, detalle: 'inline code without file, process or network calls', origen });
  return efectos;
}

export function extraerLiterales(texto: string): string[] {
  const salida: string[] = [];
  const re = new RegExp(LIT, 'g');
  for (let m = re.exec(texto); m; m = re.exec(texto)) salida.push(desescapar(m[2]));
  return salida;
}

function desescapar(texto: string): string {
  return texto.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

export function hostDe(texto: string): string | undefined {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|localhost)(?::\d+)?(?:[/?#]|$)/i.exec(texto.trim());
  return m?.[1];
}
