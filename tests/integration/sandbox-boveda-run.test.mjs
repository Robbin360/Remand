// `remand run` dentro de `remand sandbox`: el comando exacto permitido resuelve sus
// referencias en el broker del host; uno no permitido sigue bloqueado.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, iniciarBoveda } from '../../packages/boveda/build/index.js';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sbx-run-')));
test.after(() => {
  try {
    fs.rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // srt-win puede dejar un archivo temporal bloqueado al matar la sesión.
  }
});
const home = path.join(raiz, 'home');
const proyecto = path.join(raiz, 'proj');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(proyecto, { recursive: true });
fs.writeFileSync(path.join(proyecto, '.env'), 'TOKEN=remand://TOKEN\n');
// En Windows, `node archivo.js` exige leer los padres del proyecto (srt-win no los
// concede); `node -e` es un comando exacto y no resuelve archivos.
const comandoPermitido = [process.execPath, '-e', 'process.stdout.write("LONGITUD=" + String(process.env.TOKEN?.length ?? 0))'];
const comandoNoPermitido = [process.execPath, '-e', 'process.stdout.write("no-deberia-llegar")'];
const env = { ...process.env, HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand') };
delete env.REMAND_POLICY_PATH;
delete env.REMAND_AUDIT_PATH;
const verificacion = spawnSync(process.execPath, [HOOK, 'sandbox', 'verificar'], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
// Mismo gate que sandbox.test.mjs: verificar no lanza bwrap; en runners con userns
// restringido el lanzamiento falla y la suite debe saltarse con motivo visible.
const lanzamiento = spawnSync(process.execPath, [HOOK, 'sandbox', '--', 'sh', '-c', 'echo ok'], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
const opciones = {
  skip: verificacion.status === 0 && lanzamiento.status === 0
    ? false
    : `sandbox no disponible o no lanzable: ${(verificacion.stdout + verificacion.stderr + lanzamiento.stdout + lanzamiento.stderr).trim().replace(/\s+/g, ' ')}`,
};
avisoSkipEnCI(opciones.skip);

const dirBoveda = path.join(home, '.remand', 'boveda');
iniciarBoveda('archivo', { dir: dirBoveda, env: process.env });
abrirBoveda({ dir: dirBoveda, env: process.env }).guardar('TOKEN', 'x'.repeat(16));
const permitir = spawnSync(process.execPath, [HOOK, 'boveda', 'permitir', '--', ...comandoPermitido], { cwd: proyecto, env, encoding: 'utf8' });
assert.equal(permitir.status, 0, permitir.stderr);

const sandbox = (comando) => spawnSync(process.execPath, [HOOK, 'sandbox', '--', ...comando], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });

test('remand run permitido dentro del sandbox resuelve la referencia en el host', opciones, () => {
  const r = sandbox([process.execPath, HOOK, 'run', '--', ...comandoPermitido]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /LONGITUD=16/);
  assert.doesNotMatch(r.stdout, /xxxxxxxxxxxxxxxx/, 'la salida sigue redactada por remand run');
});

test('remand run no permitido dentro del sandbox no recibe el valor', opciones, () => {
  const r = sandbox([process.execPath, HOOK, 'run', '--', ...comandoNoPermitido]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /broker no permitió resolver|no está permitido/);
  assert.doesNotMatch(r.stdout + r.stderr, /no-deberia-llegar/);
});
