// El tarball del CLI se instala con `npm install -g` en un prefijo temporal, sin
// dependencias de runtime: Remand, @remand/* y sandbox-runtime van en el bundle,
// y los binarios de sandbox (apply-seccomp, agente Java) en dist/vendor.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8')).version;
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

test('npm pack del CLI -> npm install -g en un prefijo temporal -> remand funciona', { timeout: 120_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pack = spawnSync(process.execPath, [path.join(raiz, 'scripts', 'empaquetar-cli.mjs'), '--sin-compilar', '--destino', base], { cwd: raiz, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  const tgz = path.join(base, `remand-${VERSION}.tgz`);
  assert.ok(fs.existsSync(tgz), 'el tarball se llama remand-<versión>.tgz');

  // `cwd` + nombre relativo: GNU tar (Git for Windows) interpreta "C:\..." como
  // un host remoto y devuelve una lista vacía.
  const nombreTgz = path.basename(tgz);
  const lista = spawnSync('tar', ['-tzf', nombreTgz], { cwd: base, encoding: 'utf8' }).stdout.split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(lista, [
    'package/LICENSE',
    'package/NOTICE',
    'package/README.md',
    'package/dist/remand-opencode.js',
    'package/dist/remand.js',
    'package/dist/vendor/java-proxy-agent/srt-proxy-agent.jar',
    'package/dist/vendor/seccomp/arm64/apply-seccomp',
    'package/dist/vendor/seccomp/x64/apply-seccomp',
    'package/dist/vendor/srt-win/arm64/srt-win.exe',
    'package/dist/vendor/srt-win/x64/srt-win.exe',
    'package/package.json',
  ]);
  const pkg = JSON.parse(spawnSync('tar', ['-xzOf', nombreTgz, 'package/package.json'], { cwd: base, encoding: 'utf8' }).stdout);
  assert.equal(pkg.private, true, 'no se puede publicar por accidente');
  assert.deepEqual(pkg.bin, { remand: 'dist/remand.js' }, 'un solo binario publicado: remand');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'sin dependencias de runtime: sandbox-runtime va en el bundle');
  assert.equal(pkg.engines.node, '>=22.12.0', 'sandbox-runtime exige Node 22.12+');
  // El bundle incluye sandbox-runtime y zod 4.6.7 (no el zod 3 vulnerable).
  const bundle = spawnSync('tar', ['-xzOf', nombreTgz, 'package/dist/remand.js'], { cwd: base, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).stdout;
  assert.match(bundle, /SandboxManager/, 'sandbox-runtime va dentro del bundle');

  const prefijo = path.join(base, 'prefijo');
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proyecto');
  fs.mkdirSync(home);
  fs.mkdirSync(proyecto);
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
  const inst = spawnSync(npm, npmArgs(['install', '-g', '--prefix', prefijo, '--prefer-offline', '--no-audit', '--no-fund', tgz]), { env, encoding: 'utf8', timeout: 90_000, shell: npm.endsWith('.cmd') });
  assert.equal(inst.status, 0, inst.stderr);

  const bin = process.platform === 'win32' ? path.join(prefijo, 'remand.cmd') : path.join(prefijo, 'bin', 'remand');
  // En Windows process.env puede exponer la clave como `Path`, no `PATH`.
  const pathActual = env.PATH ?? env.Path ?? '';
  const remand = (args) => spawnSync(bin, args, { cwd: proyecto, env: { ...env, PATH: `${path.dirname(bin)}${path.delimiter}${pathActual}` }, encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32' });
  const version = remand(['--version']);
  assert.equal(version.stdout.trim(), `remand ${VERSION}`, version.stderr || version.error?.message);
  const antes = remand(['doctor']);
  assert.equal(antes.status, 1, 'sin instalar, doctor avisa con exit 1');
  assert.match(antes.stdout, /remand doctor/);
  const init = remand(['init', '--solo', 'claude,opencode']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const despues = remand(['doctor']);
  assert.equal(despues.status, 0, despues.stdout + despues.stderr);
  assert.match(despues.stdout, /✓ el hook bloquea/);
  assert.match(despues.stdout, /sandbox\n  [✓!·] disponible: /, 'doctor carga sandbox-runtime desde la instalación');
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
  assert.ok(
    comandos.some((c) => c.replaceAll('\\', '/').includes('node_modules/remand/dist/remand.js')),
    'el hook apunta al binario instalado',
  );
});

test('empaquetado --publicar: tarball publicable con provenance y metadatos npm', { timeout: 120_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-pub-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pack = spawnSync(process.execPath, [path.join(raiz, 'scripts', 'empaquetar-cli.mjs'), '--sin-compilar', '--publicar', '--destino', base], { cwd: raiz, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  const nombreTgz = `remand-${VERSION}.tgz`;
  const pkg = JSON.parse(spawnSync('tar', ['-xzOf', nombreTgz, 'package/package.json'], { cwd: base, encoding: 'utf8' }).stdout);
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
  assert.match(pack.stdout, /npm publish .* --provenance --access public/);
});
