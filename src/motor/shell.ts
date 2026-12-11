/**
 * Efectos de una línea de shell: lector -> invocaciones -> efectos.
 */
import { leer, SHELLS, type Invocacion, type NodoInvocacion, type Palabra } from '../lector/index.js';
import { familiaInterprete } from '../lector/interpretes.js';
import { efectosDeCodigo, hostDe } from './codigo.js';
import { efectosGit } from './git.js';
import { clasificarPatron, clasificarRuta, nombreSecreto } from './objetos.js';
import type { ContextoMotor, Efecto, Objeto } from './tipos.js';

const PROFUNDIDAD_MAX = 6;

/** Herramientas que sólo leen o calculan: allow. */
const LECTURA = new Set([
  'ls', 'll', 'dir', 'cat', 'bat', 'batcat', 'head', 'tail', 'less', 'more', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'fd', 'fdfind', 'tree', 'stat', 'file', 'du', 'df', 'pwd', 'echo', 'printf', 'which', 'whereis', 'type', 'whoami', 'id',
  'uname', 'hostname', 'date', 'printenv', 'ps', 'pgrep', 'uptime', 'free', 'diff', 'cmp', 'comm', 'sort', 'uniq', 'cut', 'tr',
  'paste', 'column', 'jq', 'yq', 'awk', 'gawk', 'mawk', 'basename', 'dirname', 'realpath', 'readlink', 'true', 'false', 'test',
  '[', '[[', 'sleep', 'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'alias', 'history', 'man', 'help', 'nl', 'od', 'xxd',
  'hexdump', 'strings', 'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'md5', 'base64', 'seq', 'cal', 'locale', 'lsof', 'nproc',
  'getconf', 'fold', 'fmt', 'expand', 'unexpand', 'wait', 'read', ':', 'env', 'tput', 'clear', 'stty', 'tac', 'rev', 'look',
  'join', 'split', 'csplit', 'iconv', 'numfmt', 'factor', 'expr', 'bc', 'dc', 'cksum', 'sum', 'xmllint', 'tldr', 'command',
  'hash', 'ulimit', 'umask', 'shopt', 'source', '.', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'zgrep', 'git-lfs', 'lsb_release',
  'sw_vers', 'arch', 'lscpu', 'lsblk', 'ss', 'netstat', 'ip', 'ifconfig', 'dig', 'nslookup', 'host', 'ping', 'traceroute',
  'top', 'htop', 'vmstat', 'iostat', 'watch', 'yes', 'tee', 'mkdir', 'touch', 'cp', 'install', 'kill', 'pkill', 'killall',
  'open', 'xdg-open', 'code', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'bzip2', 'xz', 'unxz', '7z', 'patch',
]);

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

const BORRAR = new Set(['rm', 'unlink', 'shred', 'srm', 'trash', 'trash-put', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'rimraf', 'truncate']);
const RED = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'sftp', 'scp', 'rsync', 'ssh', 'aria2c', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const DESCARGADORES = new Set(['curl', 'wget', 'http', 'https', 'xh', 'aria2c', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const DISCO = /^(?:mkfs(?:\..+)?|mke2fs|fdisk|sfdisk|gdisk|parted|wipefs|format|diskpart|blkdiscard)$/;
const SQL = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'cockroach', 'clickhouse-client', 'mongosh', 'mongo', 'redis-cli', 'duckdb']);
const SQL_DESTRUCTIVO = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|COLLECTION|OWNED|VIEW|MATERIALIZED\s+VIEW)|TRUNCATE\b|DELETE\s+FROM\s+[\w."`\[\]]+\s*(?:;|$)|UPDATE\s+[\w."`\[\]]+\s+SET\s+(?:(?!\bWHERE\b)[^;])*(?:;|$)|FLUSHALL|FLUSHDB|\.dropDatabase\s*\(|\.drop\s*\(|deleteMany\s*\(\s*\{\s*\}\s*\))/i;
const RUTA_SECRETA_EN_TEXTO = /(?:^|[\s@=:'"(/<])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.aws\/credentials|\.ssh\/[\w.-]+|\.npmrc|\.netrc|\.pgpass|[\w.-]+\.pem|[\w.-]+\.key)(?=$|[\s'")|;&])/;

export function efectosDeLinea(linea: string, ctx: ContextoMotor, profundidad = 0): Efecto[] {
  const origenLinea = recortar(linea);
  if (profundidad > PROFUNDIDAD_MAX) return [opaco('nesting too deep', origenLinea)];
  const lectura = leer(linea);
  const efectos: Efecto[] = [];
  if (lectura.problemas.length) efectos.push(opaco(`could not fully parse the command (${lectura.problemas[0]})`, origenLinea));

  // Rutas escritas en la misma línea: un script recién escrito no fue revisado.
  const escritos = new Set<string>();
  for (const nodo of lectura.invocaciones) {
    for (const r of nodo.invocacion.redirecciones) if (esSalida(r.operador)) escritos.add(claveRuta(r.destino.texto, ctx));
    if (nodo.invocacion.programa === 'tee' || nodo.invocacion.programa === 'cp' || nodo.invocacion.programa === 'mv') {
      const destinos = nodo.invocacion.args.filter((a) => !a.texto.startsWith('-'));
      for (const d of nodo.invocacion.programa === 'tee' ? destinos : destinos.slice(-1)) escritos.add(claveRuta(d.texto, ctx));
    }
  }

  for (const nodo of lectura.invocaciones) {
    efectos.push(...efectosDeInvocacion(nodo, ctx, escritos, profundidad));
  }
  efectos.push(...efectosDeTuberias(lectura.invocaciones, ctx, profundidad));
  return efectos;
}

function efectosDeInvocacion(nodo: NodoInvocacion, ctx: ContextoMotor, escritos: Set<string>, profundidad: number): Efecto[] {
  const inv = nodo.invocacion;
  const origen = textoInvocacion(inv);
  const efectos: Efecto[] = [];

  for (const r of inv.redirecciones) {
    if (r.operador === '>&' || r.operador === '<&' || r.destino.texto.startsWith('&')) continue;
    if (esSalida(r.operador)) efectos.push({ accion: 'write', objeto: objetoDe(r.destino, ctx), origen });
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

  efectos.push(...efectosDePrograma(inv, inv.programa, inv.args, nodo, ctx, escritos, profundidad, origen));
  return efectos;
}

function efectosDePrograma(
  inv: Invocacion,
  programa: string,
  args: Palabra[],
  nodo: NodoInvocacion,
  ctx: ContextoMotor,
  escritos: Set<string>,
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
    if (inv.script) return [...efectos, ejecutarScript(inv.script, ctx, escritos, origen)];
    if (nodo.posicion > 0) return efectos; // lee de la tubería: se juzga en efectosDeTuberias
    if (programa === 'cmd' || programa === 'eval') return [...efectos, opaco(`${programa} without a command`, origen)];
    return [...efectos, opaco('interactive shell', origen)];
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
      return efectosDePrograma({ ...inv, programa: nombre, args: resto }, nombre, resto, nodo, ctx, escritos, profundidad, origen);
    }
  }

  // Intérpretes
  if (inv.codigo) {
    efectos.push(...efectosDeCodigo(inv.codigo.lenguaje, inv.codigo.fuente, origen, ctx, (linea, o) => efectosDeLinea(linea, ctx, profundidad + 1).map((e) => ({ ...e, origen: o }))));
    if (inv.codigo.dinamico) efectos.push(opaco('inline code is only known at run time', origen));
    return efectos;
  }
  if (familiaInterprete(programa) || programa === 'source' || programa === '.') {
    if (inv.script) {
      const marco = efectosDeFramework(programa, [inv.script.texto, ...t.slice(t.indexOf(inv.script.texto) + 1)], origen);
      if (marco.length) return marco;
      return [ejecutarScript(inv.script, ctx, escritos, origen)];
    }
    const m = t.indexOf('-m');
    if (m >= 0 && t[m + 1]) return [run(`log:${programa} -m ${t[m + 1]}`)];
    if (t.some((a) => /^(?:-V|--version|-h|--help)$/.test(a))) return [run()];
    if (nodo.posicion > 0) return []; // lee código de la tubería
    return [opaco(`${programa} without a script reads code from stdin`, origen)];
  }
  if (inv.script) return [ejecutarScript(inv.script, ctx, escritos, origen)];
  if (inv.nombreOriginal && /[\\/]/.test(inv.nombreOriginal.texto) && !LECTURA.has(programa) && !DESARROLLO.has(programa) && !BORRAR.has(programa) && programa !== 'git') {
    // ./deploy.sh, bin/tool: ejecutar un archivo
    return [ejecutarScript(inv.nombreOriginal, ctx, escritos, origen)];
  }

  if (BORRAR.has(programa)) return efectosBorrar(programa, args, nodo, ctx, origen);
  if (programa === 'mv' || programa === 'move' || programa === 'move-item' || programa === 'rename' || programa === 'ren') return efectosMover(args, ctx, origen);
  if (programa === 'git') return efectosGit(args, ctx, origen);
  if (programa === 'find') return efectosFind(args, ctx, origen, profundidad);
  if (RED.has(programa)) return efectosRed(programa, args, inv, ctx, origen);
  if (SQL.has(programa) || programa === 'dropdb' || programa === 'dropuser') return efectosSql(programa, args, inv, origen);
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
  const nube = efectosDeNube(programa, t, origen);
  if (nube.length) return nube;

  // Lectura / escritura de archivos con herramientas conocidas
  if (programa === 'tee' || programa === 'touch' || programa === 'mkdir') {
    return args.filter((a) => !a.texto.startsWith('-')).map((a) => ({ accion: 'write' as const, objeto: objetoDe(a, ctx), origen }));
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
    // lecturas de archivos nombrados: un secreto se registra; credenciales piden permiso
    for (const a of args) {
      if (a.texto.startsWith('-') || !/[\\/.]/.test(a.texto)) continue;
      const obj = objetoDe(a, ctx);
      if (obj.clase === 'secreto' || obj.clase === 'credenciales') efectos.push({ accion: 'read', objeto: obj, origen });
    }
    return efectos.length ? efectos : [run()];
  }
  if (DESARROLLO.has(programa)) return [run(`log:${programa}`)];
  return [opaco(`unknown program '${programa}'`, origen)];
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
  return destinos.map((d) => ({ accion: 'delete' as const, objeto: d.glob ? clasificarPatron(d.texto, ctx) : objetoDe(d, ctx), recursivo, origen }));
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
  const efectos: Efecto[] = [{ accion: 'write', objeto: objDestino, origen }];
  const sacaDelProyecto = ['fuera', 'temporal', 'home', 'desconocido'].includes(objDestino.clase);
  for (const r of rutas) {
    const obj = r.glob ? clasificarPatron(r.texto, ctx) : objetoDe(r, ctx);
    if (sacaDelProyecto && obj.clase !== 'temporal' && obj.clase !== 'fuera' && obj.clase !== 'artefacto') {
      efectos.push({ accion: 'delete', objeto: obj, recursivo: true, detalle: 'moved out of the project', origen });
    } else if (['arbol_fuente', 'proyecto', 'git_interno', 'secreto', 'credenciales', 'estado_remand', 'config_agente', 'sistema'].includes(obj.clase)) {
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
  if (obj.clase === 'artefacto') return { clase: 'artefacto', ruta: patron };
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
      const muestra = patrones[0] ?? raices[0] ?? '.';
      const linea = sub.map((a) => (a === '{}' ? muestra : a)).map(citar).join(' ');
      efectos.push(...efectosDeLinea(linea, ctx, profundidad + 1).map((e) => ({ ...e, origen })));
    }
  }
  return efectos.length ? efectos : [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
}

function efectosRed(programa: string, args: Palabra[], inv: Invocacion, ctx: ContextoMotor, origen: string): Efecto[] {
  const t = args.map((a) => a.texto);
  const host = t.map((a) => hostDe(a.replace(/^[\w.-]+@/, ''))).find(Boolean) ?? t.find((a) => /^[\w.-]+:/.test(a) && !a.startsWith('-'))?.split(':')[0];
  const efectos: Efecto[] = [{ accion: 'network', objeto: { clase: 'desconocido' }, host, origen }];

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

function efectosSql(programa: string, args: Palabra[], inv: Invocacion, origen: string): Efecto[] {
  if (programa === 'dropdb' || programa === 'dropuser') {
    return [{ accion: 'destroy_data', objeto: { clase: 'desconocido', ruta: args.at(-1)?.texto }, detalle: `${programa} ${args.at(-1)?.texto ?? ''}`.trim(), origen }];
  }
  const t = args.map((a) => a.texto);
  const textos: string[] = [];
  for (let i = 0; i < t.length; i++) {
    if (/^(?:-c|--command|-e|--execute|--eval|-Q|-q|--query)$/.test(t[i]) && t[i + 1]) textos.push(t[i + 1]);
    const igual = /^--(?:command|execute|eval|query)=(.+)$/s.exec(t[i]);
    if (igual) textos.push(igual[1]);
  }
  if (programa === 'sqlite3' || programa === 'duckdb' || programa === 'redis-cli') textos.push(t.filter((a) => !a.startsWith('-')).join(' '));
  for (const r of inv.redirecciones) if (r.cuerpo !== undefined) textos.push(r.cuerpo);
  const destructivo = textos.find((s) => SQL_DESTRUCTIVO.test(s));
  if (destructivo) {
    return [{ accion: 'destroy_data', objeto: { clase: 'desconocido' }, detalle: `${programa}: ${recortar(SQL_DESTRUCTIVO.exec(destructivo)![0])}`, origen }];
  }
  return [{ accion: 'run', objeto: { clase: 'desconocido' }, detalle: `log:${programa}`, origen }];
}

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
  for (const r of rutas) {
    const obj = objetoDe(r, ctx);
    if (obj.clase === 'estado_remand' || obj.clase === 'config_agente') efectos.push({ accion: 'write', objeto: obj, detalle: 'link to protected state', origen });
  }
  const destino = rutas.at(-1);
  if (destino) efectos.push({ accion: 'link', objeto: objetoDe(destino, ctx), origen });
  return efectos;
}

function efectosSed(args: Palabra[], ctx: ContextoMotor, origen: string): Efecto[] {
  const t = args.map((a) => a.texto);
  const enSitio = t.some((a) => /^-i/.test(a) || a.startsWith('--in-place') || /^-[A-Za-z]*i/.test(a));
  const conScript = t.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression'));
  const archivos: Palabra[] = [];
  let scriptVisto = conScript;
  for (let i = 0; i < args.length; i++) {
    const a = t[i];
    if (a === '-e' || a === '-f') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (!scriptVisto) {
      scriptVisto = true;
      continue;
    }
    archivos.push(args[i]);
  }
  if (!archivos.length) return [{ accion: 'run', objeto: { clase: 'desconocido' }, origen }];
  return archivos.map((a) => ({ accion: enSitio ? ('write' as const) : ('read' as const), objeto: objetoDe(a, ctx), origen }));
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
          efectos.push(ejecutarScript(productor.args[0], ctx, new Set(), origen));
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

function ejecutarScript(script: Palabra, ctx: ContextoMotor, escritos: Set<string>, origen: string): Efecto {
  if (script.dinamica) return opaco('runs a script whose path is only known at run time', origen);
  const objeto = clasificarRuta(script.texto, ctx);
  const fresco = escritos.has(claveRuta(script.texto, ctx));
  return { accion: 'execute', objeto, detalle: fresco ? 'written-in-same-command' : undefined, origen };
}

function objetoDe(p: Palabra, ctx: ContextoMotor): Objeto {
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
