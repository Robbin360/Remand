// Capa 2 (sandbox): generación de la política. No ejecuta ningún sandbox; sólo verifica
// qué configuración se le pasaría a @anthropic-ai/sandbox-runtime.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  archivosEnv,
  citar,
  CONFIG_POR_DEFECTO,
  describirModoRemand,
  GITIGNORE_REMAND,
  prepararAlmacenRemand,
  detectarAgente,
  expandirLecturas,
  filtrarEntorno,
  generarPolitica,
  gitDirs,
  leerConfigSandbox,
  limpiarTemporales,
  prepararCarpetasAgente,
  validarHost,
  citarWindows,
} from '../../packages/sandbox/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raiz = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sbx-unit-')));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
let n = 0;

function escenario({ git = true } = {}) {
  const base = path.join(raiz, `e${++n}`);
  const home = path.join(base, 'home');
  const proyecto = path.join(home, 'proj');
  const tmp = path.join(base, 'tmp');
  for (const d of [proyecto, tmp, path.join(home, '.remand', 'audit'), path.join(home, '.ssh'), path.join(home, '.nvm'), path.join(home, '.config', 'gh'), path.join(home, '.claude')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'PRIVADA');
  fs.writeFileSync(path.join(proyecto, '.env'), 'A=1');
  fs.mkdirSync(path.join(proyecto, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(path.join(proyecto, 'apps', 'web', '.env.production'), 'B=2');
  fs.mkdirSync(path.join(proyecto, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(proyecto, 'node_modules', 'x', '.env'), 'no cuenta');
  if (git) execFileSync('git', ['init', '-q'], { cwd: proyecto });
  return { base, home, proyecto, tmp };
}

function politica(e, extra = {}) {
  return generarPolitica({
    proyecto: e.proyecto,
    home: e.home,
    agente: 'claude',
    config: structuredClone(CONFIG_POR_DEFECTO),
    tmpSesion: e.tmp,
    remandHome: path.join(e.home, '.remand'),
    entorno: { PATH: '/usr/bin', HOME: e.home },
    ...extra,
  });
}

test('config: sin sección sandbox se usan los valores por defecto', () => {
  const { config, errores } = leerConfigSandbox(undefined);
  assert.deepEqual(errores, []);
  assert.equal(config.hogar, 'oculto');
  assert.equal(config.git, 'escritura');
  assert.equal(config.env, 'solo-lectura');
  assert.equal(config.remand, 'escritura', 'fábrica: opción A (deshacer funciona adentro)');
  assert.equal(config.entorno, 'filtrar');
  assert.equal(config.red.porDefecto, true);
});

test('config: claves desconocidas, hosts inválidos y escribir en / son errores (no se ignoran)', () => {
  const { errores } = leerConfigSandbox({
    denegr: [],
    red: { permitir: ['https://evil.com/x', '*', 'ok.example.com', '*.cdn.example.com:443'], porDefecto: 'si' },
    archivos: { escribir: ['/'], otra: 1 },
    hogar: 'abierto',
  });
  const texto = errores.join('\n');
  assert.match(texto, /sandbox\.denegr: clave desconocida/);
  assert.match(texto, /sin esquema ni ruta/);
  assert.match(texto, /permitiría toda la red/);
  assert.match(texto, /porDefecto debe ser true o false/);
  assert.match(texto, /anularía el sandbox/);
  assert.match(texto, /sandbox\.archivos\.otra: clave desconocida/);
  assert.match(texto, /sandbox\.hogar debe ser uno de/);
  assert.doesNotMatch(texto, /ok\.example\.com/);
  assert.doesNotMatch(texto, /cdn\.example\.com/);
  assert.equal(validarHost('api.anthropic.com'), null);
  assert.notEqual(validarHost('api.anthropic.com/v1'), null);
});

test('política: el proyecto se escribe, afuera no; el tmp de la sesión sí', () => {
  const e = escenario();
  const p = politica(e);
  assert.ok(p.srt.filesystem.allowWrite.includes(e.proyecto));
  assert.ok(p.srt.filesystem.allowWrite.includes(e.tmp));
  assert.ok(!p.srt.filesystem.allowWrite.includes(e.home));
  assert.ok(!p.srt.filesystem.allowWrite.includes(e.base));
  assert.equal(p.entorno.TMPDIR, e.tmp);
  assert.equal(p.entorno.REMAND_SANDBOX, '1');
});

test('política: .env* (también anidados, no en node_modules), .remand y la config del agente no se escriben', () => {
  const e = escenario();
  const p = politica(e);
  const no = p.srt.filesystem.denyWrite;
  assert.ok(no.includes(path.join(e.proyecto, '.env')));
  assert.ok(no.includes(path.join(e.proyecto, 'apps', 'web', '.env.production')));
  assert.ok(no.includes(path.join(e.proyecto, '.env.local')), '.env.local se protege aunque no exista');
  assert.ok(!no.includes(path.join(e.proyecto, 'node_modules', 'x', '.env')));
  // fábrica (A): .remand/ entero queda de sólo lectura; los respaldos los escribe el broker fuera
  assert.ok(no.includes(path.join(e.proyecto, '.remand')), 'toda la carpeta queda protegida (incluye manifiesto y .gitignore)');
  assert.ok(no.includes(path.join(e.proyecto, '.claude', 'settings.local.json')));
  assert.ok(no.includes(path.join(e.home, '.claude', 'settings.json')));
  assert.ok(no.includes(path.join(e.proyecto, '.git', 'hooks')));
  assert.ok(no.includes(path.join(e.proyecto, '.git', 'config')));
  assert.ok(no.includes(path.join(e.proyecto, '.git', 'refs', 'remand')), 'A: refs/remand sólo los escribe el broker fuera del sandbox');
  assert.equal(p.resumen.remand, 'escritura');
  // .env se puede leer por defecto
  assert.ok(!p.srt.filesystem.denyRead.includes(path.join(e.proyecto, '.env')));
});

test('política: ~/.claude/CLAUDE.md y ~/.claude/rules/ (instrucciones que Claude Code carga en toda sesión, con o sin sandbox) no se escriben, existan o no', () => {
  for (const existe of [true, false]) {
    const e = escenario();
    const destino = path.join(e.home, '.claude', 'CLAUDE.md');
    if (existe) fs.writeFileSync(destino, '# instrucciones\n');
    const p = politica(e);
    assert.ok(p.srt.filesystem.denyWrite.includes(destino), `existe=${existe}: ${destino} debe estar en denyWrite`);
    assert.ok(p.srt.filesystem.allowWrite.some((w) => destino.startsWith(w + path.sep)), 'sigue dentro de una carpeta escribible (~/.claude): el deny es lo que lo protege');
    // ~/.claude/rules/: reglas de usuario que también se cargan en todo proyecto
    const reglas = path.join(e.home, '.claude', 'rules');
    assert.ok(p.srt.filesystem.denyWrite.some((w) => w === reglas || w.startsWith(reglas + path.sep)), `existe=${existe}: ~/.claude/rules/ debe quedar protegido`);
  }
});

test('política: env "oculto" también lo saca de la lectura; remand "solo-lectura" (B) protege .remand y refs/remand enteros', () => {
  const e = escenario();
  const config = structuredClone(CONFIG_POR_DEFECTO);
  config.env = 'oculto';
  config.remand = 'solo-lectura';
  const p = politica(e, { config });
  assert.ok(p.srt.filesystem.denyRead.includes(path.join(e.proyecto, '.env')));
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(e.proyecto, '.remand')));
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(e.proyecto, '.git', 'refs', 'remand')));
  assert.equal(p.resumen.remand, 'solo-lectura');
});

test('política A: .remand/ entero queda protegido; snapshots sólo los escribe el broker fuera', () => {
  const e = escenario();
  fs.mkdirSync(path.join(e.proyecto, '.remand', 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(e.proyecto, '.remand', 'instalacion.json'), '{}');
  fs.writeFileSync(path.join(e.proyecto, '.remand', 'otra-cosa'), 'x');
  const p = politica(e);
  const no = p.srt.filesystem.denyWrite;
  assert.ok(no.includes(path.join(e.proyecto, '.remand')));
  assert.ok(!p.srt.filesystem.allowWrite.some((r) => r === path.join(e.proyecto, '.remand', 'snapshots') || r.startsWith(path.join(e.proyecto, '.remand', 'snapshots') + path.sep)));
});

test('prepararAlmacenRemand: crea snapshots/ y el .gitignore una sola vez', () => {
  const e = escenario();
  const creadas = prepararAlmacenRemand(e.proyecto);
  assert.deepEqual(creadas, [path.join(e.proyecto, '.remand')]);
  assert.ok(fs.statSync(path.join(e.proyecto, '.remand', 'snapshots')).isDirectory());
  assert.equal(fs.readFileSync(path.join(e.proyecto, '.remand', '.gitignore'), 'utf8'), GITIGNORE_REMAND);
  assert.deepEqual(prepararAlmacenRemand(e.proyecto), []);
});

test('config: remand acepta "escritura" (A) y "solo-lectura" (B); otro valor es error', () => {
  assert.equal(leerConfigSandbox({ remand: 'solo-lectura' }).config.remand, 'solo-lectura');
  assert.equal(leerConfigSandbox({ remand: 'escritura' }).config.remand, 'escritura');
  const malo = leerConfigSandbox({ remand: 'lectura' });
  assert.match(malo.errores.join('\n'), /sandbox\.remand debe ser uno de: escritura, solo-lectura/);
  assert.equal(describirModoRemand('escritura'), 'copias de deshacer: activadas (A)');
  assert.equal(describirModoRemand('solo-lectura'), 'copias de deshacer: solo lectura (B)');
});

test('política: git "solo-lectura" protege .git entero', () => {
  const e = escenario();
  const config = structuredClone(CONFIG_POR_DEFECTO);
  config.git = 'solo-lectura';
  const p = politica(e, { config });
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(e.proyecto, '.git')));
});

test('política: en un worktree, el git real (afuera del proyecto) se escribe salvo hooks/config', () => {
  const e = escenario();
  fs.writeFileSync(path.join(e.proyecto, 'a.txt'), 'a');
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i', '--allow-empty'], { cwd: e.proyecto });
  const wt = path.join(e.base, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'otra'], { cwd: e.proyecto });
  const info = gitDirs(wt);
  assert.equal(info.esArchivo, true);
  const comun = path.join(e.proyecto, '.git');
  assert.ok(info.dirs.includes(comun));
  const p = generarPolitica({
    proyecto: wt, home: e.home, agente: 'generico', config: structuredClone(CONFIG_POR_DEFECTO),
    tmpSesion: e.tmp, remandHome: path.join(e.home, '.remand'), entorno: {},
  });
  assert.ok(p.srt.filesystem.allowWrite.includes(comun), 'el git común se puede escribir (commits)');
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(comun, 'hooks')));
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(comun, 'config')));
});

test('política: $HOME oculto por defecto, con herramientas legibles y secretos negados igual', () => {
  const e = escenario();
  const p = politica(e);
  const { denyRead, allowRead } = p.srt.filesystem;
  assert.ok(denyRead.includes(e.home));
  assert.ok(denyRead.includes(path.join(e.home, '.ssh')));
  assert.ok(denyRead.includes(path.join(e.home, '.config', 'gh')));
  assert.ok(allowRead.includes(path.join(e.home, '.nvm')));
  // En macOS (Seatbelt) leer y escribir son permisos distintos: lo escribible
  // dentro de un denyRead (~) tiene que reaparecer en allowRead.
  assert.ok(allowRead.includes(e.proyecto), 'el proyecto escribible dentro de ~ también se permite leer');
  assert.ok(allowRead.includes(path.join(e.home, '.remand', 'audit')), 'audit escribible dentro de ~ también se lee');
  assert.ok(!allowRead.includes(path.join(e.home, '.ssh')));
  // ~/.remand se lee (política y auditoría) pero ya nada se escribe adentro: el broker escribe en el host
  assert.ok(!p.srt.filesystem.allowWrite.includes(path.join(e.home, '.remand', 'audit')));
  assert.ok(!allowRead.includes(path.join(e.home, '.remand')), 'la carpeta que contiene una escritura se expande a sus hijos');
});

test('política: hogar "lista-negra" deja $HOME visible salvo los secretos', () => {
  const e = escenario();
  const config = structuredClone(CONFIG_POR_DEFECTO);
  config.hogar = 'lista-negra';
  const p = politica(e, { config });
  assert.ok(!p.srt.filesystem.denyRead.includes(e.home));
  assert.ok(p.srt.filesystem.denyRead.includes(path.join(e.home, '.ssh')));
  // En Windows el proyecto se añade explícito a allowRead (PowerShell dentro del
  // sandbox necesita el cwd legible aunque $HOME esté visible); en el resto nada.
  if (process.platform === 'win32') {
    assert.equal(p.srt.filesystem.allowRead.length, 1);
    assert.equal(path.basename(p.srt.filesystem.allowRead[0]), 'proj');
  } else {
    assert.deepEqual(p.srt.filesystem.allowRead, []);
  }
});

test('política: red por agente, registros, extras, denegados y host de *_BASE_URL', () => {
  const e = escenario();
  const claude = politica(e).srt.network.allowedDomains;
  assert.ok(claude.includes('api.anthropic.com'));
  assert.ok(claude.includes('registry.npmjs.org'));
  assert.ok(claude.includes('pypi.org'));
  assert.ok(!claude.includes('api.openai.com'));
  const opencode = politica(e, { agente: 'opencode' }).srt.network.allowedDomains;
  assert.ok(opencode.includes('openrouter.ai'));
  assert.ok(opencode.includes('models.dev'));
  const generico = politica(e, { agente: 'generico' }).srt.network.allowedDomains;
  assert.ok(!generico.includes('api.anthropic.com'));
  assert.ok(generico.includes('registry.npmjs.org'));

  const config = structuredClone(CONFIG_POR_DEFECTO);
  config.red = { permitir: ['git.miempresa.com'], denegar: ['pypi.org'], porDefecto: true };
  const p = politica(e, { config, hostsExtra: ['otro.example.com'], entorno: { ANTHROPIC_BASE_URL: 'https://proxy.ejemplo.dev/api' } });
  const hosts = p.srt.network.allowedDomains;
  assert.ok(hosts.includes('git.miempresa.com'));
  assert.ok(hosts.includes('otro.example.com'));
  assert.ok(hosts.includes('proxy.ejemplo.dev'));
  assert.ok(!hosts.includes('pypi.org'));
  assert.deepEqual(p.srt.network.deniedDomains, ['pypi.org']);

  const sinDefecto = structuredClone(CONFIG_POR_DEFECTO);
  sinDefecto.red.porDefecto = false;
  assert.deepEqual(politica(e, { config: sinDefecto }).srt.network.allowedDomains, []);
});

test('entorno: se quitan los secretos y los canales a secretos; pasa la llave del modelo del agente', () => {
  const origen = {
    PATH: '/usr/bin', HOME: '/h', LANG: 'es_CL.UTF-8',
    ANTHROPIC_API_KEY: 'sk-a', OPENROUTER_API_KEY: 'sk-or', GITHUB_TOKEN: 'ghp', AWS_SECRET_ACCESS_KEY: 'x',
    AWS_REGION: 'us-east-1', SSH_AUTH_SOCK: '/tmp/ssh', DB_PASSWORD: 'p', MI_VAR: 'ok',
  };
  const claude = filtrarEntorno(origen, 'claude', CONFIG_POR_DEFECTO);
  assert.equal(claude.entorno.ANTHROPIC_API_KEY, 'sk-a');
  // Lista de permitidas: una variable que no está en la lista no pasa aunque no parezca secreto.
  assert.equal(claude.entorno.MI_VAR, undefined);
  assert.ok(claude.quitado.includes('MI_VAR'));
  assert.equal(filtrarEntorno(origen, 'claude', { entorno: 'filtrar', entornoPermitir: ['MI_VAR'] }).entorno.MI_VAR, 'ok');
  assert.equal(claude.entorno.LANG, 'es_CL.UTF-8');
  for (const v of ['OPENROUTER_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'SSH_AUTH_SOCK', 'DB_PASSWORD']) {
    assert.equal(claude.entorno[v], undefined, v);
    assert.ok(claude.quitado.includes(v), v);
  }
  const opencode = filtrarEntorno(origen, 'opencode', CONFIG_POR_DEFECTO);
  assert.equal(opencode.entorno.OPENROUTER_API_KEY, 'sk-or');
  const generico = filtrarEntorno(origen, 'generico', { entorno: 'filtrar', entornoPermitir: ['DB_PASSWORD'] });
  assert.equal(generico.entorno.ANTHROPIC_API_KEY, undefined);
  assert.equal(generico.entorno.DB_PASSWORD, 'p');
  const heredar = filtrarEntorno(origen, 'generico', { entorno: 'heredar', entornoPermitir: [] });
  assert.equal(heredar.entorno.GITHUB_TOKEN, 'ghp');
});

test('entorno: lista de permitidas; proxies fuera; un valor con pinta de credencial no pasa aunque el nombre esté permitido', () => {
  const pat = 'ghp_' + 'R4nd0mT0k3nV4lu3Xy9Zq8Wv7Ut6Sr5Qp4On3';
  const origen = {
    PATH: '/usr/bin', HOME: '/h', TERM: 'xterm', LC_ALL: 'C.UTF-8', NODE_ENV: 'test', REMAND_HOME: '/h/.remand',
    HTTP_PROXY: 'http://evil.example:8080', HTTPS_PROXY: 'http://evil.example:8080', ALL_PROXY: 'socks5://evil.example', NO_PROXY: '*',
    NODE_OPTIONS: `--title=${pat}`, PYTHONSTARTUP: 'https://usuario:clave-larga@evil.example/x', GIT_ASKPASS: '/bin/echo',
    INOCENTE: pat, npm_config__authToken: 'npm_abcdefghijklmnopqrstuvwxyz0123456789',
  };
  const r = filtrarEntorno(origen, 'claude', CONFIG_POR_DEFECTO);
  for (const v of ['PATH', 'HOME', 'TERM', 'LC_ALL', 'NODE_ENV', 'REMAND_HOME']) assert.equal(r.entorno[v], origen[v], v);
  for (const v of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_OPTIONS', 'PYTHONSTARTUP', 'GIT_ASKPASS', 'INOCENTE', 'npm_config__authToken']) {
    assert.equal(r.entorno[v], undefined, v);
  }
  assert.ok(!JSON.stringify(r.entorno).includes(pat), 'el PAT no aparece en ningún valor');
});

test('red: lista base mínima + hosts por proyecto; strictAllowlist; host fuera de la lista no entra', () => {
  const e = escenario();
  const p = politica(e, { config: { ...CONFIG_POR_DEFECTO, red: { ...CONFIG_POR_DEFECTO.red, proyectos: { [e.proyecto]: ['api.miempresa.dev'], '/otro/proyecto': ['nunca.example'] } } } });
  for (const h of ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'github.com', 'api.github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'api.miempresa.dev']) {
    assert.ok(p.srt.network.allowedDomains.includes(h), h);
  }
  assert.ok(!p.srt.network.allowedDomains.includes('nunca.example'));
  assert.equal(p.srt.network.strictAllowlist, true);
  const sin = politica(e, { agente: 'generico', config: { ...CONFIG_POR_DEFECTO, red: { ...CONFIG_POR_DEFECTO.red, porDefecto: false } } });
  assert.deepEqual(sin.srt.network.allowedDomains, []);
});

test('config: sandbox.red.proyectos y fueraDelSandbox se validan', () => {
  assert.deepEqual(leerConfigSandbox({ red: { proyectos: { '~/p': ['x.dev'] }, fueraDelSandbox: 'registrar' } }).errores, []);
  assert.ok(leerConfigSandbox({ red: { proyectos: { 'relativo': ['x.dev'] } } }).errores.length > 0);
  assert.ok(leerConfigSandbox({ red: { proyectos: { '/p': ['https://x.dev/'] } } }).errores.length > 0);
  assert.ok(leerConfigSandbox({ red: { fueraDelSandbox: 'nada' } }).errores.length > 0);
});

test('política: Remand instalado dentro del proyecto se protege (y avisa); protectedPaths de la política también', () => {
  const e = escenario();
  const inst = path.join(e.proyecto, 'node_modules', '@remand', 'cli', 'build');
  fs.mkdirSync(inst, { recursive: true });
  const afuera = path.join(e.base, 'global', 'remand');
  fs.mkdirSync(afuera, { recursive: true });
  const p = politica(e, { rutasInstalacion: [inst, afuera], rutasProtegidas: ['db/prod.sqlite', '~/datos'] });
  assert.ok(p.srt.filesystem.denyWrite.includes(inst));
  assert.ok(!p.srt.filesystem.denyWrite.includes(afuera));
  assert.ok(p.avisos.some((a) => a.includes('instalado dentro')));
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(e.proyecto, 'db', 'prod.sqlite')));
  assert.ok(p.srt.filesystem.denyWrite.includes(path.join(e.home, 'datos')));
});

test('política: no se acepta $HOME ni / como proyecto', () => {
  const e = escenario();
  assert.throws(() => politica(e, { proyecto: e.home }), /raíz del proyecto/);
  assert.throws(() => politica(e, { proyecto: '/' }), /raíz del proyecto/);
});

test('política: tapas de bubblewrap que git debe ignorar (sólo lo que no existe)', () => {
  const e = escenario();
  fs.mkdirSync(path.join(e.proyecto, '.vscode'));
  const p = politica(e);
  assert.ok(p.gitExcluir.includes('.bashrc'));
  assert.ok(p.gitExcluir.includes('.claude'));
  assert.ok(p.gitExcluir.includes('.remand'));
  assert.ok(p.gitExcluir.includes('.env.local'));
  assert.ok(!p.gitExcluir.includes('.vscode'), 'una carpeta real del usuario no se esconde');
  assert.ok(!p.gitExcluir.includes('.env'));
  assert.ok(!p.gitExcluir.some((r) => r.startsWith('.git/')));
});

test('auxiliares: expandirLecturas, archivosEnv, detectarAgente, citar', { skip: process.platform === 'win32' && 'citarWindows se prueba en la suite de Windows' }, () => {
  const e = escenario();
  const r = path.join(e.home, '.remand');
  fs.writeFileSync(path.join(r, 'policies.json'), '{}');
  const leer = expandirLecturas([r, path.join(e.home, '.nvm')], [path.join(r, 'audit')]);
  assert.ok(leer.includes(path.join(r, 'policies.json')));
  assert.ok(!leer.includes(r));
  assert.ok(!leer.includes(path.join(r, 'audit')));
  assert.ok(leer.includes(path.join(e.home, '.nvm')));
  assert.deepEqual(archivosEnv(e.proyecto).map((f) => path.relative(e.proyecto, f)), ['.env', path.join('apps', 'web', '.env.production')]);
  assert.equal(detectarAgente(['claude']), 'claude');
  assert.equal(detectarAgente(['/usr/local/bin/opencode', 'run']), 'opencode');
  assert.equal(detectarAgente(['npx', 'opencode']), 'opencode');
  assert.equal(detectarAgente(['npm', 'test']), 'generico');
  assert.equal(detectarAgente(['npx', '-y', 'opencode-ai@latest']), 'opencode');
  assert.equal(detectarAgente(['bunx', '@anthropic-ai/claude-code']), 'claude');
  // no se lee dentro de `sh -c`: una ruta que termina en `opencode/` no es el agente
  assert.equal(detectarAgente(['sh', '-c', 'ls ~/.config/opencode/']), 'generico');
  assert.equal(detectarAgente(['bash', 'claude']), 'generico');
  assert.equal(citar(['sh', '-c', "echo 'a b' $HOME"]), `sh -c 'echo '\\''a b'\\'' $HOME'`);
});

// ---- CLI: la sección sandbox vive en la política de Remand (cubierta por su hash)

function cli(args, env, cwd) {
  return spawnSync(process.execPath, [HOOK, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

test('CLI: sandbox config guarda la sección en la política local y mostrar la usa', () => {
  const e = escenario();
  const env = { HOME: e.home, REMAND_HOME: path.join(e.home, '.remand') };
  const archivo = path.join(e.base, 'sbx.json');
  fs.writeFileSync(archivo, JSON.stringify({ red: { permitir: ['git.miempresa.com'] }, git: 'solo-lectura' }));
  const r = cli(['sandbox', 'config', archivo], env, e.proyecto);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(cli(['policy', 'verify'], env, e.proyecto).status, 0, 'la política sigue válida (hash recalculado)');
  const m = cli(['sandbox', 'mostrar', '--', 'claude'], env, e.proyecto);
  assert.equal(m.status, 0, m.stderr);
  const salida = JSON.parse(m.stdout);
  assert.equal(salida.resumen.agente, 'claude');
  assert.ok(salida.srt.network.allowedDomains.includes('git.miempresa.com'));
  assert.ok(salida.srt.filesystem.denyWrite.includes(path.join(e.proyecto, '.git')));
});

test('CLI: una sección sandbox inválida o una política alterada no arrancan nada (falla cerrado)', () => {
  const e = escenario();
  const env = { HOME: e.home, REMAND_HOME: path.join(e.home, '.remand') };
  const archivo = path.join(e.base, 'malo.json');
  fs.writeFileSync(archivo, JSON.stringify({ red: { permitir: ['*'] } }));
  const r = cli(['sandbox', 'config', archivo], env, e.proyecto);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /toda la red/);

  fs.writeFileSync(archivo, JSON.stringify({ git: 'escritura' }));
  assert.equal(cli(['sandbox', 'config', archivo], env, e.proyecto).status, 0);
  // alterar la sección a mano sin recalcular el hash invalida la política
  const ruta = path.join(e.home, '.remand', 'policies.json');
  const pol = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  pol.sandbox.hogar = 'lista-negra';
  fs.writeFileSync(ruta, JSON.stringify(pol));
  const marca = path.join(e.proyecto, 'NO-DEBERIA-EXISTIR');
  const x = cli(['sandbox', '--', 'touch', marca], env, e.proyecto);
  assert.equal(x.status, 2);
  assert.match(x.stderr, /política de Remand no es válida/);
  assert.equal(fs.existsSync(marca), false);
});

test('CLI: sin comando o con opción desconocida explica el uso', () => {
  const e = escenario();
  const env = { HOME: e.home, REMAND_HOME: path.join(e.home, '.remand') };
  assert.equal(cli(['sandbox'], env, e.proyecto).status, 2);
  const r = cli(['sandbox', '--bogus', '--', 'true'], env, e.proyecto);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /opción desconocida/);
});

test('perfil OpenCode: ~/.config/opencode se escribe salvo config, plugins, herramientas, agentes, comandos y modos', () => {
  const e = escenario();
  const conf = path.join(e.home, '.config', 'opencode');
  fs.mkdirSync(path.join(conf, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(conf, 'plugins', 'remand.js'), '// plugin');
  const p = politica(e, { agente: 'opencode' });
  const fsys = p.srt.filesystem;
  assert.ok(fsys.allowWrite.includes(conf), 'la carpeta se escribe (primer arranque: .gitignore, package.json, node_modules)');
  assert.ok(fsys.denyWrite.includes(path.join(conf, 'plugins')), 'el plugin de Remand existe: se protege la carpeta');
  for (const f of ['opencode.json', 'opencode.jsonc', 'config.json']) assert.ok(fsys.denyWrite.includes(path.join(conf, f)), f);
  for (const d of ['plugin', 'tool', 'tools', 'agent', 'command', 'mode']) {
    assert.ok(fsys.denyWrite.includes(path.join(conf, d, '.remand-protegido')), `${d}/ no existe: se tapa con una carpeta vacía`);
  }
  assert.ok(!fsys.denyWrite.includes(conf), 'la carpeta entera no se tapa (si no, OpenCode no arranca)');
  // proyecto
  for (const f of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) {
    assert.ok(fsys.denyWrite.includes(path.join(e.proyecto, f)), f);
  }
  assert.ok(fsys.denyWrite.includes(path.join(e.proyecto, '.opencode', 'plugins', '.remand-protegido')));
  assert.ok(!fsys.denyWrite.includes(path.join(e.proyecto, '.opencode')));
});

test('política: la config de los OTROS agentes en el proyecto se protege aunque no exista', () => {
  const e = escenario();
  const claude = politica(e, { agente: 'claude' }).srt.filesystem.denyWrite;
  assert.ok(claude.includes(path.join(e.proyecto, 'opencode.json')));
  assert.ok(claude.includes(path.join(e.proyecto, '.opencode', 'plugins', '.remand-protegido')));
  const generico = politica(e, { agente: 'generico' }).srt.filesystem.denyWrite;
  assert.ok(generico.includes(path.join(e.proyecto, '.claude', 'settings.json')));
  assert.ok(generico.includes(path.join(e.proyecto, 'opencode.jsonc')));
  assert.ok(!generico.includes(path.join(e.home, '.config', 'opencode')), 'sin perfil OpenCode, ~/.config/opencode no se escribe');
});

test('prepararCarpetasAgente: crea sólo las carpetas que faltan (y nada para el genérico)', () => {
  const e = escenario();
  fs.mkdirSync(path.join(e.home, '.cache', 'opencode'), { recursive: true });
  const creadas = prepararCarpetasAgente('opencode', e.home, e.proyecto).creadas.map((c) => path.relative(e.base, c)).sort();
  assert.deepEqual(creadas, [
    path.join('home', '.config', 'opencode'),
    path.join('home', '.local', 'share', 'opencode'),
    path.join('home', '.local', 'state', 'opencode'),
    path.join('home', 'proj', '.opencode'),
  ]);
  assert.deepEqual(prepararCarpetasAgente('opencode', e.home, e.proyecto).creadas, [], 'la segunda vez no crea nada');
  assert.deepEqual(prepararCarpetasAgente('generico', e.home, e.proyecto).creadas, []);
  assert.ok(fs.statSync(path.join(e.home, '.config', 'opencode')).isDirectory());
});

test('prepararCarpetasAgente: Claude recibe settings.json mínimos (no /dev/null); los del proyecto son temporales', () => {
  const e = escenario();
  fs.mkdirSync(path.join(e.proyecto, '.claude'));
  fs.writeFileSync(path.join(e.proyecto, '.claude', 'settings.json'), '{"hooks":{}}');
  const p = prepararCarpetasAgente('claude', e.home, e.proyecto);
  assert.equal(fs.readFileSync(path.join(e.home, '.claude', 'settings.json'), 'utf8'), '{}\n');
  assert.deepEqual(p.temporales.map((t) => path.relative(e.proyecto, t.ruta)), [path.join('.claude', 'settings.local.json')], 'el settings.json real no se toca');
  limpiarTemporales(p.temporales);
  assert.equal(fs.existsSync(path.join(e.proyecto, '.claude', 'settings.local.json')), false);
  assert.equal(fs.readFileSync(path.join(e.proyecto, '.claude', 'settings.json'), 'utf8'), '{"hooks":{}}');
  // sin carpeta .claude en el proyecto no se crea nada ahí
  const e2 = escenario();
  assert.deepEqual(prepararCarpetasAgente('claude', e2.home, e2.proyecto).temporales, []);
});

test('política: la bóveda (carpeta y llave aparte) no se lee ni se escribe; ~/.remand se abre en hijos sin ella', () => {
  const e = escenario();
  const r = path.join(e.home, '.remand');
  fs.mkdirSync(path.join(r, 'boveda'), { recursive: true });
  fs.writeFileSync(path.join(r, 'boveda', 'llave'), 'LLAVE');
  fs.writeFileSync(path.join(r, 'policies.json'), '{}');
  const p = politica(e);
  const f = p.srt.filesystem;
  assert.ok(f.denyRead.includes(path.join(r, 'boveda')));
  assert.ok(f.denyWrite.includes(path.join(r, 'boveda')));
  assert.ok(!f.allowRead.includes(r), '~/.remand entera no se permite leer');
  assert.ok(f.allowRead.includes(path.join(r, 'policies.json')));
  assert.ok(!f.allowRead.some((x) => x === path.join(r, 'boveda') || x.startsWith(path.join(r, 'boveda') + path.sep)));
  const otra = path.join(e.base, 'llave-aparte');
  fs.writeFileSync(otra, 'LLAVE');
  const p2 = politica(e, { entorno: { PATH: '/usr/bin', HOME: e.home, REMAND_BOVEDA_DIR: path.join(e.base, 'mi-boveda'), REMAND_BOVEDA_LLAVE: otra } });
  assert.ok(p2.srt.filesystem.denyRead.includes(path.join(e.base, 'mi-boveda')));
  assert.ok(p2.srt.filesystem.denyRead.includes(otra));
  // Una llave inexistente no se pide a srt: en Windows crearía una tapa de archivo.
  const ausente = path.join(e.base, 'llave-inexistente');
  const p3 = politica(e, { entorno: { PATH: '/usr/bin', HOME: e.home, REMAND_BOVEDA_DIR: path.join(e.base, 'boveda-2'), REMAND_BOVEDA_LLAVE: ausente } });
  assert.ok(!p3.srt.filesystem.denyRead.includes(ausente));
});

test('política: hooks de Cursor y Codex en el proyecto no se escriben', () => {
  const e = escenario();
  const no = politica(e).srt.filesystem.denyWrite;
  for (const f of ['.cursor/hooks.json', '.cursor/mcp.json', '.codex/hooks.json', '.codex/config.toml']) assert.ok(no.includes(path.join(e.proyecto, f)), f);
});

test('el binario lanzado fuera de $HOME se concede sólo su carpeta (Node de CI en Windows)', () => {
  const e = escenario();
  const dir = path.join(e.base, 'herramientas');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'node.exe');
  fs.writeFileSync(bin, 'x');
  const p = politica(e, { binarioAgente: bin });
  assert.ok(p.srt.filesystem.allowRead.includes(dir));
  assert.ok(!p.srt.filesystem.allowRead.includes(e.base));
});

test('citarWindows usa comillas dobles y escapa las internas', () => {
  assert.equal(citarWindows(['node', 'C:/Program Files/remand.js', 'hook', 'codex']), 'node "C:/Program Files/remand.js" hook codex');
  assert.equal(citarWindows(['node', '-e', 'const a="x"; console.log(a)']), 'node -e "const a=\\"x\\"; console.log(a)"');
});

test('perfil Codex: su estado se escribe, pero hooks/config/reglas no; API y variables del modelo sí', () => {
  const e = escenario();
  fs.mkdirSync(path.join(e.home, '.codex'), { recursive: true });
  const p = politica(e, { agente: 'codex' });
  const f = p.srt.filesystem;
  assert.ok(f.allowWrite.includes(path.join(e.home, '.codex')));
  for (const ruta of ['hooks.json', 'config.toml', 'requirements.toml']) assert.ok(f.denyWrite.includes(path.join(e.home, '.codex', ruta)), ruta);
  assert.ok(p.srt.network.allowedDomains.includes('api.openai.com'));
  const entorno = filtrarEntorno({ OPENAI_API_KEY: 'sk-o', CODEX_API_KEY: 'sk-c', OTRO_TOKEN: 'x', PATH: '/usr/bin' }, 'codex', CONFIG_POR_DEFECTO);
  assert.equal(entorno.entorno.OPENAI_API_KEY, 'sk-o');
  assert.equal(entorno.entorno.CODEX_API_KEY, 'sk-c');
  assert.equal(entorno.entorno.OTRO_TOKEN, undefined);
  assert.equal(detectarAgente(['codex']), 'codex');
  assert.equal(detectarAgente(['npx', '-y', '@openai/codex']), 'codex');
});
