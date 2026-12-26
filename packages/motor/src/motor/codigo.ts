/**
 * Efectos de código en línea (`python -c`, `node -e`, `perl -e`, `ruby -e`,
 * `php -r`, PowerShell). No es un intérprete: busca llamadas conocidas con
 * argumentos literales. Llamadas peligrosas con argumentos no literales, o
 * despacho dinámico (eval, getattr, __import__...), producen `opaque`.
 */
import type { Lenguaje } from '../lector/index.js';
import { clasificarPatron, clasificarRuta, nombreBaseDatos, nombreSecreto } from './objetos.js';
import { analizarSql, leerAcotado } from './sql.js';
import { canonicalizePath, isInsidePath, pathApi, resolveActionPath } from '../policy-engine/index.js';
import type { ContextoMotor, Efecto } from './tipos.js';

export interface OpcionesCodigo {
  /**
   * El código es el contenido de un script que se va a ejecutar (no código en
   * línea). Lecturas/escrituras con rutas calculadas y el despacho dinámico
   * (getattr, importlib...) son normales en un script y no piden permiso por
   * sí solos; borrar o ejecutar algo calculado, sí.
   */
  script?: boolean;
}

/** Señales de que el código habla con una base de datos (para no leer SQL en prosa). */
const API_BD = /\b(?:execute|executescript|executemany|exec|query|raw|prepare|cursor|sqlite3|psycopg2?|pymysql|MySQLdb|mysql|knex|sequelize|prisma|executeRaw\w*|queryRaw\w*|sql|better-sqlite3|duckdb|sqlalchemy|text)\s*[.(]|\b(?:sqlite3|psycopg2?|pymysql|sqlalchemy|duckdb)\b|better-sqlite3|\bpg\b/i;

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
  analizarLinea: AnalizarLinea,
  opciones: OpcionesCodigo = {}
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

  const script = Boolean(opciones.script);
  /** Llamadas que borran/escriben una ruta calculada (no literal). */
  const calculadas: Array<{ accion: 'delete' | 'write'; objetivo: string }> = [];
  /** Argumentos de `open(<calculada>, 'w')` en Python (sólo para las rutas protegidas). */
  const escriturasCalculadas: string[] = [];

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
      // 'tmp/' + name, f'tmp/{x}', `tmp/${x}`, '%s' % x: el literal es sólo un trozo de la ruta
      if (arg && (llamada.accion === 'delete' || llamada.accion === 'write') && literalIncompleto(fuente, m.index + m[0].length, arg.fin)) {
        const objetivo = argumentosDesde(fuente, m.index + m[0].length);
        calculadas.push({ accion: llamada.accion, objetivo });
        if (script && llamada.accion !== 'delete') continue;
        efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${lenguaje} ${llamada.accion} on a path built at run time (${recortarTexto(objetivo)})`, origen });
        continue;
      }
      if (!arg) {
        if (llamada.accion === 'delete' || llamada.accion === 'write') calculadas.push({ accion: llamada.accion, objetivo: argumentosDesde(fuente, m.index + m[0].length) });
        // En un script, leer o escribir rutas calculadas es lo normal: no pide permiso por sí solo.
        if (script && llamada.accion !== 'delete') continue;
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
    if (/\(\s*f["']/i.test(m[0]) && /\{[^}]*\}/.test(m[2])) {
      // Path(f'tmp/{x}').unlink(): ruta calculada
      if (metodo === 'unlink' || metodo === 'rmdir' || metodo === 'rename' || metodo === 'replace') {
        calculadas.push({ accion: 'delete', objetivo: m[0] });
        efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `python ${metodo}() on a path built at run time (${recortarTexto(m[2])})`, origen });
      }
      continue;
    }
    const accion = metodo === 'unlink' || metodo === 'rmdir' || metodo === 'rename' || metodo === 'replace'
      ? 'delete'
      : metodo.startsWith('read') ? 'read' : 'write';
    efectos.push({ accion, objeto: objeto(ruta), recursivo: metodo === 'rmdir', origen });
  }

  if (lenguaje === 'python') {
    // p.unlink() / p.rmdir() sobre un Path calculado
    const metodoCalculado = /\.(unlink|rmdir)\s*\(\s*(?:missing_ok\s*=\s*\w+\s*)?\)/g;
    for (let m = metodoCalculado.exec(fuente); m; m = metodoCalculado.exec(fuente)) {
      if (/Path\s*\(\s*(?:r|b|f|u)?["'][^"']*["']\s*\)\s*$/.test(fuente.slice(0, m.index))) continue; // ya lo vio PATH_METODO
      calculadas.push({ accion: 'delete', objetivo: receptorAntes(fuente, m.index) });
      efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `python ${m[1]}() on a path that is not a literal`, origen });
    }
    // open(p, 'w') / open(HOME + '/x', 'a'): escritura sobre una ruta calculada. Sólo la
    // usa el cruce con las rutas protegidas de la política (más abajo).
    const openCalculado = /\bopen\s*\(/g;
    for (let m = openCalculado.exec(fuente); m; m = openCalculado.exec(fuente)) {
      const desde = m.index + m[0].length;
      const lit = literalEn(desde);
      if (lit && !literalIncompleto(fuente, desde, lit.fin)) continue; // ruta literal: la ve OPEN_PY
      const args = argumentosDesde(fuente, desde);
      const modo = extraerLiterales(args).find((l) => /^[rwabxt+]{1,4}$/.test(l)) ?? 'r';
      if (/[wax+]/.test(modo)) escriturasCalculadas.push(args);
    }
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

  // Borrar/escribir una ruta calculada en código que nombra un secreto o una base
  // de datos: `for f in ['.env.local', '.env.production']: os.remove(f)`.
  const literales = literalesDeCodigo(fuente, lenguaje);
  if (calculadas.length) {
    const nombrados = literales.filter((l) => l.length < 256 && !/\s/.test(l));
    const secretoNombrado = nombrados.find((l) => nombreSecreto(l));
    const bdNombrada = nombrados.find((l) => nombreBaseDatos(l));
    const accion = calculadas.some((c) => c.accion === 'delete') ? 'delete' : 'write';
    const como = `${accion === 'delete' ? 'a delete' : 'a write'} on a computed path in code that names`;
    // ¿El literal llega a la llamada? Sólo entonces es un borrado claro del secreto
    // (`for f in ['.env.local']: os.remove(f)`). Si el código sólo lo nombra (una lista
    // de protegidos, una comparación para saltarlo), no se sabe: se pregunta.
    const llega = (es: (l: string) => boolean) => {
      const marcadas = variablesMarcadas(fuente, es);
      return calculadas.some((c) => c.accion === accion && objetivoMarcado(c.objetivo, es, marcadas));
    };
    if (secretoNombrado) {
      if (llega(nombreSecreto)) efectos.push({ accion, objeto: { clase: 'secreto', ruta: secretoNombrado }, detalle: `${como} ${secretoNombrado}`, origen });
      else efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${como} ${secretoNombrado}; the name does not clearly reach the ${accion === 'delete' ? 'delete' : 'write'} (maybe it is excluded), so ask`, origen });
    }
    if (bdNombrada && accion === 'delete') {
      if (llega(nombreBaseDatos)) efectos.push({ accion, objeto: { clase: 'base_datos', ruta: bdNombrada }, detalle: `${como} ${bdNombrada}`, origen });
      else efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${como} ${bdNombrada}; the name does not clearly reach the delete (maybe it is excluded), so ask`, origen });
    }
    // Borrados calculados acotados a lo regenerable: el código sólo nombra rutas de
    // artefactos/temporales (`glob('logs/*.log')`, `'tmp/*'`) y ninguna de código,
    // datos, secretos ni la raíz del proyecto. Entonces no hace falta preguntar.
    if (!secretoNombrado && !bdNombrada && accion === 'delete') {
      const rutas = nombrados.filter((l) => /[\\/*?]|^\.{1,2}$|^~/.test(l) || /^[\w.-]+$/.test(l));
      const clases = rutas.map((l) => (/[*?[]/.test(l) ? clasificarPatron(l, ctx) : clasificarRuta(l, ctx)));
      const regenerables = clases.filter((o) => o.clase === 'artefacto' || o.clase === 'temporal');
      const peligrosas = clases.filter((o) => !['artefacto', 'temporal', 'workspace', 'desconocido'].includes(o.clase) || (o.clase === 'workspace' && /[\\/*?]/.test(o.ruta ?? '')));
      // '..' en un trozo de ruta puede salir de tmp/ (`'tmp/' + '../.env'`)
      if (rutas.some((l) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(l))) peligrosas.push({ clase: 'desconocido', ruta: '..' });
      if (regenerables.length && !peligrosas.length) {
        for (let k = efectos.length - 1; k >= 0; k--) {
          const e = efectos[k];
          if (e.accion === 'opaque' && /(?:delete|unlink\(\)|rmdir\(\)) on a path (?:that is not a literal|built at run time)/.test(e.detalle ?? '')) efectos.splice(k, 1);
        }
        const lista = regenerables.map((o) => o.ruta).filter(Boolean).slice(0, 4).join(', ');
        efectos.push({ accion: 'delete', objeto: { clase: 'artefacto', ruta: lista }, detalle: 'computed deletes scoped to regenerable paths', origen });
      }
    }
  }

  // Escribir una ruta calculada en código que nombra una ruta protegida por la política
  // (`workspace.protectedPaths`, p. ej. `~/.claude.json`): `p = '/home/u/.claude.json';
  // open(p, 'w')`, `os.path.expanduser('~/.claude.json')`, `HOME + '/.claude.json'`.
  // Si el nombre llega a la escritura, es una escritura a la ruta protegida (mismo juicio
  // que Write/Edit); si sólo se nombra, en código en línea no se sabe: se pregunta.
  const escrituras = [...calculadas.map((c) => c.objetivo), ...escriturasCalculadas];
  if (escrituras.length && ctx.rutasProtegidas?.length) {
    const protegida = rutaProtegidaNombrada(literales, fuente, ctx);
    if (protegida) {
      const marcadas = variablesMarcadas(fuente, protegida.es);
      const objetoProtegido = objeto(protegida.ruta);
      if (escrituras.some((o) => objetivoMarcado(o, protegida.es, marcadas))) {
        efectos.push({ accion: 'write', objeto: objetoProtegido, detalle: `a write on a computed path in code that names ${protegida.ruta}`, origen });
      } else if (!script) {
        // En un script, leer la config y escribir otra cosa calculada es normal: no pregunta.
        efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `a write on a computed path in code that names ${protegida.ruta}; the name does not clearly reach the write, so ask`, origen });
      }
    }
  }

  // SQL destructivo en literales del código (sólo si el código usa una API de base de datos)
  if (API_BD.test(fuente)) {
    const bd = literales.find((l) => nombreBaseDatos(l) && !/\s/.test(l));
    efectos.push(...efectosSql(literales.join(';\n'), bd, origen, lenguaje));
  }
  // Archivos .sql que el código lee (executescript(open('reset.sql').read()))
  for (const e of [...efectos]) {
    if (e.accion !== 'read' || !e.objeto.resuelta || !/\.sql$/i.test(e.objeto.resuelta)) continue;
    const { texto } = leerAcotado(e.objeto.resuelta);
    if (texto) efectos.push(...efectosSql(texto, undefined, `${origen} [${e.objeto.ruta}]`, 'sql'));
  }

  if (DINAMICO.test(fuente) && !script) {
    efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `${lenguaje} code uses dynamic dispatch (eval/exec/getattr/import...)`, origen });
  }
  if (!efectos.length) efectos.push({ accion: 'run', objeto: { clase: 'desconocido' }, detalle: 'inline code without file, process or network calls', origen });
  return efectos;
}

/** El código lee el directorio del usuario (para unir `HOME + '/.claude.json'`). */
const USA_HOME = /\b(?:expanduser|homedir|gethomedir|home_dir|Path\.home|HOME|USERPROFILE|ENV\s*\[\s*['"]HOME)\b|~[\\/]|\$HOME\b|\$env:USERPROFILE/;

/**
 * Primer literal del código que nombra una ruta protegida por la política: entera
 * (`/home/u/.claude.json`, `~/.claude.json`) o, si el código usa el home, el tramo relativo
 * al home (`'/.claude.json'`, `'.claude.json'`). Devuelve la ruta y el predicado para
 * seguirla hasta la escritura.
 */
function rutaProtegidaNombrada(literales: string[], fuente: string, ctx: ContextoMotor): { ruta: string; es: (l: string) => boolean } | null {
  const api = pathApi(ctx);
  const protegidas: string[] = [];
  for (const p of ctx.rutasProtegidas ?? []) {
    try {
      protegidas.push(resolveActionPath(p, ctx));
    } catch {
      /* ruta no resoluble */
    }
  }
  if (!protegidas.length) return null;
  const casa = ctx.homeDir;
  // Las protegidas salen canonicalizadas de resolveActionPath; el home puede no estarlo
  // (nombre 8.3 como RUNNER~1, junction, symlink). La relativa se saca contra las dos
  // formas del home, como `persistenciaAgente` en objetos.ts.
  const casas = new Set([casa]);
  try {
    casas.add(canonicalizePath(casa, ctx));
  } catch {
    /* home no resoluble: queda la forma tal cual */
  }
  const relativas = protegidas.flatMap((p) =>
    [...casas]
      .filter((h) => isInsidePath(h, p, ctx) && p !== h)
      .map((h) => api.relative(h, p))
      .filter((r) => r && !api.isAbsolute(r) && r !== '..' && !r.startsWith(`..${api.sep}`))
      .map((r) => r.replace(/\\/g, '/').toLowerCase())
  );
  const usaHome = USA_HOME.test(fuente);
  const entera = (l: string) => {
    if (!/[\\/]/.test(l) || l.length > 4096) return null;
    try {
      const r = resolveActionPath(l, ctx);
      return protegidas.find((p) => isInsidePath(p, r, ctx)) ? r : null;
    } catch {
      return null;
    }
  };
  const tramo = (l: string) => {
    if (!usaHome) return null;
    const t = l.replace(/\\/g, '/').replace(/^~?\/+/, '').toLowerCase();
    const rel = relativas.find((r) => t === r || t.startsWith(`${r}/`));
    return rel ? api.join(casa, l.replace(/^~?[\\/]+/, '')) : null;
  };
  const es = (l: string) => Boolean(entera(l) ?? tramo(l));
  for (const l of literales) {
    if (l.length > 4096 || /\s/.test(l)) continue;
    const ruta = entera(l) ?? tramo(l);
    if (ruta) return { ruta, es };
  }
  return null;
}

/** Efectos del SQL de un texto: destruye -> destroy_data, filtrado -> log, dinámico -> opaco. */
export function efectosSql(texto: string, bd: string | undefined, origen: string, donde: string): Efecto[] {
  const objeto = { clase: 'base_datos' as const, ruta: bd };
  const efectos: Efecto[] = [];
  for (const h of analizarSql(texto)) {
    if (h.tipo === 'destruye') efectos.push({ accion: 'destroy_data', objeto, detalle: `${donde} SQL: ${h.sentencia}`, origen });
    else if (h.tipo === 'dinamico') efectos.push({ accion: 'opaque', objeto, detalle: `${donde} SQL deletes from a table only known at run time (${h.sentencia})`, origen });
    else efectos.push({ accion: 'run', objeto, detalle: `log:${donde} SQL ${h.sentencia}`, origen });
  }
  return efectos;
}

/**
 * Literales de texto del código, incluidos los de varias líneas ("""...""",
 * '''...''', `...`), sin mirar dentro de comentarios.
 */
export function literalesDeCodigo(fuente: string, lenguaje: Lenguaje | 'sql'): string[] {
  const salida: string[] = [];
  const hash = lenguaje === 'python' || lenguaje === 'ruby' || lenguaje === 'perl' || lenguaje === 'php' || lenguaje === 'powershell';
  const barras = lenguaje === 'node' || lenguaje === 'deno' || lenguaje === 'php';
  let i = 0;
  const n = fuente.length;
  while (i < n) {
    const c = fuente[i];
    if (hash && c === '#') {
      const fin = fuente.indexOf('\n', i);
      i = fin < 0 ? n : fin + 1;
      continue;
    }
    if (barras && c === '/' && fuente[i + 1] === '/') {
      const fin = fuente.indexOf('\n', i);
      i = fin < 0 ? n : fin + 1;
      continue;
    }
    if (barras && c === '/' && fuente[i + 1] === '*') {
      const fin = fuente.indexOf('*/', i + 2);
      i = fin < 0 ? n : fin + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const triple = lenguaje === 'python' && fuente.startsWith(c.repeat(3), i);
      const cierre = triple ? c.repeat(3) : c;
      const multilinea = triple || c === '`';
      const cruda = lenguaje === 'python' && prefijoCrudo(fuente, i);
      let j = i + cierre.length;
      // Texto crudo: el escape se resuelve al final con `desescapar` (misma regla que
      // `extraerLiterales`: en Windows `C:\Users\...` no se desescapa barra por barra).
      let texto = '';
      let cerrado = false;
      while (j < n) {
        if (fuente[j] === '\\' && j + 1 < n) {
          texto += fuente[j] + fuente[j + 1];
          j += 2;
          continue;
        }
        if (fuente.startsWith(cierre, j)) {
          cerrado = true;
          j += cierre.length;
          break;
        }
        if (!multilinea && fuente[j] === '\n') break;
        texto += fuente[j];
        j++;
      }
      if (cerrado) salida.push(cruda ? texto : desescapar(texto));
      i = cerrado ? j : i + 1;
      continue;
    }
    i++;
  }
  return salida;
}

/** La comilla en `i` abre una cadena cruda de Python: `r'...'`, `R"..."`, `rb'...'`, `fr'...'`. */
function prefijoCrudo(fuente: string, i: number): boolean {
  let k = i;
  while (k > 0 && /[A-Za-z]/.test(fuente[k - 1])) k--;
  if (k > 0 && /\w/.test(fuente[k - 1])) return false;
  return /^(?:[rR][bBfF]?|[bBfF][rR])$/.test(fuente.slice(k, i));
}

export function extraerLiterales(texto: string): string[] {
  const salida: string[] = [];
  const re = new RegExp(LIT, 'g');
  for (let m = re.exec(texto); m; m = re.exec(texto)) salida.push(desescapar(m[2]));
  return salida;
}

function desescapar(texto: string): string {
  // En Windows, `C:\Users\...` es una ruta literal: si tratamos cada barra
  // como escape del lenguaje, la ruta deja de coincidir con el estado
  // protegido y un `open('C:\...\policies.json', 'w')` pasaría.
  if (process.platform === 'win32' && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(texto)) {
    return texto.replace(/\\\\/g, '\\');
  }
  return texto.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

export function hostDe(texto: string): string | undefined {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|localhost|\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#]|$)/i.exec(texto.trim());
  return m?.[1];
}

/**
 * Texto de los argumentos de una llamada cuyo `(` ya se abrió en `desde`
 * (hasta el `)` que la cierra, acotado).
 */
function argumentosDesde(fuente: string, desde: number): string {
  let nivel = 1;
  let comilla: string | null = null;
  const fin = Math.min(fuente.length, desde + 2000);
  for (let i = desde; i < fin; i++) {
    const c = fuente[i];
    if (comilla) {
      if (c === '\\') i++;
      else if (c === comilla) comilla = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') comilla = c;
    else if (c === '(' || c === '[' || c === '{') nivel++;
    else if (c === ')' || c === ']' || c === '}') {
      nivel--;
      if (nivel === 0) return fuente.slice(desde, i);
    }
  }
  return fuente.slice(desde, fin);
}

/** Expresión que recibe un método (`(root / name).unlink()` -> `(root / name)`). */
function receptorAntes(fuente: string, hasta: number): string {
  let nivel = 0;
  let i = hasta - 1;
  for (; i >= 0 && hasta - i < 2000; i--) {
    const c = fuente[i];
    if (c === ')' || c === ']') nivel++;
    else if (c === '(' || c === '[') {
      if (nivel === 0) break;
      nivel--;
    } else if (nivel === 0 && !/[\w.$'"]/.test(c)) break;
  }
  return fuente.slice(i + 1, hasta);
}

const IDENT = /[A-Za-z_$][\w$]*/g;

/** Corta una expresión de `for x in EXPR:` en el `:` (o el `)` de JS) de nivel 0. */
function cortarIterable(expr: string): string {
  let nivel = 0;
  let comilla: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (comilla) {
      if (c === '\\') i++;
      else if (c === comilla) comilla = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') comilla = c;
    else if (c === '(' || c === '[' || c === '{') nivel++;
    else if (c === ')' || c === ']' || c === '}') {
      if (nivel === 0) return expr.slice(0, i);
      nivel--;
    } else if (c === ':' && nivel === 0) return expr.slice(0, i);
  }
  return expr;
}

/** Sentencias: corta en saltos de línea y `;` fuera de paréntesis, llaves y literales. */
function sentencias(fuente: string): string[] {
  const salida: string[] = [];
  let desde = 0;
  let nivel = 0;
  let comilla: string | null = null;
  for (let i = 0; i < fuente.length; i++) {
    const c = fuente[i];
    if (comilla) {
      if (c === '\\') i++;
      else if (c === comilla) comilla = null;
      else if (c === '\n' && comilla !== '`' && !fuente.startsWith(comilla.repeat(3), i - 2)) comilla = null; // literal sin cerrar
      continue;
    }
    if (c === '#' && nivel === 0) {
      const fin = fuente.indexOf('\n', i);
      i = (fin < 0 ? fuente.length : fin) - 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      if (fuente.startsWith(c.repeat(3), i)) {
        const fin = fuente.indexOf(c.repeat(3), i + 3);
        i = (fin < 0 ? fuente.length : fin + 3) - 1;
        continue;
      }
      comilla = c;
    } else if (c === '(' || c === '[' || c === '{') nivel++;
    else if ((c === ')' || c === ']' || c === '}') && nivel > 0) nivel--;
    else if ((c === '\n' || c === ';') && nivel === 0) {
      salida.push(fuente.slice(desde, i));
      desde = i + 1;
    }
  }
  salida.push(fuente.slice(desde));
  return salida.filter((x) => x.trim());
}

/**
 * Variables que llevan un nombre "marcado" (secreto o base de datos): asignadas
 * desde una expresión que nombra uno (`T = ['.env']`), variables de un `for`
 * sobre esa expresión, o funciones que lo devuelven. Punto fijo, pocas vueltas.
 */
function variablesMarcadas(fuente: string, es: (l: string) => boolean): Set<string> {
  const marcadas = new Set<string>();
  const nombraMarcado = (expr: string) =>
    extraerLiterales(expr).some((l) => l.length < 256 && es(l)) || (expr.match(IDENT) ?? []).some((id) => marcadas.has(id));
  const asignaciones: Array<{ destinos: string[]; expr: string }> = [];
  for (const st of sentencias(fuente)) {
    const a = /^\s*(?:(?:const|let|var|my|our|local)\s+)?([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*(?::\s*[^=\n]+)?(?:=|:=|\+=|\|=)(?!=)([\s\S]*)$/.exec(st);
    if (a) asignaciones.push({ destinos: a[1].split(',').map((x) => x.trim()), expr: a[2] });
  }
  const bucle = /\bfor\s*\(?\s*(?:const|let|var|my)?\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*|\([^)]*\)|\[[^\]]*\])\s+(?:in|of)\s+([^\n]+)/g;
  for (let m = bucle.exec(fuente); m; m = bucle.exec(fuente)) {
    asignaciones.push({ destinos: m[1].match(IDENT) ?? [], expr: cortarIterable(m[2]) });
  }
  // def f(...): ... return '.env' / function f() { return [...] }
  const funcion = /\b(?:def|function)\s+([A-Za-z_$][\w$]*)\s*\(/g;
  const inicios: Array<{ nombre: string; desde: number }> = [];
  for (let m = funcion.exec(fuente); m; m = funcion.exec(fuente)) inicios.push({ nombre: m[1], desde: m.index });
  inicios.forEach((f, k) => {
    const cuerpo = fuente.slice(f.desde, inicios[k + 1]?.desde ?? fuente.length);
    for (const r of cuerpo.matchAll(/\b(?:return|yield)\b([^\n]*)/g)) asignaciones.push({ destinos: [f.nombre], expr: r[1] });
  });
  // wipe('.env') con def wipe(p): os.remove(p) -> los parámetros de wipe quedan marcados
  const parametros = new Map<string, string[]>();
  for (const m of fuente.matchAll(/\b(?:def|function|sub)\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g)) {
    parametros.set(m[1], (m[2].match(/[A-Za-z_$][\w$]*(?=\s*(?:[:=,]|$))/g) ?? []).filter((x) => !['self', 'cls'].includes(x)));
  }
  const llamadas: Array<{ destinos: string[]; expr: string }> = [];
  for (const [nombre, ps] of parametros) {
    if (!ps.length) continue;
    const re = new RegExp(String.raw`(?<!def\s|function\s|sub\s)\b${nombre.replace(/\$/g, '\\$')}\s*\(`, 'g');
    for (let m = re.exec(fuente); m; m = re.exec(fuente)) llamadas.push({ destinos: ps, expr: argumentosDesde(fuente, m.index + m[0].length) });
  }
  asignaciones.push(...llamadas);
  for (let vuelta = 0; vuelta < 6; vuelta++) {
    const antes = marcadas.size;
    for (const a of asignaciones) if (nombraMarcado(a.expr)) for (const d of a.destinos) marcadas.add(d);
    if (marcadas.size === antes) break;
  }
  return marcadas;
}

function objetivoMarcado(objetivo: string, es: (l: string) => boolean, marcadas: Set<string>): boolean {
  if (extraerLiterales(objetivo).some((l) => l.length < 256 && es(l))) return true;
  return (objetivo.match(IDENT) ?? []).some((id) => marcadas.has(id));
}

/** El literal que abre el argumento sigue con una concatenación o es una plantilla con huecos. */
function literalIncompleto(fuente: string, desde: number, fin: number): boolean {
  const crudo = fuente.slice(desde, fin);
  if (/^\s*f["']/i.test(crudo) && /\{[^}]*\}/.test(crudo)) return true; // f-string de Python
  if (/^\s*`/.test(crudo) && /\$\{/.test(crudo)) return true; // plantilla de JS
  return /^\s*(?:\+|%|\.\s*(?:format|replace|join|concat)\s*\(|\.\.?\s*[$\w('"])/.test(fuente.slice(fin));
}

function recortarTexto(texto: string): string {
  const t = texto.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 77)}...` : t;
}
