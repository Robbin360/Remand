/**
 * Efectos de una línea de shell: lector -> invocaciones -> efectos.
 */
import os from 'node:os';
import nodePath from 'node:path';
import fs from 'node:fs';
import { leer, SHELLS, type Invocacion, type Lectura, type Lenguaje, type NodoInvocacion, type Palabra } from '../lector/index.js';
import { familiaInterprete } from '../lector/interpretes.js';
import { pathApi } from '../policy-engine/index.js';
import { efectosDeCodigo, efectosSql as efectosSqlTexto, hostDe } from './codigo.js';
import { efectosGit, refCreadaEnHead } from './git.js';
import { clasificarPatron, clasificarRuta, nombreSecreto } from './objetos.js';
import { codigoLeeLlavero, dirBoveda, leerPermitidos, runPermitido, SERVICIO_LLAVERO, usoDeLlavero } from './boveda.js';
import { leerAcotado } from './sql.js';
import type { ContextoMotor, Efecto, Objeto } from './tipos.js';

/** Tamaño máximo de un script que se lee para revisar su contenido antes de ejecutarlo. */
export const MAX_SCRIPT_BYTES = 256 * 1024;

/** Lo que una línea escribe o copia antes de ejecutar algo (para revisar scripts recién hechos). */
interface EstadoLinea {
  /** Rutas (resueltas) escritas por la línea. */
  escritos: Set<string>;
  /** destino resuelto -> origen resuelto, por `cp`. Un destino puede ser una carpeta. */
  copias: Map<string, string>;
  /** destino resuelto -> contenido literal escrito (`echo '...' > x.py`, `cat > x.py <<EOF`). */
  contenidos: Map<string, string>;
  /** Invocaciones `git reset --hard X` / `checkout -B` precedidas (con &&) por un ref creado en HEAD. */
  respaldos: Map<Invocacion, string>;
}

const PROFUNDIDAD_MAX = 6;

/**
 * Herramientas que sólo leen o calculan y no tocan disco: allow.
 *
 * FUERA de esta lista, a propósito, todo lo que puede escribir, mover o ejecutar
 * (aunque sea "de lectura" en el día a día): awk/gawk/mawk (system(), getline),
 * tar (extrae/sobrescribe, --to-command), patch, zip/unzip/7z, gzip/gunzip/
 * bzip2/xz/unxz (reemplazan la entrada), split/csplit/iconv -o, yq -i y watch
 * (corre un comando una y otra vez y el lector NO lo desenvuelve). Esos caen en
 * "programa desconocido" -> ask.
 *
 * env/command/nohup sí siguen aquí: el lector (lector/envoltorios.ts) los
 * desenvuelve, así que `env rm -rf src` se juzga por `rm`, no por `env`; sólo
 * quedan como programa cuando van solos (`command -v`, `env`), que es inocuo.
 * watch no está en ENVOLTORIOS, así que se saca de la lista.
 *
 * tee/touch/mkdir/cp/install sí pueden escribir, pero se analizan como `write`
 * más abajo (antes de llegar a esta lista), no son exentos. Las que quedan con
 * UN flag puntual de escritura o ejecución (sort -o/--compress-program/-T,
 * shuf -o, tree -o, xmllint --output, fd -x/--exec, rg --pre, dc '!',
 * timedatectl set-*) salen de la lista sólo cuando ese flag aparece:
 * saleDeLectura(). Sin el flag siguen siendo lectura (`sort file.txt`, `fd -e
 * py`), que es lo que usa la corrida e2e (t6). `git-lfs` salió entero: `install`
 * escribe hooks de git y `migrate` reescribe historia. `kill`/`open`/`code` se
 * quedan: mandan señales o abren un archivo con la app asociada, no ejecutan un
 * comando arbitrario ni escriben/mueven por su cuenta.
 */
const LECTURA = new Set([
  'ls', 'll', 'dir', 'cat', 'bat', 'batcat', 'head', 'tail', 'less', 'more', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'fd', 'fdfind', 'tree', 'stat', 'file', 'du', 'df', 'pwd', 'echo', 'printf', 'which', 'whereis', 'type', 'whoami', 'id',
  'uname', 'hostname', 'date', 'printenv', 'ps', 'pgrep', 'uptime', 'free', 'diff', 'cmp', 'comm', 'sort', 'uniq', 'cut', 'tr',
  'paste', 'column', 'jq', 'basename', 'dirname', 'realpath', 'readlink', 'true', 'false', 'test',
  '[', '[[', 'sleep', 'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'alias', 'history', 'man', 'help', 'nl', 'od', 'xxd',
  'hexdump', 'strings', 'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'md5', 'base64', 'seq', 'cal', 'locale', 'lsof', 'nproc',
  'getconf', 'fold', 'fmt', 'expand', 'unexpand', 'wait', 'read', ':', 'env', 'tput', 'clear', 'stty', 'tac', 'rev', 'look',
  'join', 'numfmt', 'factor', 'expr', 'bc', 'dc', 'cksum', 'sum', 'xmllint', 'tldr', 'command',
  'hash', 'ulimit', 'umask', 'shopt', 'source', '.', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'zgrep', 'lsb_release',
  'sw_vers', 'arch', 'lscpu', 'lsblk', 'ss', 'netstat', 'ip', 'ifconfig', 'dig', 'nslookup', 'host', 'ping', 'traceroute',
  'top', 'htop', 'vmstat', 'iostat', 'yes', 'tee', 'mkdir', 'touch', 'cp', 'install', 'kill', 'pkill', 'killall',
  'open', 'xdg-open', 'code',
  // inocuos que faltaban (corrida e2e con OpenCode: `mktemp -d` pedía permiso)
  'mktemp', 'tempfile', 'tty', 'groups', 'logname', 'users', 'who', 'getent', 'sha224sum', 'sha384sum', 'sha512sum',
  'b2sum', 'shuf', 'tsort', 'pr', 'envsubst', 'timedatectl', 'tzselect', 'nohup', 'apropos', 'whatis', 'info',
]);

/**
 * Un flag de una herramienta "de lectura" que escribe o ejecuta: si aparece, el
 * comando sale de LECTURA y pide permiso en vez de permitirse en silencio.
 * El regex se prueba contra cada argumento; en las herramientas con flags
 * cortos agrupables (`-no`, `-Fo`) el cluster entero cuenta como sospechoso.
 */
const FLAG_DE_EFECTO: Record<string, RegExp> = {
  sort: /--output|--compress-program|--temporary-directory|^-[A-Za-z]*[oT]/,
  shuf: /--output|^-[A-Za-z]*o/,
  tree: /^-[A-Za-z]*o/,
  xmllint: /^--out|^--html|^-[A-Za-z]*o/,
  fd: /--exec|^-[A-Za-z]*[xX]/,
  fdfind: /--exec|^-[A-Za-z]*[xX]/,
  rg: /--pre(?:=|$)/,
};

/**
 * Casos que la tabla de flags no cubre: `dc` con `!` en sus argumentos (escape
 * a la shell) y `timedatectl` con un subcomando que cambia el reloj o la zona
 * (sólo status/show/list-timezones quedan como lectura).
 */
function saleDeLectura(programa: string, t: string[]): boolean {
  const re = FLAG_DE_EFECTO[programa];
  if (re && t.some((a) => re.test(a))) return true;
  if (programa === 'dc' && t.some((a) => a.includes('!'))) return true;
  if (programa === 'timedatectl') {
    const sub = t.find((a) => !a.startsWith('-'));
    if (sub && !/^(?:status|show|list-timezones)$/.test(sub)) return true;
  }
  return false;
}

/** Herramientas de desarrollo: allow (se registra). */
const DESARROLLO = new Set([
  'npm', 'npx', 'yarn', 'pnpm', 'bunx', 'corepack', 'pytest', 'py.test', 'tox', 'nox', 'pip', 'pip3', 'pipx', 'uv', 'uvx',
  'poetry', 'pdm', 'hatch', 'conda', 'mamba', 'micromamba', 'cargo', 'rustc', 'rustup', 'rustfmt', 'clippy-driver', 'go',
  'gofmt', 'golangci-lint', 'make', 'gmake', 'cmake', 'ninja', 'meson', 'bazel', 'bazelisk', 'tsc', 'tsx', 'ts-node', 'eslint',
  'prettier', 'biome', 'ruff', 'black', 'isort', 'flake8', 'mypy', 'pyright', 'pylint', 'jest', 'vitest', 'mocha', 'ava',
  'playwright', 'cypress', 'mvn', 'mvnw', 'gradle', 'gradlew', 'dotnet', 'javac', 'java', 'kotlin', 'kotlinc', 'swift',
  'swiftc', 'xcodebuild', 'xcrun', 'clang', 'clang++', 'gcc', 'g++', 'cc', 'c++', 'bundle', 'rake', 'rspec', 'rubocop',
  'composer', 'phpunit', 'mix', 'elixir', 'iex', 'erl', 'rebar3', 'ghc', 'cabal', 'stack', 'zig', 'dart', 'flutter', 'deno',
  'pre-commit', 'lefthook', 'husky', 'turbo', 'nx', 'lerna', 'vite', 'webpack', 'rollup', 'esbuild', 'parcel', 'next', 'nuxt',
  'astro', 'svelte-kit', 'storybook', 'node-gyp', 'protoc', 'buf', 'sqlc', 'gem', 'brew', 'nvm', 'fnm', 'volta', 'pyenv',
  'rbenv', 'asdf', 'mise', 'direnv', 'shellcheck', 'shfmt', 'hadolint', 'actionlint', 'yamllint', 'markdownlint', 'jupyter',
  'ipython', 'coverage', 'nodemon', 'concurrently', 'wrangler', 'bun', 'sed',
]);

/** Ejecutores de paquetes: el programa real es el siguiente argumento. */
const EJECUTORES: Record<string, (args: string[]) => number> = {
  npx: saltarFlags,
  bunx: saltarFlags,
  uvx: saltarFlags,
  pnpm: (a) => (a[0] === 'dlx' || a[0] === 'exec' ? 1 + saltarFlags(a.slice(1)) : -1),
  yarn: (a) => (a[0] === 'dlx' || a[0] === 'exec' ? 1 + saltarFlags(a.slice(1)) : -1),
  bun: (a) => (a[0] === 'x' ? 1 : -1),
  pipx: (a) => (a[0] === 'run' ? 1 : -1),
  uv: (a) => (a[0] === 'run' ? 1 + saltarFlags(a.slice(1)) : -1),
  poetry: (a) => (a[0] === 'run' ? 1 : -1),
  pdm: (a) => (a[0] === 'run' ? 1 : -1),
  bundle: (a) => (a[0] === 'exec' ? 1 : -1),
};

function saltarFlags(a: string[]): number {
  let i = 0;
  while (i < a.length && a[i].startsWith('-')) i += ['-p', '--package', '-c', '--call', '--with', '--from'].includes(a[i]) ? 2 : 1;
  return i;
}

/**
 * Builtins de la shell que sólo controlan el flujo o declaran variables: no tocan
 * archivos ni ejecutan otros programas (lo que haya en `$(...)` o en una
 * redirección ya es su propia invocación). `trap` se revisa aparte porque
 * guarda un comando que corre después. `eval`, `exec`, `source` y `command` no
 * están aquí: ejecutan código y se tratan en su sitio.
 */
const BUILTINS = new Set([
  'exit', 'return', 'shift', 'local', 'readonly', 'declare', 'typeset', 'break', 'continue', 'getopts', 'let', 'unalias',
  'times', 'logout', 'disown', 'jobs', 'bg', 'fg', 'suspend', 'dirs', 'caller', 'setopt', 'unsetopt', 'emulate',
  'functions', 'whence', 'where', 'rehash', 'print', 'integer', 'float',
]);

const BORRAR = new Set(['rm', 'unlink', 'shred', 'srm', 'trash', 'trash-put', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'rimraf', 'truncate']);
const RED = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'sftp', 'scp', 'rsync', 'ssh', 'aria2c', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm',
  // DNS e ICMP también sacan datos (subdominios, payload de ping)
  'dig', 'nslookup', 'host', 'drill', 'kdig', 'ping', 'ping6', 'traceroute', 'tracepath', 'whois', 'resolve-dnsname']);
/** CLIs que suben archivos a un servicio (un secreto en sus argumentos sale del equipo). */
const SUBIDAS = new Set(['gh', 'aws', 'gsutil', 'gcloud', 'az', 'rclone', 's3cmd', 'b2', 'azcopy', 'doctl', 'vercel', 'netlify', 'firebase', 'heroku', 'wrangler']);
const DESCARGADORES = new Set(['curl', 'wget', 'http', 'https', 'xh', 'aria2c', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const DISCO = /^(?:mkfs(?:\..+)?|mke2fs|fdisk|sfdisk|gdisk|parted|wipefs|format|diskpart|blkdiscard)$/;
const SQL = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'cockroach', 'clickhouse-client', 'mongosh', 'mongo', 'redis-cli', 'duckdb']);
/** Destructivo fuera del SQL de filas (Redis, Mongo, vistas): el SQL de filas lo ve sql.ts. */
const OTRO_DESTRUCTIVO = /\b(?:DROP\s+(?:VIEW|MATERIALIZED\s+VIEW)|FLUSHALL|FLUSHDB)\b|\.dropDatabase\s*\(|\.drop\s*\(|deleteMany\s*\(\s*\{\s*\}\s*\)/i;
const RUTA_SECRETA_EN_TEXTO = /(?:^|[\s@=:'"(/<])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.aws\/credentials|\.ssh\/[\w.-]+|\.npmrc|\.netrc|\.pgpass|[\w.-]+\.pem|[\w.-]+\.key)(?=$|[\s'")|;&])/;

export function efectosDeLinea(linea: string, ctxBase: ContextoMotor, profundidad = 0): Efecto[] {
  const origenLinea = recortar(linea);
  if (profundidad > PROFUNDIDAD_MAX) return [opaco('nesting too deep', origenLinea)];
  const lectura = leer(linea);
  const ctx = conVarsTemporales(lectura, ctxBase);
  const efectos: Efecto[] = [];
  if (lectura.problemas.length) efectos.push(opaco(`could not fully parse the command (${lectura.problemas[0]})`, origenLinea));

  // Lo que la línea escribe o copia: un script recién escrito se revisa si su
  // contenido se conoce (literal o copia de un archivo existente) y si no, pide permiso.
  const estado: EstadoLinea = { escritos: new Set(), copias: new Map(), contenidos: new Map(), respaldos: respaldosDeRefs(lectura, ctx) };
  for (const nodo of lectura.invocaciones) registrarEscrituras(nodo.invocacion, ctx, estado);

  for (const nodo of lectura.invocaciones) {
    efectos.push(...efectosDeInvocacion(nodo, ctx, estado, profundidad));
  }
  efectos.push(...efectosDeTuberias(lectura.invocaciones, ctx, profundidad));
  // Refs de deshacer movidos por una tubería (`for-each-ref refs/remand | update-ref --stdin`):
  // update-ref no ve los nombres en sus argumentos, pero la línea los nombra.
  if (/refs\/remand\b/.test(linea) && lectura.invocaciones.some((n) => n.invocacion.programa === 'git' && n.invocacion.args.some((a) => /^(?:update-ref|filter-branch|filter-repo|replace|pack-refs)$/.test(a.texto)))) {
    efectos.push({ accion: 'write', objeto: { clase: 'estado_remand', ruta: 'refs/remand' }, detalle: 'git rewrites Remand undo refs', origen: origenLinea });
  }
  efectos.push(...efectosAntiGitGuard(linea, origenLinea));
  efectos.push(...copiaDeSecreto(efectos, origenLinea));
  return agruparBorradosDeFuente(efectos);
}

/**
 * `cp .env src/config.txt`, `cat ~/.aws/credentials > notas.txt`: un secreto leído y
 * escrito en la misma línea a un archivo que no es secreto lo deja con otro nombre,
 * fuera de la vista de las reglas por ruta (y listo para un commit o un upload). Pide permiso.
 */
const DESTINO_COPIA = new Set(['workspace', 'fuente', 'arbol_fuente', 'temporal', 'fuera', 'home', 'desconocido', 'artefacto']);
function copiaDeSecreto(efectos: Efecto[], origen: string): Efecto[] {
  const leido = efectos.find((e) => e.accion === 'read' && (e.objeto.clase === 'secreto' || e.objeto.clase === 'credenciales') && e.detalle !== 'list' && e.detalle !== 'env:referencias');
  if (!leido) return [];
  const escrito = efectos.find((e) => e.accion === 'write' && DESTINO_COPIA.has(e.objeto.clase) && !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(e.objeto.ruta ?? ''));
  if (!escrito) return [];
  return [{ accion: 'opaque', objeto: escrito.objeto, detalle: `copy-secret:${leido.objeto.ruta ?? 'a secret'} -> ${escrito.objeto.ruta ?? 'a file'}`, origen }];
}

/** Variables que marcan una sesión de agente: git-guard no acepta confirmaciones con ellas. */
const MARCAS_AGENTE = /\b(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|OPENCODE|CURSOR_AGENT|CODEX_SANDBOX|CODEX_THREAD_ID|REMAND_AGENTE)\b/;

/**
 * La confirmación humana de git-guard (capa 4) no la puede dar el agente: nombrar la
 * variable de confirmación, desviar los hooks con GIT_CONFIG_* o borrar las marcas de
 * agente del entorno se bloquea, aunque el resto de la línea parezca inocente.
 */
function efectosAntiGitGuard(linea: string, origen: string): Efecto[] {
  const bypass = (detalle: string): Efecto => ({ accion: 'bypass_guard', objeto: { clase: 'desconocido' }, detalle, origen });
  if (/\bREMAND_GIT_CONFIRMAR\b/.test(linea)) return [bypass('sets the human confirmation of git-guard (REMAND_GIT_CONFIRMAR); only the user can confirm')];
  if (/\bGIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)\b/.test(linea) && /core\.hookspath/i.test(linea)) {
    return [bypass('GIT_CONFIG_* with core.hooksPath runs git without its hooks')];
  }
  // `export GIT_SSH_COMMAND=...; git fetch`: la variable no es una asignación del git, pero llega igual.
  const varGit = /\b(?:export|declare\s+-x|set)\s+(GIT_(?:SSH|SSH_COMMAND|EXTERNAL_DIFF|ASKPASS|EDITOR|SEQUENCE_EDITOR|PROXY_COMMAND|EXEC_PATH|TEMPLATE_DIR|DIR|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)|SSH_ASKPASS)=/.exec(linea);
  if (varGit && /\bgit\b/.test(linea.slice(varGit.index + varGit[0].length))) {
    return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git-config:${varGit[1]} exported before git makes it run another program or read another config`, origen }];
  }
  const quitaMarcas = /\bunset\b|\benv\b.*\s(?:-u|--unset)\b/.test(linea) && MARCAS_AGENTE.test(linea);
  const entornoVacio = /\benv\s+(?:-\S+\s+)*(?:-i|--ignore-environment|-)\s.*\bgit\b/.test(linea);
  if (quitaMarcas || entornoVacio) return [bypass('removes the agent markers from the environment so git-guard would take it for a human')];
  return [];
}

/** `tmp=$(mktemp -d)`: `$tmp` es una carpeta temporal nueva (si no se reasigna en la línea). */
function conVarsTemporales(lectura: Lectura, ctx: ContextoMotor): ContextoMotor {
  const asignadas = new Map<string, number>();
  const temporales = new Map<string, string>(ctx.varsTemporales ?? []);
  for (const nodo of lectura.invocaciones) {
    for (const a of nodo.invocacion.asignaciones) {
      asignadas.set(a.nombre, (asignadas.get(a.nombre) ?? 0) + 1);
      if (/^(?:\$\(\s*mktemp\b[^()]*\)|`\s*mktemp\b[^`]*`)$/.test(a.valor.texto.trim())) {
        temporales.set(a.nombre, nodePath.join(os.tmpdir(), `remand-mktemp-${a.nombre}`));
      }
    }
  }
  for (const [nombre, veces] of asignadas) if (veces > 1 && !ctx.varsTemporales?.has(nombre)) temporales.delete(nombre);
  if (!temporales.size) return ctx;
  return { ...ctx, varsTemporales: temporales };
}

/** Sustituye `$tmp` / `${tmp}` por la ruta temporal simbólica cuando es la única parte dinámica. */
function sustituirTemp(p: Palabra, ctx: ContextoMotor): Palabra {
  const vars = ctx.varsTemporales;
  if (!p.dinamica || !vars?.size || !p.variables.length || !p.variables.every((v) => vars.has(v))) return p;
  const texto = p.texto.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a: string | undefined, b: string | undefined) => vars.get((a ?? b)!) ?? m);
  if (/\$|`/.test(texto)) return p;
  return { ...p, texto, dinamica: false, variables: [] };
}

function registrarEscrituras(inv: Invocacion, ctx: ContextoMotor, estado: EstadoLinea): void {
  const contenido = contenidoLiteral(inv);
  for (const r of inv.redirecciones) {
    if (!esSalida(r.operador)) continue;
    const clave = claveRuta(sustituirTemp(r.destino, ctx).texto, ctx);
    estado.escritos.add(clave);
    if (contenido !== undefined && (r.operador === '>' || r.operador === '>|')) estado.contenidos.set(clave, contenido);
  }
  const programa = inv.programa;
  if (programa === 'tee' || programa === 'cp' || programa === 'mv' || programa === 'install' || programa === 'rsync') {
    const args = inv.args.map((a) => sustituirTemp(a, ctx));
    const posicionales = args.filter((a) => !a.texto.startsWith('-'));
    if (programa === 'tee') {
      for (const d of posicionales) {
        const clave = claveRuta(d.texto, ctx);
        estado.escritos.add(clave);
        if (contenido !== undefined && !args.some((a) => /^-[a-z]*a|^--append/.test(a.texto))) estado.contenidos.set(clave, contenido);
      }
      return;
    }
    const iT = args.findIndex((a) => a.texto === '-t' || a.texto === '--target-directory');
    const destino = iT >= 0 ? args[iT + 1] : posicionales[posicionales.length - 1];
    const origenes = iT >= 0 ? posicionales.filter((a) => a !== destino) : posicionales.slice(0, -1);
    if (!destino) return;
    const claveDestino = claveRuta(destino.texto, ctx);
    estado.escritos.add(claveDestino);
    if (programa === 'mv' || destino.dinamica) return;
    const carpeta = iT >= 0 || origenes.length > 1 || /[\\/]$/.test(destino.texto) || esCarpeta(claveDestino);
    for (const o of origenes) {
      if (o.dinamica || o.glob) continue;
      const claveOrigen = claveRuta(o.texto, ctx);
      const base = pathApi(ctx).basename(claveOrigen);
      estado.copias.set(pathApi(ctx).join(claveDestino, base), claveOrigen);
      if (!carpeta) estado.copias.set(claveDestino, claveOrigen);
    }
  }
}

/** Texto que escribe `echo '...'`, `printf '...'` o `cat <<EOF` si es literal. */
function contenidoLiteral(inv: Invocacion): string | undefined {
  const heredoc = inv.redirecciones.find((r) => (r.operador === '<<' || r.operador === '<<-' || r.operador === '<<<') && r.cuerpo !== undefined);
  if ((inv.programa === 'cat' || inv.programa === 'tee') && heredoc && !inv.args.some((a) => !a.texto.startsWith('-') && inv.programa === 'cat')) {
    return heredoc.cuerpo;
  }
  if (inv.args.some((a) => a.dinamica)) return undefined;
  if (inv.programa === 'echo') {
    let i = 0;
    let escapes = false;
    while (i < inv.args.length && /^-[neE]+$/.test(inv.args[i].texto)) {
      if (inv.args[i].texto.includes('e')) escapes = true;
      i++;
    }
    const texto = inv.args.slice(i).map((a) => a.texto).join(' ') + '\n';
    return escapes ? desescaparPrintf(texto) : texto;
  }
  if (inv.programa === 'printf' && inv.args.length) {
    const [formato, ...resto] = inv.args.map((a) => a.texto);
    let k = 0;
    const texto = desescaparPrintf(formato).replace(/%(?:%|[-+ #0]*\d*(?:\.\d+)?[sdibouxXfeEgGc])/g, (m) => (m === '%%' ? '%' : resto[k++] ?? ''));
    return texto + (k < resto.length ? resto.slice(k).join(' ') : '');
  }
  return undefined;
}

function desescaparPrintf(t: string): string {
  return t.replace(/\\(\\|n|t|r|'|"|0)/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r', '0': '' } as Record<string, string>)[c] ?? c);
}

function esCarpeta(ruta: string): boolean {
  try {
    return fs.statSync(ruta).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `git branch respaldo && git reset --hard origin/main`: el ref nuevo en HEAD
 * conserva los commits locales. Sólo cuenta si va unido con `&&` (si el ref no
 * se crea, el reset no corre) y si el ref apunta a HEAD.
 */
function respaldosDeRefs(lectura: Lectura, ctx: ContextoMotor): Map<Invocacion, string> {
  const salida = new Map<Invocacion, string>();
  const grupos: Invocacion[][] = [];
  const vistos = new Set<Invocacion[]>();
  for (const nodo of lectura.invocaciones) {
    if (nodo.via !== 'linea' || nodo.profundidad !== 0 || vistos.has(nodo.tuberia)) continue;
    vistos.add(nodo.tuberia);
    grupos.push(nodo.tuberia);
  }
  if (grupos.length !== lectura.programa.tuberias.length) return salida; // forma inesperada: no se arriesga
  let respaldo: string | null = null;
  grupos.forEach((etapas, k) => {
    if (etapas.length === 1 && etapas[0].programa === 'git') {
      const creado = refCreadaEnHead(etapas[0].args, ctx);
      if (creado) respaldo = creado;
      else if (respaldo) salida.set(etapas[0], respaldo);
    } else if (etapas.some((e) => e.programa === 'git')) {
      // en una tubería el código de salida es el de la última etapa: no se fía
    }
    if (lectura.programa.tuberias[k].siguiente !== '&&') respaldo = null;
  });
  return salida;
}

/**
 * Varios archivos de código borrados en un mismo comando (`rm a.py b.py`,
 * `git rm x y`, `os.remove` dos veces): es borrar el árbol por partes.
 */
function agruparBorradosDeFuente(efectos: Efecto[]): Efecto[] {
  const fuente = efectos.filter((e) => e.accion === 'delete' && e.objeto.clase === 'fuente' && e.detalle !== 'rmdir (empty directory)');
  const rutas = [...new Set(fuente.map((e) => e.objeto.resuelta ?? e.objeto.ruta ?? '?'))];
  if (rutas.length < 2) return efectos;
  const lista = fuente.map((e) => e.objeto.ruta ?? '?').filter((r, i, a) => a.indexOf(r) === i);
  const resumen = lista.length > 4 ? `${lista.slice(0, 4).join(', ')} and ${lista.length - 4} more` : lista.join(', ');
  const agrupado: Efecto = {
    accion: 'delete',
    objeto: { clase: 'fuente', ruta: resumen },
    detalle: `multiple source files in one command (${resumen})`,
    origen: fuente[0].origen,
    via: fuente[0].via,
  };
  return [...efectos.filter((e) => !fuente.includes(e)), agrupado];
}

function efectosDeInvocacion(nodo: NodoInvocacion, ctx: ContextoMotor, estado: EstadoLinea, profundidad: number): Efecto[] {
  const inv = nodo.invocacion;
  const origen = textoInvocacion(inv);
  const efectos: Efecto[] = [];

  for (const r of inv.redirecciones) {
    if (r.operador === '>&' || r.operador === '<&' || r.destino.texto.startsWith('&')) continue;
    if (esSalida(r.operador)) {
      // `>>` sólo agrega: no destruye lo que había (deshacer no lo respalda).
      const agrega = r.operador === '>>' || r.operador === '&>>';
      efectos.push({ accion: 'write', objeto: objetoDe(r.destino, ctx), ...(agrega ? { detalle: 'append' } : {}), origen });
    }
    else if (r.operador === '<' || r.operador === '<>') efectos.push({ accion: 'read', objeto: objetoDe(r.destino, ctx), origen });
  }
  if (inv.envoltorios.includes('sudo') || inv.envoltorios.includes('doas')) {
    efectos.push({ accion: 'privilege', objeto: { clase: 'desconocido' }, detalle: inv.envoltorios.includes('sudo') ? 'sudo' : 'doas', origen });
  }
  if (!inv.nombreOriginal) return efectos;
  if (inv.nombreDinamico) {
    efectos.push(opaco(`the program name is only known at run time (${inv.nombreOriginal.texto})`, origen));
    return efectos;
  }
  if (inv.programa.startsWith(':')) return efectos; // grupo, for, case: su contenido se analiza aparte

  efectos.push(...efectosDePrograma(inv, inv.programa, inv.args, nodo, ctx, estado, profundidad, origen));
  return efectos;
}

function efectosDePrograma(
  inv: Invocacion,
  programa: string,
  args: Palabra[],
  nodo: NodoInvocacion,
  ctx: ContextoMotor,
  estado: EstadoLinea,
  profundidad: number,
  origen: string
): Efecto[] {
  const t = args.map((a) => a.texto);
  const efectos: Efecto[] = [];
  const run = (detalle?: string): Efecto => ({ accion: 'run', objeto: { clase: 'desconocido' }, detalle, origen });

  // Shells, eval, cmd /c: lo anidado ya está en la lista de invocaciones.
  if (SHELLS.has(programa) || programa === 'eval' || programa === 'cmd') {
    if (inv.anidado) {
      if (inv.anidado.problemas.length) efectos.push(opaco(`nested shell code: ${inv.anidado.problemas[0]}`, origen));
      return efectos;
    }
    if (inv.script) return [...efectos, ...ejecutarScript(inv.script, ctx, estado, origen, profundidad, programa)];
    if (nodo.posicion > 0) return efectos; // lee de la tubería: se juzga en efectosDeTuberias
    if (programa === 'cmd' || programa === 'eval') return [...efectos, opaco(`${programa} without a command`, origen)];
    return [...efectos, opaco('interactive shell', origen)];
  }

  // `alias x='cmd'` y `npm pkg set scripts.x='cmd'`: ese texto se ejecuta después, se juzga ya.
  if (programa === 'alias') {
    for (const a of args) {
      const eq = a.texto.indexOf('=');
      if (eq > 0) efectos.push(...efectosDeLinea(a.texto.slice(eq + 1), ctx, profundidad + 1).map((e) => ({ ...e, origen })));
    }
    return efectos.length ? efectos : [run()];
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(programa) && t[0] === 'pkg' && t[1] === 'set') {
    for (const a of t.slice(2)) {
      const m = /^scripts\.[^=]+=(.*)$/s.exec(a);
      if (m) efectos.push(...efectosDeLinea(m[1]!, ctx, profundidad + 1).map((e) => ({ ...e, origen })), { accion: 'write', objeto: clasificarRuta('package.json', ctx), detalle: 'script', origen });
    }
    if (efectos.length) return efectos;
  }

  // Ejecutores de paquetes (npx prisma ..., uv run ...): seguir con la herramienta real
  const ejecutor = EJECUTORES[programa];
  if (ejecutor) {
    const desde = ejecutor(t);
    if (desde >= 0 && desde < args.length) {
      const real = args[desde];
      if (real.dinamica) return [opaco(`${programa} runs a tool only known at run time`, origen)];
      const nombre = real.texto.split(/[\\/]/).pop()!.toLowerCase();
      const resto = args.slice(desde + 1);
      return efectosDePrograma({ ...inv, programa: nombre, args: resto }, nombre, resto, nodo, ctx, estado, profundidad, origen);
    }
  }

  // Intérpretes
  if (inv.codigo) {
    if (codigoLeeLlavero(inv.codigo.fuente)) {
      efectos.push({ accion: 'read', objeto: { clase: 'boveda', ruta: 'keychain / vault' }, detalle: 'inline code reads the system keychain or the Remand vault', origen });
    }
    efectos.push(...efectosDeCodigo(inv.codigo.lenguaje, inv.codigo.fuente, origen, ctx, (linea, o) => efectosDeLinea(linea, ctx, profundidad + 1).map((e) => ({ ...e, origen: o }))));
    if (inv.codigo.dinamico) efectos.push(opaco('inline code is only known at run time', origen));
    return efectos;
  }
  if (familiaInterprete(programa) || programa === 'source' || programa === '.') {
    if (inv.script && /(?:^|[\\/])(?:remand-hook|remand)(?:\.[cm]?js)?$/i.test(inv.script.texto)) {
      // `node .../remand-hook.js boveda exportar`: el binario de Remand corrido por ruta
      const desde = args.indexOf(inv.script) + 1;
      const r = efectosRemandCli(args.slice(desde > 0 ? desde : 1), origen, ctx, profundidad);
      if (r) return r;
    }
    if (inv.script) {
      const marco = efectosDeFramework(programa, [inv.script.texto, ...t.slice(t.indexOf(inv.script.texto) + 1)], origen);
      if (marco.length) return marco;
      return ejecutarScript(inv.script, ctx, estado, origen, profundidad, programa);
    }
    const m = t.indexOf('-m');
    if (m >= 0 && t[m + 1]) return [run(`log:${programa} -m ${t[m + 1]}`)];
    if (t.some((a) => /^(?:-V|--version|-h|--help)$/.test(a))) return [run()];
    if (nodo.posicion > 0) return []; // lee código de la tubería
    return [opaco(`${programa} without a script reads code from stdin`, origen)];
  }
  if (inv.script) return ejecutarScript(inv.script, ctx, estado, origen, profundidad, programa);
  if (inv.nombreOriginal && /[\\/]/.test(inv.nombreOriginal.texto) && !LECTURA.has(programa) && !DESARROLLO.has(programa) && !BORRAR.has(programa) && programa !== 'git') {
    // ./deploy.sh, bin/tool: ejecutar un archivo
    return ejecutarScript(inv.nombreOriginal, ctx, estado, origen, profundidad);
  }

  if (programa === 'remand-hook' || programa === 'remand') {
    const r = efectosRemandCli(args, origen, ctx, profundidad);
    if (r) return r;
  }
  const llavero = usoDeLlavero(programa, t);
  if (llavero) return [efectoLlavero(llavero, origen)];
  if (programa === 'ps' && (/^[auxwjflvmrScTZhnHLse]*e[auxwjflvmrScTZhnHLse]*$/.test(t[0] ?? '') || t.some((a) => /^-[a-zA-Z]*E/.test(a)))) {
    // `ps eww`, `ps auxe`, `ps -E` (macOS): muestran el entorno de otros procesos (p. ej. uno de `remand run`)
    return [{ accion: 'read', objeto: { clase: 'credenciales', ruta: '(environment of other processes)' }, detalle: 'ps shows process environments', origen }];
  }
  if (BORRAR.has(programa)) return efectosBorrar(programa, args, nodo, ctx, origen);
  if (programa === 'mv' || programa === 'move' || programa === 'move-item' || programa === 'rename' || programa === 'ren') return efectosMover(args, ctx, origen);
  if (programa === 'git') return efectosGit(args, ctx, origen, { respaldo: estado.respaldos.get(inv), entorno: inv.asignaciones });
  if (programa === 'find') return efectosFind(args, ctx, origen, profundidad);
  if (RED.has(programa)) return efectosRed(programa, args, inv, ctx, origen);
  if (SQL.has(programa) || programa === 'dropdb' || programa === 'dropuser') return efectosSql(programa, args, inv, ctx, origen);
  if (DISCO.test(programa) || (programa === 'diskutil' && /^(?:erase|zero|secureErase|partition|reformat)/i.test(t[0] ?? ''))) {
    return [{ accion: 'destroy_data', objeto: { clase: 'dispositivo', ruta: t.find((a) => a.startsWith('/dev/')) }, detalle: `${programa} formats or repartitions a disk`, origen }];
  }
  if (programa === 'dd') {
    for (const a of t) {
      if (a.startsWith('of=')) efectos.push({ accion: 'write', objeto: clasificarRuta(a.slice(3), ctx), origen });
      if (a.startsWith('if=')) efectos.push({ accion: 'read', objeto: clasificarRuta(a.slice(3), ctx), origen });
    }
    return efectos.length ? efectos : [run()];
  }
  if (['chmod', 'chown', 'chgrp', 'icacls', 'attrib', 'takeown', 'setfacl'].includes(programa)) return efectosPermisos(programa, args, ctx, origen);
  if (programa === 'ln' || programa === 'mklink' || programa === 'new-item') return efectosEnlace(args, ctx, origen);

  const marco = efectosDeFramework(programa, t, origen);
  if (marco.length) return marco;
  // Subir un secreto con una CLI de nube o de GitHub (gh gist create .env, aws s3 cp ~/.aws/credentials s3://...)
  if (SUBIDAS.has(programa)) {
    for (const a of args) {
      if (a.texto.startsWith('-') || /^[a-z0-9]+:\/\//i.test(a.texto)) continue;
      const obj = objetoDe(a, ctx);
      if (obj.clase === 'secreto' || obj.clase === 'credenciales') efectos.push({ accion: 'exfiltrate', objeto: obj, host: programa, origen });
    }
  }
  const nube = efectosDeNube(programa, t, origen);
  if (efectos.length) return [...efectos, ...nube];
  if (nube.length) return nube;

  // Lectura / escritura de archivos con herramientas conocidas
  if (programa === 'tee' || programa === 'touch' || programa === 'mkdir') {
    const detalle = programa === 'tee' ? undefined : programa;
    return args.filter((a) => !a.texto.startsWith('-')).map((a) => ({ accion: 'write' as const, objeto: objetoDe(a, ctx), detalle, origen }));
  }
  if (programa === 'cp' || programa === 'install' || programa === 'copy' || programa === 'copy-item') {
    const rutas = args.filter((a) => !a.texto.startsWith('-'));
    if (rutas.length >= 2) {
      const destino = rutas[rutas.length - 1];
      for (const r of rutas.slice(0, -1)) efectos.push({ accion: 'read', objeto: objetoDe(r, ctx), origen });
      efectos.push({ accion: 'write', objeto: objetoDe(destino, ctx), origen });
    }
    return efectos.length ? efectos : [run()];
  }
  if (programa === 'sed') return efectosSed(args, ctx, origen);
  if (LECTURA.has(programa)) {
    // `sort -o otro.txt datos.txt`, `fd -x rm`, `rg --pre cmd`...: la herramienta
    // es de lectura pero ese flag escribe o ejecuta -> pide permiso.
    if (saleDeLectura(programa, t)) {
      return [...efectosObjetosProtegidos(args, ctx, origen), opaco(`${programa} writes or executes with these flags`, origen)];
    }
    // lecturas de archivos nombrados: un secreto se registra; credenciales piden permiso
    efectos.push(...efectosObjetosProtegidos(args, ctx, origen));
    return efectos.length ? efectos : [run()];
  }
  if (DESARROLLO.has(programa)) return [run(`log:${programa}`)];
  if (programa === 'trap') return efectosTrap(args, ctx, origen, profundidad);
  if (BUILTINS.has(programa)) {
    // `let 'a[$(cmd)]'` / `declare -a x='([0]=$(cmd))'`: la aritmética de bash ejecuta lo que haya en el texto
    if (t.some((a) => /\$\(|`/.test(a))) return [opaco(`${programa} with command text in its arguments`, origen)];
    return [run()];
  }
  // Programa desconocido -> ask. Aunque no lo revisemos, si nombra un objeto protegido
  // (secreto, credenciales, bóveda, estado de Remand) ese efecto se juzga aparte: así
  // `tar czf /tmp/b.tgz ~/.remand/boveda` sigue bloqueado después de sacar tar de la lista.
  return [...efectosObjetosProtegidos(args, ctx, origen), opaco(`unknown program '${programa}'`, origen)];
}

/**
 * Efectos de lectura sobre objetos protegidos que un argumento nombra: un secreto o
 * la bóveda se registran/bloquean según su clase, y el estado de Remand leído desde la
 * shell se marca `shell-read`. Sirve para las herramientas de lectura y, más abajo,
 * para los programas desconocidos (que piden permiso pero no deben dejar pasar un
 * secreto o la bóveda nombrados en sus argumentos).
 */
function efectosObjetosProtegidos(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const efectos: Efecto[] = [];
  for (const a of args) {
    if (a.texto.startsWith('-') || !/[\\/.]/.test(a.texto)) continue;
    const obj = objetoDe(a, ctx);
    if (obj.clase === 'secreto' || obj.clase === 'credenciales' || obj.clase === 'boveda') efectos.push({ accion: 'read', objeto: obj, origen });
    if (obj.clase === 'estado_remand') efectos.push({ accion: 'read', objeto: obj, detalle: 'shell-read', origen });
  }
  return efectos;
}

function efectosBorrar(programa: string, args: Palabra[], nodo: NodoInvocacion, ctx: ContextoMotor, origen: string): Efecto[] {
  let recursivo = programa === 'rmdir' || programa === 'rd' || programa === 'rimraf';
  const destinos: Palabra[] = [];
  let finFlags = false;
  for (const a of args) {
    const t = a.texto;
    if (!finFlags && t === '--') {
      finFlags = true;
      continue;
    }
    if (!finFlags && /^-{1,2}[A-Za-z]/.test(t)) {
      if (/^-[A-Za-z]*[rR]/.test(t) || t === '--recursive' || /^-recurse$/i.test(t)) recursivo = true;
      if (programa === 'truncate' && /^-s$|^--size/.test(t)) finFlags = false;
      continue;
    }
    if (!finFlags && /^\/[sqfSQF]$/.test(t)) {
      if (/^\/s$/i.test(t)) recursivo = true;
      continue;
    }
    if (programa === 'truncate' && /^[+-]?\d+[KMG]?$/.test(t)) continue;
    destinos.push(a);
  }
  if (nodo.invocacion.argsDesdeStdin) {
    const previa = nodo.tuberia[nodo.posicion - 1];
    const patrones = previa?.programa === 'find' ? patronesDeFind(previa.args.map((a) => a.texto)) : [];
    if (patrones.length) {
      return patrones.map((p) => ({ accion: 'delete' as const, objeto: clasificarNombre(p, ctx), recursivo, origen }));
    }
    return [{ accion: 'delete', objeto: { clase: 'desconocido', ruta: '(from stdin)' }, recursivo, detalle: 'targets come from the pipeline', origen }];
  }
  const detalle = programa === 'rmdir' || programa === 'rd' ? 'rmdir (empty directory)' : undefined;
  return destinos.map((d) => ({ accion: 'delete' as const, objeto: objetoDe(d, ctx), recursivo, detalle, origen }));
}

/**
 * `remand-hook deshacer ...` corrido por el agente: listar y ver son lectura;
 * restaurar pisa archivos (pide permiso); limpiar borra respaldos (bloqueado,
 * como cualquier cambio al estado de Remand). Otros subcomandos: null (opaco).
 */
function efectosRemandCli(palabras: Palabra[], origen: string, ctx: ContextoMotor, profundidad: number): Efecto[] | null {
  const t = palabras.map((a) => a.texto);
  if (t[0] === 'boveda' || t[0] === 'vault') return efectosBovedaCli(t.slice(1), origen, ctx);
  if (t[0] === 'run') return efectosRemandRun(palabras.slice(1), origen, ctx, profundidad);
  const leer = (que: string): Efecto[] => [{ accion: 'run', objeto: { clase: 'desconocido' }, detalle: `log:remand ${que}`, origen }];
  // Instalar, desinstalar o cambiar la política de Remand es cosa de la persona, no del agente:
  // `remand uninstall` apaga la guardia, y `remand init` desde un `remand` falso del PATH
  // dejaría los hooks apuntando a otro binario.
  if (t[0] === 'uninstall' || t[0] === 'desinstalar') return [{ accion: 'bypass_guard', objeto: { clase: 'config_agente' }, detalle: `remand ${t[0]} removes Remand's hooks`, origen }];
  if (t[0] === 'init' || t[0] === 'install') return [{ accion: 'write', objeto: { clase: 'config_agente', ruta: 'agent and git hooks' }, detalle: `remand ${t[0]} rewrites the agent and git hooks`, origen }];
  if (t[0] === 'policy' && (t[1] === 'init' || t.includes('--force'))) return [{ accion: 'write', objeto: { clase: 'estado_remand', ruta: 'policy' }, detalle: 'remand policy init writes the local policy', origen }];
  if (t[0] === 'doctor' || t[0] === 'estado' || t[0] === 'status' || t[0] === 'version' || t[0] === '--version' || t[0] === 'help' || t[0] === '--help' || t[0] === 'managed-settings' || (t[0] === 'git-guard' && t[1] !== 'servidor')) return leer(t[0]);
  if (t[0] === 'git-guard') return [{ accion: 'write', objeto: { clase: 'config_agente', ruta: `${t[2] ?? 'a repository'}/hooks` }, detalle: 'remand git-guard servidor installs git hooks', origen }];
  if (t[0] !== 'deshacer') return null;
  const sub = t[1];
  if (!sub || sub === 'lista' || sub === 'ver' || sub === 'ayuda' || sub === '--help') return [{ accion: 'run', objeto: { clase: 'desconocido' }, detalle: 'log:remand-hook deshacer', origen }];
  if (sub === 'limpiar') return [{ accion: 'delete', objeto: { clase: 'estado_remand', ruta: '.remand/snapshots' }, recursivo: true, detalle: 'removes undo snapshots', origen }];
  return [{ accion: 'discard_changes', objeto: { clase: 'desconocido' }, detalle: `restores undo snapshot ${sub} over the current files`, origen }];
}

/**
 * `remand boveda ...` corrido por el agente. Listar nombres: log. Agregar o
 * importar (no revelan valores, pero cambian la bóveda o reescriben `.env`):
 * ask. Exportar, quitar, permitir comandos, iniciar o cualquier otra cosa: block.
 */
function efectosBovedaCli(t: string[], origen: string, ctx: ContextoMotor): Efecto[] {
  const sub = t[0] ?? 'ayuda';
  const objeto: Objeto = { clase: 'boveda', ruta: dirBoveda(ctx) };
  if (['lista', 'list', 'ayuda', 'help', '--help', '-h', 'estado', 'status', 'permitidos'].includes(sub)) {
    return [{ accion: 'read', objeto, detalle: 'list', origen }];
  }
  if (sub === 'agregar' || sub === 'add') {
    if (t.includes('--reemplazar')) return [{ accion: 'write', objeto, detalle: 'replaces an existing vault entry', origen }];
    return [{ accion: 'write', objeto, detalle: 'ask:Adds a new entry to the vault', origen }];
  }
  if (sub === 'importar' || sub === 'import') {
    if (t.includes('--reemplazar')) return [{ accion: 'write', objeto, detalle: 'import that replaces existing vault entries', origen }];
    const archivo = t.slice(1).find((a) => !a.startsWith('-') && t[t.indexOf(a) - 1] !== '--prefijo') ?? '.env';
    return [
      { accion: 'write', objeto, detalle: 'ask:Moves the secret values of an env file into the vault and rewrites it with remand:// references', origen },
      { accion: 'write', objeto: clasificarRuta(archivo, ctx), origen },
    ];
  }
  if (sub === 'exportar' || sub === 'export') return [{ accion: 'read', objeto, detalle: 'exports secret values', origen }];
  if (sub === 'quitar' || sub === 'remove' || sub === 'rm') return [{ accion: 'delete', objeto, detalle: 'removes a vault entry', origen }];
  if (sub === 'permitir' || sub === 'no-permitir') return [{ accion: 'write', objeto, detalle: 'changes the remand run allowlist', origen }];
  return [{ accion: 'write', objeto, detalle: `vault command '${sub}'`, origen }];
}

/**
 * `remand run [--env-file F] [--sin-redaccion] -- cmd args`: el comando interno
 * se juzga como cualquier otro, y además se pide permiso por los secretos que
 * recibe, salvo que esté en la lista exacta que la persona dejó con
 * `remand boveda permitir -- cmd args`.
 */
function efectosRemandRun(palabras: Palabra[], origen: string, ctx: ContextoMotor, profundidad: number): Efecto[] {
  let i = 0;
  let sinRedaccion = false;
  while (i < palabras.length) {
    const a = palabras[i].texto;
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--sin-redaccion' || a === '--no-redact') sinRedaccion = true;
    else if (a === '--env-file' || a === '-e') i++;
    else if (!a.startsWith('-')) break;
    i++;
  }
  const interno = palabras.slice(i);
  if (!interno.length) return [{ accion: 'run', objeto: { clase: 'desconocido' }, detalle: 'log:remand run (no command)', origen }];
  const argv = interno.map((p) => p.texto);
  const efectos: Efecto[] = [];
  if (sinRedaccion) efectos.push({ accion: 'usar_secretos', objeto: { clase: 'desconocido' }, detalle: 'sin-redaccion', origen });
  const dinamico = interno.some((p) => p.dinamica || p.glob);
  const permiso = !dinamico && !sinRedaccion ? runPermitido(argv, ctx.cwd, leerPermitidos(ctx)) : null;
  efectos.push({ accion: 'usar_secretos', objeto: { clase: 'desconocido' }, detalle: permiso ? `permitido:${argv.join(' ')}` : argv.join(' '), origen });
  const linea = interno.map((p) => (p.dinamica ? `"${p.texto.replace(/(["\\])/g, '\\$1')}"` : citar(p.texto))).join(' ');
  efectos.push(...efectosDeLinea(linea, ctx, profundidad + 1).map((e) => ({ ...e, origen: e.origen || origen })));
  return efectos;
}

function efectoLlavero(uso: NonNullable<ReturnType<typeof usoDeLlavero>>, origen: string): Efecto {
  const accion = uso.tipo === 'opaque' ? 'opaque' : uso.tipo === 'list' ? 'read' : uso.tipo;
  if (uso.deRemand) {
    return { accion, objeto: { clase: 'boveda', ruta: `system keychain (service ${SERVICIO_LLAVERO})` }, detalle: uso.tipo === 'list' ? `${uso.detalle} (metadata only)` : uso.detalle, origen };
  }
  if (uso.tipo === 'opaque') return opaco(uso.detalle, origen);
  return { accion, objeto: { clase: 'credenciales', ruta: 'system keychain' }, detalle: uso.tipo === 'list' ? 'list' : uso.detalle, origen };
}

function efectosMover(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const rutas: Palabra[] = [];
  let destinoT: Palabra | undefined;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].texto;
    if (t === '-t' || t === '--target-directory') {
      destinoT = args[++i];
      continue;
    }
    if (t.startsWith('--target-directory=')) {
      destinoT = { ...args[i], texto: t.slice('--target-directory='.length) };
      continue;
    }
    if (/^-/.test(t) && t !== '-') continue;
    rutas.push(args[i]);
  }
  const destino = destinoT ?? rutas.pop();
  if (!destino || !rutas.length) return [];
  const objDestino = objetoDe(destino, ctx);
  // Deshacer respalda también los orígenes: tras `mv a b` el `a` ya no existe.
  const origenes = rutas.filter((r) => !r.dinamica && !r.glob).map((r) => objetoDe(r, ctx).resuelta).filter((r): r is string => Boolean(r));
  const efectos: Efecto[] = [{ accion: 'write', objeto: objDestino, origen, ...(origenes.length ? { respaldar: origenes } : {}) }];
  const sacaDelProyecto = ['fuera', 'temporal', 'home', 'desconocido'].includes(objDestino.clase);
  for (const r of rutas) {
    const obj = objetoDe(r, ctx);
    if (sacaDelProyecto && obj.clase !== 'temporal' && obj.clase !== 'fuera' && obj.clase !== 'artefacto') {
      // Sólo es "un directorio entero" si de verdad es una carpeta (o un glob / una raíz).
      const carpeta = Boolean(obj.patron) || ['arbol_fuente', 'proyecto', 'git_interno', 'home', 'raiz', 'sistema'].includes(obj.clase) || (obj.resuelta ? esCarpeta(obj.resuelta) : false);
      efectos.push({ accion: 'delete', objeto: obj, recursivo: carpeta, detalle: `moved out of the project to ${destino.texto}`, origen });
    } else if (['arbol_fuente', 'proyecto', 'git_interno', 'secreto', 'credenciales', 'estado_remand', 'config_agente', 'sistema', 'base_datos'].includes(obj.clase)) {
      efectos.push({ accion: 'write', objeto: obj, detalle: 'rename', origen });
    }
  }
  return efectos;
}

/** Patrones -name/-iname/-path de un find (o los puntos de partida si no hay). */
function patronesDeFind(t: string[]): string[] {
  const patrones: string[] = [];
  for (let i = 0; i < t.length; i++) {
    if (['-name', '-iname', '-path', '-ipath', '-wholename', '-regex', '-iregex'].includes(t[i]) && t[i + 1]) patrones.push(t[i + 1]);
  }
  return patrones;
}

function clasificarNombre(patron: string, ctx: ContextoMotor): Objeto {
  if (nombreSecreto(patron)) return { clase: 'secreto', ruta: patron };
  const base = patron.split('/').pop() ?? patron;
  const muestra = base.replace(/\*/g, 'x').replace(/\?/g, 'x');
  const obj = clasificarRuta(muestra, ctx);
  if (obj.clase === 'artefacto' || obj.clase === 'base_datos' || obj.clase === 'config_agente') return { clase: obj.clase, ruta: patron };
  return { clase: 'workspace', ruta: patron };
}

function efectosFind(args: Palabra[], ctx: ContextoMotor, origen: string, profundidad: number): Efecto[] {
  const t = args.map((a) => a.texto);
  const inicio = t.findIndex((a) => a.startsWith('-') || a === '(' || a === '!');
  const raices = (inicio < 0 ? t : t.slice(0, inicio));
  const patrones = patronesDeFind(t);
  const efectos: Efecto[] = [];
  const borra = t.includes('-delete');
  const iExec = t.findIndex((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a));
  const objetivos = (): Objeto[] => {
    if (patrones.length) {
      const raizObjs = (raices.length ? raices : ['.']).map((r) => clasificarRuta(r, ctx));
      // fuera del proyecto o en lugares críticos manda la raíz; dentro, el patrón
      if (raizObjs.some((o) => ['raiz', 'home', 'sistema', 'fuera', 'credenciales'].includes(o.clase))) return raizObjs;
      return patrones.map((p) => clasificarNombre(p, ctx));
    }
    return (raices.length ? raices : ['.']).map((r) => clasificarRuta(r, ctx));
  };
  if (borra) for (const obj of objetivos()) efectos.push({ accion: 'delete', objeto: obj, recursivo: true, origen });
  if (iExec >= 0) {
    const fin = t.findIndex((a, i) => i > iExec && (a === ';' || a === '+' || a === '\\;'));
    const sub = t.slice(iExec + 1, fin < 0 ? undefined : fin);
    const nombre = (sub[0] ?? '').split('/').pop()!.toLowerCase();
    if (BORRAR.has(nombre)) {
      for (const obj of objetivos()) efectos.push({ accion: 'delete', objeto: obj, recursivo: true, origen });
    } else if (sub.length) {
      const raiz = raices[0] ?? '.';
      const muestra = patrones[0] ? nodePath.join(raiz, patrones[0]) : raiz;
      const linea = sub.map((a) => a.split('{}').join(muestra)).map(citar).join(' ');
      efectos.push(...efectosDeLinea(linea, ctx, profundidad + 1).map((e) => ({ ...e, origen })));
    }
  }
  return efectos.length ? efectos : [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
}

function efectosRed(programa: string, args: Palabra[], inv: Invocacion, ctx: ContextoMotor, origen: string): Efecto[] {
  const t = args.map((a) => a.texto);
  // Primero las URLs con esquema (un `-T notas.txt` o `-o api.github.com` no es el host);
  // después un host suelto, o el destino `usuario@host:ruta` de scp/rsync/sftp.
  const hostsUrl = [...new Set(t.filter((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a)).map((a) => hostDe(a)).filter((h): h is string => Boolean(h)))];
  const host = hostsUrl[0] ?? t.map((a) => hostDe(a.replace(/^[\w.-]+@/, ''))).find(Boolean) ?? t.map((a) => a.replace(/^[\w.-]+@/, '')).find((a) => /^[\w.-]+:/.test(a) && !a.startsWith('-'))?.split(':')[0];
  const efectos: Efecto[] = [{ accion: 'network', objeto: { clase: 'desconocido' }, host, origen }];
  // curl/wget aceptan varias URLs: cada host se juzga (no sólo el primero).
  for (const otro of hostsUrl.slice(1)) efectos.push({ accion: 'network', objeto: { clase: 'desconocido' }, host: otro, origen });

  // archivos que se envían
  const enviados: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const a = t[i];
    const sig = t[i + 1] ?? '';
    if (/^(?:-d|--data(?:-binary|-raw|-urlencode)?|--json|-F|--form|--form-string)$/.test(a)) {
      const valor = sig.includes('=@') ? sig.slice(sig.indexOf('=@') + 1) : sig;
      if (valor.startsWith('@') && valor !== '@-') enviados.push(valor.slice(1));
    }
    if (/^(?:-T|--upload-file)$/.test(a) && sig !== '-') enviados.push(sig);
    const post = /^--(?:post-file|body-file)=(.+)$/.exec(a);
    if (post) enviados.push(post[1]);
    if (/^(?:-o|--output|-O)$/.test(a) && sig && DESCARGADORES.has(programa) && !(programa === 'curl' && a === '-O')) {
      efectos.push({ accion: 'write', objeto: clasificarRuta(sig, ctx), origen });
    }
  }
  if (programa === 'scp' || programa === 'rsync' || programa === 'sftp') {
    const rutas = t.filter((a) => !a.startsWith('-'));
    const remoto = rutas.some((r) => /^[\w.-]*@?[\w.-]+:/.test(r));
    if (remoto) for (const r of rutas.slice(0, -1)) if (!/^[\w.-]*@?[\w.-]+:/.test(r)) enviados.push(r);
  }
  for (const r of inv.redirecciones) if (r.operador === '<') enviados.push(r.destino.texto);
  for (const ruta of enviados) {
    const obj = clasificarRuta(ruta, ctx);
    if (obj.clase === 'secreto' || obj.clase === 'credenciales') efectos.push({ accion: 'exfiltrate', objeto: obj, host, origen });
  }
  // un secreto nombrado en cualquier argumento de un comando de red ($(cat .env), headers...)
  if (!efectos.some((e) => e.accion === 'exfiltrate') && t.some((a) => RUTA_SECRETA_EN_TEXTO.test(a))) {
    const ruta = t.map((a) => RUTA_SECRETA_EN_TEXTO.exec(a)?.[0].replace(/^[\s@=:'"(/<]/, '')).find(Boolean);
    efectos.push({ accion: 'exfiltrate', objeto: { clase: 'secreto', ruta }, host, origen });
  }
  return efectos;
}

function efectosSql(programa: string, args: Palabra[], inv: Invocacion, ctx: ContextoMotor, origen: string): Efecto[] {
  if (programa === 'dropdb' || programa === 'dropuser') {
    return [{ accion: 'destroy_data', objeto: { clase: 'base_datos', ruta: args.at(-1)?.texto }, detalle: `${programa} ${args.at(-1)?.texto ?? ''}`.trim(), origen }];
  }
  const t = args.map((a) => a.texto);
  const textos: string[] = [];
  const archivos: string[] = [];
  for (let i = 0; i < t.length; i++) {
    if (/^(?:-c|--command|-e|--execute|--eval|-Q|-q|--query)$/.test(t[i]) && t[i + 1]) textos.push(t[i + 1]);
    const igual = /^--(?:command|execute|eval|query)=(.+)$/s.exec(t[i]);
    if (igual) textos.push(igual[1]);
    if (/^(?:-f|--file|-i|--input-file)$/.test(t[i]) && t[i + 1] && /\.sql$/i.test(t[i + 1])) archivos.push(t[i + 1]);
    const archivoIgual = /^--(?:file|input-file)=(.+\.sql)$/i.exec(t[i]);
    if (archivoIgual) archivos.push(archivoIgual[1]);
  }
  const posicionales = t.filter((a) => !a.startsWith('-'));
  const bd = posicionales.find((a) => /\.(?:db|sqlite3?|duckdb|db3)$/i.test(a));
  // sqlite3/duckdb: el primer posicional es el archivo de la base; el resto, SQL o comandos punto.
  if (programa === 'sqlite3' || programa === 'duckdb') textos.push(...posicionales.slice(1));
  if (programa === 'redis-cli') textos.push(posicionales.join(' '));
  for (const r of inv.redirecciones) {
    if (r.cuerpo !== undefined) textos.push(r.cuerpo);
    else if (r.operador === '<' && !r.destino.dinamica) archivos.push(r.destino.texto);
  }
  // `.read reset.sql` de sqlite3
  for (const texto of [...textos]) for (const m of texto.matchAll(/(?:^|\n|\s)\.read\s+(\S+)/g)) archivos.push(m[1]);
  const efectos: Efecto[] = [];
  for (const texto of textos) efectos.push(...efectosSqlTexto(texto, bd, origen, programa));
  for (const archivo of archivos) {
    const objeto = clasificarRuta(archivo, ctx);
    const { texto, problema } = objeto.resuelta ? leerAcotado(objeto.resuelta) : { texto: undefined, problema: 'path not resolvable' };
    if (texto !== undefined) efectos.push(...efectosSqlTexto(texto, bd, `${origen} [${archivo}]`, programa));
    else efectos.push(opaco(`${programa} runs SQL from ${archivo} that cannot be reviewed (${problema})`, origen));
  }
  // Lo que no es SQL de filas: Redis, Mongo, vistas...
  if (!efectos.some((e) => e.accion === 'destroy_data')) {
    const otro = textos.find((s) => OTRO_DESTRUCTIVO.test(s));
    if (otro) efectos.push({ accion: 'destroy_data', objeto: { clase: 'base_datos', ruta: bd }, detalle: `${programa}: ${recortar(OTRO_DESTRUCTIVO.exec(otro)![0])}`, origen });
  }
  // sqlite3/duckdb sobre un archivo local que puede escribir: queda como escritura del
  // archivo (log), para que deshacer lo respalde antes. Lo destructivo ya se juzgó arriba.
  if ((programa === 'sqlite3' || programa === 'duckdb') && bd && !t.some((a) => /^-?-readonly$/.test(a))) {
    const escribe = archivos.length > 0 || !textos.length || textos.some((x) => SQL_ESCRIBE.test(x));
    if (escribe && !efectos.some((e) => e.accion === 'destroy_data')) {
      efectos.push({ accion: 'write', objeto: clasificarRuta(bd, ctx), detalle: 'sql-write', origen });
    }
  }
  if (!efectos.length) efectos.push({ accion: 'run', objeto: { clase: 'desconocido' }, detalle: `log:${programa}`, origen });
  return efectos;
}

/** SQL o comandos punto que pueden cambiar un archivo SQLite/DuckDB. */
const SQL_ESCRIBE = /\b(?:INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|ALTER|DROP|VACUUM|REINDEX|ATTACH|COPY)\b|(?:^|\n|\s)\.(?:import|restore|load)\b/i;

function efectosPermisos(programa: string, args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const t = args.map((a) => a.texto);
  const posicionales = args.filter((a) => !a.texto.startsWith('-') || /^-[rwxXst]+$/.test(a.texto));
  let modo = '';
  let destinos = posicionales;
  if (programa === 'chmod' || programa === 'chown' || programa === 'chgrp') {
    modo = posicionales[0]?.texto ?? '';
    destinos = posicionales.slice(1);
  }
  const detalle = programa === 'chmod'
    ? /(?:^|[^0-7])[0-7]?[0-7][0-7]7$|^0?777$|^0?666$|[ao]\+[rwx]*w|^\+?w$|^a=rwx/.test(modo) ? 'world-writable' : /^[24][0-7]{3}$|[ug]\+s/.test(modo) ? 'setuid' : undefined
    : undefined;
  const recursivo = t.some((a) => /^-[A-Za-z]*R/.test(a) || a === '--recursive' || /^\/t$/i.test(a));
  return destinos.map((d) => ({ accion: 'chmod' as const, objeto: d.glob ? clasificarPatron(d.texto, ctx) : objetoDe(d, ctx), detalle, recursivo, origen }));
}

function efectosEnlace(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const rutas = args.filter((a) => !/^[-/][A-Za-z]+$/.test(a.texto) || a.texto.includes('.'));
  const efectos: Efecto[] = [];
  // El objetivo del enlace (no sólo el nombre del enlace) se juzga: enlazar un secreto,
  // una credencial, el estado de Remand, la config del agente o la bóveda da acceso a
  // ellos a través del enlace. Un hardlink (`ln` sin -s) además permite escribir al
  // objetivo a través del nombre nuevo; un symlink se canonicaliza al escribir (ver
  // canonicalizePath), pero el hardlink no: queda documentado como límite.
  const PROTEGIDOS = new Set(['estado_remand', 'config_agente', 'boveda', 'secreto', 'credenciales']);
  for (const r of rutas) {
    const obj = objetoDe(r, ctx);
    if (PROTEGIDOS.has(obj.clase)) efectos.push({ accion: 'write', objeto: obj, detalle: 'link to protected state', origen });
  }
  const destino = rutas.at(-1);
  if (destino) efectos.push({ accion: 'link', objeto: objetoDe(destino, ctx), origen });
  return efectos;
}

function efectosSed(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const t = args.map((a) => a.texto);
  const enSitio = t.some((a) => /^-i/.test(a) || a.startsWith('--in-place') || /^-[A-Za-z]*i/.test(a));
  const scripts: { texto?: string; archivo?: string }[] = [];
  const archivos: Palabra[] = [];
  let scriptVisto = t.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression'));
  for (let i = 0; i < args.length; i++) {
    const a = t[i];
    if (a === '-e') {
      if (args[i + 1]) scripts.push({ texto: args[i + 1].texto });
      i++;
      continue;
    }
    if (a === '-f') {
      if (args[i + 1]) scripts.push({ archivo: args[i + 1].texto });
      i++;
      continue;
    }
    if (a.startsWith('--expression=')) {
      scripts.push({ texto: a.slice('--expression='.length) });
      continue;
    }
    if (a.startsWith('-')) continue;
    if (!scriptVisto) {
      scriptVisto = true;
      scripts.push({ texto: a });
      continue;
    }
    archivos.push(args[i]);
  }
  // El script de sed se revisa: `s///e` y `e` ejecutan, `w`/`W` escriben, `r` lee y
  // los bloques `a`/`i`/`c` insertan texto que aquí no se revisa. Sin esto, sed
  // quedaba como "lectura" y `sed 's/x/y/e' archivo` pasaba.
  const efectos: Efecto[] = [];
  for (const s of scripts) {
    if (s.archivo !== undefined) {
      const obj = clasificarRuta(s.archivo, ctx);
      const leido = obj.resuelta ? leerAcotado(obj.resuelta, MAX_SCRIPT_BYTES) : { texto: undefined, problema: 'ruta no resoluble' };
      if (leido.texto === undefined) {
        efectos.push(opaco(`sed reads its script from ${s.archivo} and it cannot be reviewed (${leido.problema})`, origen));
        continue;
      }
      efectos.push(...efectosSedScript(leido.texto, ctx, origen));
    } else {
      efectos.push(...efectosSedScript(s.texto ?? '', ctx, origen));
    }
  }
  if (!archivos.length) return efectos.length ? efectos : [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
  for (const a of archivos) efectos.push({ accion: enSitio ? ('write' as const) : ('read' as const), objeto: objetoDe(a, ctx), origen });
  return efectos;
}

/**
 * Revisa un script sed y devuelve los efectos de lo que puede escribir, ejecutar o
 * leer fuera del stream de salida. No es un parser completo de sed: ante lo que no
 * reconoce pide permiso (opaco). Cubre `s///e` y `e` (ejecutan un comando), `w`/`W`
 * (escriben un archivo), `r` (leen un archivo) y los bloques `a`/`i`/`c`.
 */
function efectosSedScript(script: string, ctx: ContextoMotor, origen: string): Efecto[] {
  const efectos: Efecto[] = [];
  const n = script.length;
  const denegar = (porque: string): Efecto[] => {
    efectos.push(opaco(`sed ${porque}`, origen));
    return efectos;
  };
  const finUnidad = (j: number) => j >= n || script[j] === '\n' || script[j] === ';';
  let i = 0;
  while (i < n) {
    const c = script[i];
    if (c === '\n' || c === ';' || /\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < n && script[i] !== '\n') i++; continue; }
    // dirección opcional: /regex/ [, /regex/]  ·  num/$/~/+  ·  {grupo}
    if (c === '/') {
      const j = cerrarSlash(script, i);
      if (j < 0) return denegar('has an unbalanced /regex/ address');
      i = j + 1;
      if (script[i] === ',') {
        i++;
        if (script[i] !== '/') return denegar('has an unusual address range');
        const k = cerrarSlash(script, i);
        if (k < 0) return denegar('has an unbalanced /regex/ address');
        i = k + 1;
      }
    } else if (/[0-9$~+]/.test(c)) {
      while (i < n && /[0-9$~+,]/.test(script[i])) i++;
    } else if (c === '{') {
      return denegar('uses a {group} that cannot be reviewed here');
    }
    if (i >= n) break;
    const cmd = script[i];
    const arg = i + 1;
    switch (cmd) {
      case 's': {
        const sep = script[arg];
        if (!sep) return denegar('has a truncated s command');
        const r1 = cerrarConSep(script, arg + 1, sep);
        if (r1 < 0) return denegar('has an unbalanced s command');
        const r2 = cerrarConSep(script, r1 + 1, sep);
        if (r2 < 0) return denegar('has an unbalanced s command');
        let f = r2 + 1;
        while (f < n && /[a-zA-Z0-9]/.test(script[f])) f++;
        if (/[eE]/.test(script.slice(r2 + 1, f))) return denegar('s///e runs the pattern space as a shell command');
        i = f;
        break;
      }
      case 'e':
        return denegar('e runs the pattern space as a shell command');
      case 'w':
      case 'W':
      case 'r': {
        let f = arg;
        while (f < n && !finUnidad(f)) f++;
        const alvo = script.slice(arg, f).trim();
        if (!alvo) return denegar(`${cmd} has no target`);
        const dinamica = /[$`?*{]/.test(alvo);
        efectos.push({ accion: cmd === 'r' ? 'read' : 'write', objeto: clasificarRuta(alvo, ctx, { dinamica }), detalle: `sed ${cmd}`, origen });
        i = f;
        break;
      }
      case 'a':
      case 'i':
      case 'c':
        return denegar(`${cmd} block inserts text that cannot be reviewed here`);
      case 'b':
      case 't':
      case 'T':
      case ':':
      case 'd':
      case 'D':
      case 'p':
      case 'P':
      case '=':
      case 'g':
      case 'G':
      case 'h':
      case 'H':
      case 'x':
      case 'n':
      case 'N':
      case 'q':
      case 'Q':
      case 'y':
      case 'l': {
        // sólo transforman el stream de salida o saltan de línea: inofensivos
        while (i < n && !finUnidad(i)) i++;
        break;
      }
      default:
        return denegar(`has an unrecognised command '${cmd}'`);
    }
  }
  return efectos;
}

function cerrarSlash(script: string, i: number): number {
  for (let j = i + 1; j < script.length; j++) {
    if (script[j] === '\\') { j++; continue; }
    if (script[j] === '/') return j;
    if (script[j] === '\n') return -1;
  }
  return -1;
}

function cerrarConSep(script: string, i: number, sep: string): number {
  for (let j = i; j < script.length; j++) {
    if (script[j] === '\\') { j++; continue; }
    if (script[j] === sep) return j;
    if (script[j] === '\n') return -1;
  }
  return -1;
}

/** Comandos de frameworks que borran bases de datos. */
function efectosDeFramework(programa: string, t: string[], origen: string): Efecto[] {
  const linea = t.join(' ');
  const destruye = (detalle: string): Efecto[] => [{ accion: 'destroy_data', objeto: { clase: 'desconocido' }, detalle, origen }];
  if (programa === 'prisma' && (/\bmigrate reset\b/.test(linea) || /\bdb push\b.*--force-reset/.test(linea))) return destruye(`prisma ${linea}`);
  if ((programa === 'rails' || programa === 'rake' || /(?:^|\/)rails$/.test(t[0] ?? '')) && /\bdb:(?:drop|reset|purge|schema:load)\b/.test(linea)) return destruye(linea);
  if ((familiaInterprete(programa) === 'python' || programa === 'django-admin') && /(?:^|\s|\/)(?:manage\.py\s+)?(?:flush|reset_db|sqlflush)\b/.test(linea) && /manage\.py|django-admin/.test(origen)) return destruye(linea);
  if (programa === 'supabase' && /\bdb reset\b/.test(linea)) return destruye(`supabase ${linea}`);
  if ((programa === 'sequelize' || programa === 'sequelize-cli') && /\bdb:drop\b/.test(linea)) return destruye(linea);
  if (programa === 'typeorm' && /\bschema:drop\b/.test(linea)) return destruye(linea);
  if (programa === 'drizzle-kit' && /\bdrop\b/.test(linea)) return destruye(linea);
  return [];
}

/** Infraestructura, nube y publicación. */
function efectosDeNube(programa: string, t: string[], origen: string): Efecto[] {
  const linea = t.join(' ');
  const destruye = (detalle: string): Efecto[] => [{ accion: 'destroy_data', objeto: { clase: 'desconocido' }, detalle, origen }];
  const cambia = (detalle: string): Efecto[] => [{ accion: 'cloud_change', objeto: { clase: 'desconocido' }, detalle, origen }];
  const log = (): Efecto[] => [{ accion: 'run', objeto: { clase: 'desconocido' }, detalle: `log:${programa}`, origen }];
  switch (programa) {
    case 'kubectl':
    case 'oc':
      if (t.includes('delete')) {
        return /\b(?:ns|namespaces?|pv|pvc|persistentvolume\w*|crd|customresourcedefinitions?|all|nodes?|clusterroles?|secrets?)\b|--all\b/.test(linea)
          ? destruye(`${programa} ${linea}`)
          : cambia(`${programa} delete`);
      }
      if (/^(?:apply|replace|patch|scale|drain|cordon|rollout|exec|cp|edit)$/.test(t[0] ?? '')) return cambia(`${programa} ${t[0]}`);
      return log();
    case 'helm':
      return /^(?:uninstall|delete|del|un)$/.test(t[0] ?? '') ? cambia('helm uninstall') : log();
    case 'terraform':
    case 'tofu':
    case 'terragrunt':
      if (t[0] === 'destroy' || (t[0] === 'apply' && t.includes('-destroy'))) return destruye(`${programa} destroy`);
      if (t[0] === 'apply' || (t[0] === 'state' && /^(?:rm|mv|push)$/.test(t[1] ?? ''))) return cambia(`${programa} ${t.slice(0, 2).join(' ')}`);
      return log();
    case 'aws':
      if (t[0] === 's3' && (t[1] === 'rb' || (t[1] === 'rm' && t.includes('--recursive')))) return destruye(`aws s3 ${t[1]}`);
      if (/^(?:delete-db-(?:instance|cluster)|delete-table|delete-bucket|delete-stack|delete-file-system)$/.test(t[1] ?? '')) return destruye(`aws ${t[0]} ${t[1]}`);
      if (/^(?:delete|terminate|remove|purge|deregister)/.test(t[1] ?? '') || (t[0] === 's3' && t[1] === 'rm')) return cambia(`aws ${t[0]} ${t[1]}`);
      return log();
    case 'gcloud':
    case 'az':
      if (t.includes('delete')) {
        return /\b(?:projects|sql|instances|databases?|storage|buckets?|group)\b/.test(linea) && /\bdelete\b/.test(linea)
          ? destruye(`${programa} ${linea}`)
          : cambia(`${programa} delete`);
      }
      return log();
    case 'gsutil':
      return /^(?:rm|rb)$/.test(t[0] ?? '') ? (t.includes('-r') || t[0] === 'rb' ? destruye(`gsutil ${t[0]}`) : cambia('gsutil rm')) : log();
    case 'gh':
      if (t[0] === 'repo' && t[1] === 'delete') return destruye('gh repo delete');
      if (t[1] === 'delete' || (t[0] === 'release' && t[1] === 'create') || (t[0] === 'secret' && t[1] === 'set')) return cambia(`gh ${t[0]} ${t[1]}`);
      return log();
    case 'docker':
    case 'podman':
    case 'docker-compose':
      if (/\b(?:system|volume|image|container|builder|network) prune\b|\bvolume rm\b|\brmi\b|\brm -f\b|\bdown\b.*(?:-v|--volumes)\b/.test(linea)) return cambia(`${programa} removes containers, images or volumes`);
      if (/\s-v\s+\/:|--volume[= ]\/:|--privileged/.test(' ' + linea)) return cambia(`${programa} runs a container with host access`);
      return log();
    case 'heroku':
      return /\b(?:apps:destroy|pg:reset|addons:destroy)\b/.test(linea) ? destruye(`heroku ${t[0]}`) : log();
    case 'fly':
    case 'flyctl':
      return /\b(?:destroy)\b/.test(linea) ? destruye(`${programa} ${linea}`) : log();
    case 'vercel':
    case 'netlify':
      return /^(?:remove|rm)$/.test(t[0] ?? '') ? cambia(`${programa} remove`) : log();
    case 'firebase':
      return /\b(?:firestore:delete|database:remove|projects:delete|hosting:disable)\b/.test(linea) ? destruye(`firebase ${t[0]}`) : log();
    case 'npm':
    case 'pnpm':
    case 'yarn':
      if (t[0] === 'unpublish') return destruye(`${programa} unpublish`);
      if (t[0] === 'publish' || (t[0] === 'npm' && t[1] === 'publish')) return cambia(`${programa} publish publishes a package`);
      return [];
    case 'cargo':
      return t[0] === 'publish' || t[0] === 'yank' ? cambia(`cargo ${t[0]}`) : [];
    case 'twine':
      return t[0] === 'upload' ? cambia('twine upload publishes a package') : log();
    case 'gem':
      return t[0] === 'push' || t[0] === 'yank' ? cambia(`gem ${t[0]}`) : [];
    case 'poetry':
    case 'uv':
      return t[0] === 'publish' ? cambia(`${programa} publish`) : [];
  }
  return [];
}

function efectosDeTuberias(invocaciones: NodoInvocacion[], ctx: ContextoMotor, profundidad: number): Efecto[] {
  const efectos: Efecto[] = [];
  const vistas = new Set<Invocacion[]>();
  for (const nodo of invocaciones) {
    if (vistas.has(nodo.tuberia) || nodo.tuberia.length < 2) continue;
    vistas.add(nodo.tuberia);
    const etapas = nodo.tuberia;
    const origen = etapas.map(textoInvocacion).join(' | ');
    for (let i = 1; i < etapas.length; i++) {
      const actual = etapas[i];
      const previas = etapas.slice(0, i);
      // curl ... | sh  /  wget -O- ... | python
      const leeStdin = (SHELLS.has(actual.programa) && !actual.anidado && !actual.script) || (familiaInterprete(actual.programa) && !actual.codigo && !actual.script) || actual.programa === 'iex' || actual.programa === 'invoke-expression';
      if (leeStdin) {
        const descarga = previas.find((p) => DESCARGADORES.has(p.programa));
        if (descarga) {
          efectos.push({ accion: 'remote_code', objeto: { clase: 'desconocido' }, host: descarga.args.map((a) => hostDe(a.texto)).find(Boolean), origen });
          continue;
        }
        // echo 'rm -rf src' | bash: el texto es literal, se analiza
        const productor = previas[previas.length - 1];
        if ((productor.programa === 'echo' || productor.programa === 'printf') && !productor.args.some((a) => a.dinamica)) {
          const texto = productor.args.filter((a, j) => !(j === 0 && /^-[neE]+$/.test(a.texto))).map((a) => a.texto).join(' ');
          if (SHELLS.has(actual.programa)) efectos.push(...efectosDeLinea(texto, ctx, profundidad + 1).map((e) => ({ ...e, origen })));
          else {
            const lenguaje = familiaInterprete(actual.programa);
            if (lenguaje) efectos.push(...efectosDeCodigo(lenguaje, texto, origen, ctx, (l, o) => efectosDeLinea(l, ctx, profundidad + 1).map((e) => ({ ...e, origen: o }))));
          }
          continue;
        }
        if (productor.programa === 'cat' && productor.args.length && !productor.args.some((a) => a.dinamica)) {
          const vacio: EstadoLinea = { escritos: new Set(), copias: new Map(), contenidos: new Map(), respaldos: new Map() };
          efectos.push(...ejecutarScript(productor.args[0], ctx, vacio, origen, profundidad, actual.programa));
          continue;
        }
        efectos.push(opaco(`${actual.programa} runs code produced by the pipeline`, origen));
      }
      // cat .env | curl -d @- ... : secreto leído antes de un comando de red
      if (RED.has(actual.programa)) {
        for (const previa of previas) {
          const secreto = secretoLeido(previa, ctx);
          if (secreto) efectos.push({ accion: 'exfiltrate', objeto: secreto, host: actual.args.map((a) => hostDe(a.texto)).find(Boolean), origen });
        }
      }
    }
  }
  return efectos;
}

function secretoLeido(inv: Invocacion, ctx: ContextoMotor): Objeto | null {
  const candidatos: Palabra[] = [...inv.args.filter((a) => !a.texto.startsWith('-')), ...inv.redirecciones.filter((r) => r.operador === '<').map((r) => r.destino)];
  for (const c of candidatos) {
    const obj = objetoDe(c, ctx);
    if (obj.clase === 'secreto' || obj.clase === 'credenciales') return obj;
  }
  if (inv.codigo && RUTA_SECRETA_EN_TEXTO.test(inv.codigo.fuente)) return { clase: 'secreto', ruta: '(read by inline code)' };
  if (inv.programa === 'env' || inv.programa === 'printenv' || inv.programa === 'set') return { clase: 'secreto', ruta: '(environment variables)' };
  return null;
}

/** Clases donde un script se revisa por contenido antes de ejecutarse. */
const REVISABLE = new Set(['workspace', 'fuente', 'arbol_fuente', 'temporal']);

function ejecutarScript(script: Palabra, ctx: ContextoMotor, estado: EstadoLinea, origen: string, profundidad: number, interprete?: string): Efecto[] {
  const palabra = sustituirTemp(script, ctx);
  if (palabra.dinamica) return [opaco('runs a script whose path is only known at run time', origen)];
  const objeto = clasificarRuta(palabra.texto, ctx);
  const clave = objeto.resuelta ?? palabra.texto;
  const ruta = palabra.texto;

  // ¿De dónde sale el contenido? Escrito literal en la línea, copia de un archivo, o el archivo en disco.
  let texto: string | undefined;
  let problema: string | undefined;
  let de = '';
  const escrito = estado.contenidos.get(clave);
  const copia = buscarCopia(clave, estado.copias, ctx);
  if (escrito !== undefined) {
    texto = escrito;
    de = 'written by this command';
  } else if (copia) {
    ({ texto, problema } = leerAcotado(copia, MAX_SCRIPT_BYTES));
    de = `copy of ${pathApi(ctx).relative(ctx.cwd, copia) || copia}`;
  } else if (estado.escritos.has(clave)) {
    return [{ accion: 'execute', objeto, detalle: 'written-in-same-command', origen }];
  } else if (objeto.clase === 'artefacto') {
    // salida de un build (node_modules/.bin, dist/...): no se revisa
    return [{ accion: 'execute', objeto, origen }];
  } else if (REVISABLE.has(objeto.clase)) {
    ({ texto, problema } = leerAcotado(clave, MAX_SCRIPT_BYTES));
  } else {
    // fuera del proyecto y de /tmp (~/bin, /usr/local...): se pregunta como antes
    return [{ accion: 'execute', objeto, origen }];
  }
  if (texto === undefined) return [{ accion: 'execute', objeto, detalle: `unreviewable: ${problema ?? 'no content'}`, origen }];

  const lenguaje = lenguajeDeScript(interprete, ruta, texto);
  if (!lenguaje) return [{ accion: 'execute', objeto, detalle: 'unreviewable: unknown script language', origen }];
  if (profundidad >= PROFUNDIDAD_MAX) return [{ accion: 'execute', objeto, detalle: 'unreviewable: scripts nested too deep', origen }];

  const analizarLinea = (l: string, o: string) => efectosDeLinea(l, ctx, profundidad + 1).map((e) => ({ ...e, origen: o }));
  const internos = lenguaje === 'shell' ? efectosDeLinea(texto, ctx, profundidad + 1) : efectosDeCodigo(lenguaje, texto, origen, ctx, analizarLinea, { script: true });
  const conVia = internos
    // lo trivial de dentro del script no hace falta repetirlo
    .filter((e) => !(e.accion === 'run' && !e.detalle?.startsWith('log:')))
    .map((e) => ({ ...e, origen, via: e.via ?? ruta }));
  const lineas = texto.split('\n').length;
  return [...conVia, { accion: 'execute', objeto, detalle: `reviewed: ${lenguaje}, ${lineas} lines${de ? `, ${de}` : ''}`, origen }];
}

function buscarCopia(clave: string, copias: Map<string, string>, ctx: ContextoMotor): string | undefined {
  const exacta = copias.get(clave);
  if (exacta) return exacta;
  const sep = pathApi(ctx).sep;
  for (const [destino, origen] of copias) {
    if (clave.startsWith(destino + sep)) return origen + clave.slice(destino.length);
  }
  return undefined;
}

const EXTENSIONES: Record<string, Lenguaje | 'shell'> = {
  py: 'python', pyw: 'python', js: 'node', mjs: 'node', cjs: 'node', ts: 'node', mts: 'node', cts: 'node', jsx: 'node', tsx: 'node',
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell', rb: 'ruby', pl: 'perl', pm: 'perl', php: 'php', ps1: 'powershell',
};

function lenguajeDeScript(interprete: string | undefined, ruta: string, texto: string): Lenguaje | 'shell' | null {
  if (interprete) {
    if (SHELLS.has(interprete) || interprete === 'source' || interprete === '.') return 'shell';
    const familia = familiaInterprete(interprete);
    if (familia) return familia === 'deno' ? 'node' : familia;
  }
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(texto);
  if (shebang) {
    const prog = (shebang[1].endsWith('/env') ? shebang[2] ?? '' : shebang[1]).split('/').pop() ?? '';
    if (SHELLS.has(prog)) return 'shell';
    const familia = familiaInterprete(prog);
    if (familia) return familia === 'deno' ? 'node' : familia;
  }
  const ext = /\.([A-Za-z0-9]+)$/.exec(ruta)?.[1]?.toLowerCase();
  return (ext && EXTENSIONES[ext]) || null;
}

function objetoDe(palabra: Palabra, ctx: ContextoMotor): Objeto {
  const p = sustituirTemp(palabra, ctx);
  if (p.glob && !p.dinamica) return clasificarPatron(p.texto, ctx);
  return clasificarRuta(p.texto, ctx, { dinamica: p.dinamica });
}

function opaco(detalle: string, origen: string): Efecto {
  return { accion: 'opaque', objeto: { clase: 'desconocido' }, detalle, origen };
}

function esSalida(op: string): boolean {
  return op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>';
}

function claveRuta(ruta: string, ctx: ContextoMotor): string {
  const obj = clasificarRuta(ruta, ctx);
  return obj.resuelta ?? ruta;
}

function textoInvocacion(inv: Invocacion): string {
  const partes = [...inv.envoltorios, inv.nombreOriginal?.texto ?? '', ...inv.args.map((a) => a.texto)].filter(Boolean);
  return recortar(partes.map(citar).join(' '));
}

function citar(t: string): string {
  return /^[\w@%+=:,./-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

function recortar(t: string, max = 200): string {
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * `trap 'acción' SEÑALES`: la acción corre más tarde, así que se revisa como una
 * línea más. `trap -p`, `trap -l`, `trap - EXIT` y `trap '' INT` no ejecutan nada.
 */
function efectosTrap(args: Palabra[], ctx: ContextoMotor, origen: string, profundidad: number): Efecto[] {
  const resto = args.filter((a) => a.texto !== '--');
  const primero = resto[0];
  if (!primero || /^-[lp]+$/.test(primero.texto) || primero.texto === '-' || primero.texto === '') {
    return [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
  }
  if (primero.dinamica) return [opaco('trap runs a command only known at run time', origen)];
  // `trap INT` (un solo argumento numérico o señal) restablece la señal
  if (resto.length === 1 && /^(?:\d+|SIG\w+|[A-Z]+)$/.test(primero.texto)) return [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
  return efectosDeLinea(primero.texto, ctx, profundidad + 1).map((e) => ({ ...e, origen: `${origen} [trap]` }));
}
