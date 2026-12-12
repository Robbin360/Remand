// El tarball del CLI se instala con `npm install -g` en un prefijo temporal, sin
// paquetes @remand/* publicados (van en el bundle), y `remand doctor` / `remand init`
// corren. Su única dependencia es @anthropic-ai/sandbox-runtime (se baja de npm o de
// la caché local: --prefer-offline).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8')).version;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

test('npm pack del CLI -> npm install -g en un prefijo temporal -> remand funciona', { timeout: 120_000 }, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pack-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pack = spawnSync(process.execPath, [path.join(raiz, 'scripts', 'empaquetar-cli.mjs'), '--sin-compilar', '--destino', base], { cwd: raiz, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  const tgz = path.join(base, `remand-${VERSION}.tgz`);
  assert.ok(fs.existsSync(tgz), 'el tarball se llama remand-<versión>.tgz');

  const lista = spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
  assert.deepEqual(lista, ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/dist/remand-opencode.js', 'package/dist/remand.js', 'package/package.json']);
  const pkg = JSON.parse(spawnSync('tar', ['-xzOf', tgz, 'package/package.json'], { encoding: 'utf8' }).stdout);
  assert.equal(pkg.private, true, 'no se puede publicar por accidente');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['@anthropic-ai/sandbox-runtime'], 'todo lo de Remand va en el bundle; sólo sandbox-runtime queda como dependencia');
  assert.match(pkg.dependencies['@anthropic-ai/sandbox-runtime'], /^\d+\.\d+\.\d+$/, 'versión fija');

  const prefijo = path.join(base, 'prefijo');
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proyecto');
  fs.mkdirSync(home);
  fs.mkdirSync(proyecto);
  const env = { ...process.env, HOME: home, USERPROFILE: home, npm_config_cache: process.env.npm_config_cache || path.join(os.homedir(), '.npm'), npm_config_update_notifier: 'false' };
  for (const m of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'OPENCODE', 'REINS_HOME', 'REINS_POLICY_PATH', 'REINS_AUDIT_PATH']) delete env[m];
  const inst = spawnSync(npm, ['install', '-g', '--prefix', prefijo, '--prefer-offline', '--no-audit', '--no-fund', tgz], { env, encoding: 'utf8', timeout: 90_000 });
  assert.equal(inst.status, 0, inst.stderr);

  const bin = process.platform === 'win32' ? path.join(prefijo, 'remand.cmd') : path.join(prefijo, 'bin', 'remand');
  const remand = (args) => spawnSync(bin, args, { cwd: proyecto, env: { ...env, PATH: `${path.dirname(bin)}${path.delimiter}${env.PATH}` }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(remand(['--version']).stdout.trim(), `remand ${VERSION}`);
  const alias = spawnSync(path.join(path.dirname(bin), 'reins-hook'), ['--version'], { env, encoding: 'utf8' });
  assert.equal(alias.stdout.trim(), `remand ${VERSION}`);

  const antes = remand(['doctor']);
  assert.equal(antes.status, 1, 'sin instalar, doctor avisa con exit 1');
  assert.match(antes.stdout, /remand doctor/);
  const init = remand(['init', '--solo', 'claude,opencode']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const despues = remand(['doctor']);
  assert.equal(despues.status, 0, despues.stdout + despues.stderr);
  assert.match(despues.stdout, /✓ el hook bloquea/);
  assert.match(despues.stdout, /sandbox\n  [✓!] disponible: /, 'doctor carga sandbox-runtime desde la instalación');
  const settings = fs.readFileSync(path.join(proyecto, '.claude', 'settings.local.json'), 'utf8');
  assert.ok(settings.includes(path.join('node_modules', 'remand', 'dist', 'remand.js')), 'el hook apunta al binario instalado');
});
