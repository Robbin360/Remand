// El tarball del CLI se instala con `npm install -g` en un prefijo temporal:
// Remand, @remand/* y sandbox-runtime van en el bundle, el JAR del proxy Java
// queda en dist/vendor y cada binario nativo viaja en un paquete opcional por
// os/cpu (`remand-win32-x64`, etc.) que npm instala sólo cuando corresponde.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8')).version;
const SCRIPT = path.join(raiz, 'scripts', 'empaquetar-cli.mjs');
const PLATAFORMAS = [
  { nombre: 'remand-win32-x64', os: 'win32', cpu: 'x64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-win32-arm64', os: 'win32', cpu: 'arm64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-linux-x64', os: 'linux', cpu: 'x64', archivo: 'bin/apply-seccomp' },
  { nombre: 'remand-linux-arm64', os: 'linux', cpu: 'arm64', archivo: 'bin/apply-seccomp' },
];
const OPCIONALES = Object.fromEntries(PLATAFORMAS.map((p) => [p.nombre, VERSION]));
// En Windows npm.cmd no se puede ejecutar con spawnSync sin shell. Si está,
// invocamos el CLI de npm con el propio Node (zip de Windows junto a node.exe;
// Linux/macOS en ../lib/node_modules/npm).
const npmCli = [
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => fs.existsSync(p));
const npm = npmCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
const npmArgs = (args) => (npmCli ? [npmCli, ...args] : args);

/** PATH mínimo y aislado: evita detectar agentes reales instalados en la máquina. */
const systemDirs = (() => {
  if (process.platform !== 'win32') return ['/usr/local/bin', '/usr/bin', '/bin'];
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const git = spawnSync('where', ['git'], { encoding: 'utf8' });
  const gitDir = (git.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return [
    path.join(root, 'System32'),
    path.join(root, 'System32', 'Wbem'),
    ...(gitDir ? [path.dirname(gitDir)] : []),
  ];
})();

function entornoAislado(home) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ...(process.platform === 'win32' ? { PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD' } : {}),
    npm_config_cache: process.env.npm_config_cache || path.join(os.homedir(), '.npm'),
    npm_config_update_notifier: 'false',
  };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  env.PATH = [path.dirname(process.execPath), ...systemDirs].join(path.delimiter);
  for (const m of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'OPENCODE', 'REMAND_HOME', 'REMAND_POLICY_PATH', 'REMAND_AUDIT_PATH']) delete env[m];
  return env;
}

function listar(base, tgz) {
  const r = spawnSync('tar', ['-tzf', path.basename(tgz)], { cwd: base, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split(/\r?\n/).filter(Boolean).sort();
}

function leerPkg(base, tgz) {
  const r = spawnSync('tar', ['-xzOf', path.basename(tgz), 'package/package.json'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function empaquetar(base, extra = []) {
  const pack = spawnSync(process.execPath, [SCRIPT, '--sin-compilar', ...extra, '--destino', base], { cwd: raiz, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  return pack;
}

function instalar(env, prefijo, tarballs) {
  const inst = spawnSync(
    npm,
    npmArgs(['install', '-g', '--prefix', prefijo, '--omit=optional', '--prefer-offline', '--no-audit', '--no-fund', ...tarballs]),
    { env, encoding: 'utf8', timeout: 90_000, shell: npm.endsWith('.cmd') },
  );
  assert.equal(inst.status, 0, inst.stderr);
}

function binarioRemand(prefijo) {
  return process.platform === 'win32' ? path.join(prefijo, 'remand.cmd') : path.join(prefijo, 'bin', 'remand');
}

function invocarRemand(env, bin, proyecto, args) {
  const pathActual = env.PATH ?? env.Path ?? '';
  return spawnSync(bin, args, {
    cwd: proyecto,
    env: { ...env, PATH: `${path.dirname(bin)}${path.delimiter}${pathActual}` },
    encoding: 'utf8',
    timeout: 60_000,
    shell: process.platform === 'win32',
  });
}

test('npm pack del CLI -> tarballs por plataforma -> npm install -g en un prefijo temporal -> remand funciona', { timeout: 180_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  empaquetar(base);
  const tgz = path.join(base, `remand-${VERSION}.tgz`);
  assert.ok(fs.existsSync(tgz), 'el tarball principal se llama remand-<versión>.tgz');

  // `cwd` + nombre relativo: GNU tar (Git for Windows) interpreta "C:\..." como
  // un host remoto y devuelve una lista vacía.
  const lista = listar(base, tgz);
  assert.deepEqual(lista, [
    'package/LICENSE',
    'package/NOTICE',
    'package/README.md',
    'package/dist/remand-hook.js',
    'package/dist/remand-opencode.js',
    'package/dist/remand.js',
    'package/dist/vendor/java-proxy-agent/srt-proxy-agent.jar',
    'package/package.json',
  ]);
  assert.ok(
    !lista.some((f) => /dist\/vendor\/(seccomp|srt-win)\//.test(f)),
    'el tarball principal volvió a incluir un binario de otra plataforma',
  );
  const pkg = leerPkg(base, tgz);
  assert.equal(pkg.private, true, 'no se puede publicar por accidente');
  assert.deepEqual(pkg.bin, { remand: 'dist/remand.js' }, 'un solo binario publicado: remand');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'sin dependencias JS de runtime: sandbox-runtime va en el bundle');
  assert.deepEqual(pkg.optionalDependencies, OPCIONALES, 'los binarios nativos vienen de paquetes opcionales por os/cpu');
  assert.equal(pkg.engines.node, '>=22.12.0', 'sandbox-runtime exige Node 22.12+');
  // El bundle incluye sandbox-runtime y zod 4.6.7 (no el zod 3 vulnerable).
  const bundle = spawnSync('tar', ['-xzOf', path.basename(tgz), 'package/dist/remand.js'], { cwd: base, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).stdout;
  assert.match(bundle, /SandboxManager/, 'sandbox-runtime va dentro del bundle');

  for (const p of PLATAFORMAS) {
    const tgzPlataforma = path.join(base, `${p.nombre}-${VERSION}.tgz`);
    assert.ok(fs.existsSync(tgzPlataforma), `falta ${p.nombre}`);
    assert.deepEqual(listar(base, tgzPlataforma), [
      'package/LICENSE',
      'package/NOTICE',
      'package/README.md',
      `package/${p.archivo}`,
      'package/package.json',
    ]);
    const metadatos = leerPkg(base, tgzPlataforma);
    assert.equal(metadatos.name, p.nombre);
    assert.equal(metadatos.version, VERSION);
    assert.deepEqual(metadatos.os, [p.os]);
    assert.deepEqual(metadatos.cpu, [p.cpu]);
    assert.equal(metadatos.private, true);
    assert.deepEqual(Object.keys(metadatos.dependencies ?? {}), []);
  }

  const prefijo = path.join(base, 'prefijo');
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proyecto');
  fs.mkdirSync(home);
  fs.mkdirSync(proyecto);
  const env = entornoAislado(home);
  const propia = PLATAFORMAS.find((p) => p.os === process.platform && p.cpu === process.arch);
  const tarballs = [tgz, ...(propia ? [path.join(base, `${propia.nombre}-${VERSION}.tgz`)] : [])];
  instalar(env, prefijo, tarballs);

  const bin = binarioRemand(prefijo);
  const version = invocarRemand(env, bin, proyecto, ['--version']);
  assert.equal(version.stdout.trim(), `remand ${VERSION}`, version.stderr || version.error?.message);
  const antes = invocarRemand(env, bin, proyecto, ['doctor']);
  assert.equal(antes.status, 1, 'sin instalar, doctor avisa con exit 1');
  assert.match(antes.stdout, /remand doctor/);
  const init = invocarRemand(env, bin, proyecto, ['init', '--solo', 'claude,opencode']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const despues = invocarRemand(env, bin, proyecto, ['doctor']);
  assert.equal(despues.status, 0, despues.stdout + despues.stderr);
  assert.match(despues.stdout, /hook bloquea: 'rm -rf \/' bloqueado/);
  assert.match(despues.stdout, /sandbox\n  [^\n]+ disponible: /, 'doctor carga sandbox-runtime desde la instalación');
  const settings = JSON.parse(fs.readFileSync(path.join(proyecto, '.claude', 'settings.local.json'), 'utf8'));
  const comandos = [];
  const visitar = (v) => {
    if (Array.isArray(v)) v.forEach(visitar);
    else if (v && typeof v === 'object') {
      if (typeof v.command === 'string') comandos.push(v.command);
      Object.values(v).forEach(visitar);
    }
  };
  visitar(settings);
  // El PreToolUse de Claude Code tiene que apuntar a la entrada liviana del hook
  // (dist/remand-hook.js) del paquete instalado: el archivo existe en el prefijo y
  // viene en el tarball. Si el bundle del hook falta, el instalador cae a remand.js
  // y esto falla.
  const pre = comandos
    .map((c) => c.match(/(['"]?)([^'"]*?\.js)\1\s+pre\s/))
    .filter(Boolean)
    .map((m) => m[2]);
  assert.equal(pre.length, 1, `un solo hook pre de Remand en settings: ${JSON.stringify(comandos)}`);
  const rutaHook = pre[0];
  assert.ok(fs.existsSync(rutaHook), `el hook apunta a un archivo que no existe: ${rutaHook}`);
  const enPaquete = rutaHook.replaceAll('\\', '/').split('/node_modules/remand/')[1];
  assert.equal(enPaquete, 'dist/remand-hook.js', `el hook apunta al binario instalado de la entrada liviana: ${rutaHook}`);
  assert.ok(lista.includes(`package/${enPaquete}`), `el archivo del hook no viene en el tarball: ${enPaquete}`);
});

test('sin el paquete opcional de la plataforma, el error lo nombra y dice cómo instalarlo', { timeout: 180_000 }, (t) => {
  const propia = PLATAFORMAS.find((p) => p.os === process.platform && p.cpu === process.arch);
  if (!propia) return t.skip('la plataforma actual (macOS) no usa paquete de binario');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-sin-opt-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  empaquetar(base);
  const tgz = path.join(base, `remand-${VERSION}.tgz`);
  const prefijo = path.join(base, 'prefijo');
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proyecto');
  fs.mkdirSync(home);
  fs.mkdirSync(proyecto);
  const env = entornoAislado(home);
  instalar(env, prefijo, [tgz]);
  const bin = binarioRemand(prefijo);
  const r = invocarRemand(env, bin, proyecto, ['sandbox', 'verificar']);
  assert.notEqual(r.status, 0, 'sin el binario nativo el sandbox no puede arrancar');
  const salida = `${r.stdout}${r.stderr}`;
  assert.match(salida, new RegExp(propia.nombre), 'el error nombra el paquete opcional que falta');
  assert.match(salida, new RegExp(`npm install -g ${propia.nombre}`), 'el error explica cómo instalarlo');
  assert.doesNotMatch(salida, /ENOENT/, 'no debe escapar un ENOENT');
});

test('empaquetado --publicar: tarball principal y de plataformas publicables con provenance y metadatos npm', { timeout: 180_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-pub-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pack = empaquetar(base, ['--publicar']);
  for (const p of PLATAFORMAS) assert.ok(fs.existsSync(path.join(base, `${p.nombre}-${VERSION}.tgz`)), `falta ${p.nombre}`);
  const pkg = leerPkg(base, path.join(base, `remand-${VERSION}.tgz`));
  assert.equal(pkg.private, undefined, 'sin private: npm publish no lo rechaza');
  assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
  assert.equal(pkg.name, 'remand');
  assert.equal(pkg.description, 'Local guardrails for coding agents: policy, sandbox and undo.');
  assert.deepEqual(pkg.keywords, [
    'ai-agent-security',
    'agent-guardrails',
    'agent-sandbox',
    'coding-agent',
    'claude-code',
    'codex-cli',
    'cursor',
    'opencode',
    'destructive-command-guard',
    'policy-engine',
    'audit-log',
    'undo',
    'bubblewrap',
    'seatbelt',
  ]);
  assert.deepEqual(pkg.bin, { remand: 'dist/remand.js' });
  assert.equal(pkg.repository.url, 'git+https://github.com/Robbin360/remand.git');
  assert.equal(pkg.homepage, 'https://github.com/Robbin360/remand#readme');
  assert.deepEqual(pkg.bugs, { url: 'https://github.com/Robbin360/remand/issues' });
  assert.deepEqual(pkg.optionalDependencies, OPCIONALES);
  for (const p of PLATAFORMAS) {
    const metadatos = leerPkg(base, path.join(base, `${p.nombre}-${VERSION}.tgz`));
    assert.equal(metadatos.private, undefined, `${p.nombre} salió private`);
    assert.deepEqual(metadatos.publishConfig, { access: 'public', provenance: true });
    assert.deepEqual(metadatos.os, [p.os]);
    assert.deepEqual(metadatos.cpu, [p.cpu]);
    assert.equal(metadatos.version, VERSION);
    assert.match(pack.stdout, new RegExp(`npm publish .*${p.nombre}-${VERSION}\\.tgz --provenance --access public`));
  }
  assert.match(pack.stdout, new RegExp(`npm publish .*remand-${VERSION}\\.tgz --provenance --access public`));
});
