// `remand deshacer <id>` sobre un respaldo cuyo estado era "el archivo no existía"
// (el estado anterior que deja una restauración que recreó un archivo borrado): no
// puede decir "Restaurado". No cambia nada y lo dice.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listarRespaldos } from '../../packages/deshacer/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raizTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-volver-')));
test.after(() => fs.rmSync(raizTmp, { recursive: true, force: true }));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function fixture() {
  const cwd = path.join(raizTmp, 'proj');
  const home = path.join(raizTmp, 'home');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'notas.txt'), 'uno\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@t');
  git(cwd, 'config', 'user.name', 't');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  git(cwd, 'config', 'core.autocrlf', 'false');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'inicio');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('REMAND_')) delete env[k];
  Object.assign(env, { HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand') });
  return { cwd, home, env };
}

test('deshacer: volver a un estado en el que el archivo no existía no dice "Restaurado" y no cambia nada', () => {
  const f = fixture();
  const archivo = path.join(f.cwd, 'notas.txt');
  // El hook respalda notas.txt antes de `rm`; luego se borra de verdad.
  const pre = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], {
    cwd: f.cwd,
    env: f.env,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm notas.txt' }, cwd: f.cwd, session_id: 's', tool_use_id: 't1' }),
    encoding: 'utf8',
  });
  assert.equal(pre.status, 0, pre.stderr);
  const [borrado] = listarRespaldos(f.cwd);
  assert.ok(borrado, 'el hook debió crear un respaldo');
  fs.rmSync(archivo);

  const cli = (...args) => spawnSync(process.execPath, [HOOK, 'deshacer', ...args], { cwd: f.cwd, env: f.env, encoding: 'utf8' });

  // Restaurar recrea el archivo y deja el estado anterior ("no existía") en otro respaldo.
  const r1 = cli(borrado.id);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, new RegExp(`^Restaurado ${borrado.id}\\.`));
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'uno\n');
  const previo = r1.stdout.match(/El estado anterior quedó en (\S+) /)?.[1];
  assert.ok(previo, r1.stdout);
  const mPrevio = listarRespaldos(f.cwd).find((m) => m.id === previo);
  assert.equal(mPrevio.archivos.length, 0);
  assert.equal(mPrevio.git, null);

  // Volver a ese estado: no se borra nada y el mensaje no dice "Restaurado".
  const antes = listarRespaldos(f.cwd).map((m) => m.id);
  const r2 = cli(previo);
  assert.equal(r2.status, 0, r2.stderr);
  assert.doesNotMatch(r2.stdout, /Restaurado/);
  assert.doesNotMatch(r2.stdout, /restaurado:/);
  assert.match(r2.stdout, new RegExp(`^No restauré nada de ${previo}: cuando se tomó ese respaldo, lo que cubre no existía \\(no guarda ningún archivo\\)\\.`));
  assert.match(r2.stdout, /no cambié nada/);
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'uno\n', 'el archivo sigue como estaba');
  assert.deepEqual(listarRespaldos(f.cwd).map((m) => m.id), antes, 'no se crea otro respaldo');
});
