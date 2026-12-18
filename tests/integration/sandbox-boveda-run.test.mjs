// `remand run` dentro de `remand sandbox`: el comando exacto permitido resuelve sus
// referencias en el broker del host; uno no permitido sigue bloqueado.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, iniciarBoveda } from '../../packages/boveda/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/reins-hook.js');
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sbx-run-')));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
const home = path.join(raiz, 'home');
const proyecto = path.join(raiz, 'proj');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(proyecto, { recursive: true });
fs.writeFileSync(path.join(proyecto, '.env'), 'TOKEN=remand://TOKEN\n');
fs.writeFileSync(path.join(proyecto, 'prueba.js'), 'process.stdout.write("LONGITUD=" + String(process.env.TOKEN?.length ?? 0) + "\\n");\n');
fs.writeFileSync(path.join(proyecto, 'otro.js'), 'process.stdout.write("no-deberia-llegar\\n");\n');
const env = { ...process.env, HOME: home, USERPROFILE: home, REINS_HOME: path.join(home, '.remand') };
delete env.REINS_POLICY_PATH;
delete env.REINS_AUDIT_PATH;
const verificacion = spawnSync(process.execPath, [HOOK, 'sandbox', 'verificar'], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
const opciones = { skip: verificacion.status === 0 ? false : `sandbox no disponible: ${(verificacion.stdout + verificacion.stderr).trim().replace(/\s+/g, ' ')}` };

const dirBoveda = path.join(home, '.remand', 'boveda');
iniciarBoveda('archivo', { dir: dirBoveda, env: process.env });
abrirBoveda({ dir: dirBoveda, env: process.env }).guardar('TOKEN', 'x'.repeat(16));
const permitir = spawnSync(process.execPath, [HOOK, 'boveda', 'permitir', '--', 'node', 'prueba.js'], { cwd: proyecto, env, encoding: 'utf8' });
assert.equal(permitir.status, 0, permitir.stderr);

const sandbox = (script) => spawnSync(process.execPath, [HOOK, 'sandbox', '--', 'sh', '-c', script], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });

test('remand run permitido dentro del sandbox resuelve la referencia en el host', opciones, () => {
  const r = sandbox(`node ${shq(HOOK)} run -- node prueba.js`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /LONGITUD=16/);
  assert.doesNotMatch(r.stdout, /xxxxxxxxxxxxxxxx/, 'la salida sigue redactada por remand run');
});

test('remand run no permitido dentro del sandbox no recibe el valor', opciones, () => {
  const r = sandbox(`node ${shq(HOOK)} run -- node otro.js`);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /broker no permitió resolver|no está permitido/);
  assert.doesNotMatch(r.stdout + r.stderr, /no-deberia-llegar/);
});
