// `remand deshacer <id>` deja el estado anterior en otro respaldo P. Si P no guarda
// archivos ni git (lo que cubría no existía, p. ej. el archivo que la restauración
// recreó), `remand deshacer P` no vuelve a nada: no borra lo restaurado. La salida
// no puede ofrecer "para volver: remand deshacer P" en ese caso; dice que no se
// puede reponer. Si P sí guarda algo, la pista sigue.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listarRespaldos } from '../../packages/deshacer/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raizTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-pista-volver-')));
test.after(() => fs.rmSync(raizTmp, { recursive: true, force: true }));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

let n = 0;
function fixture(archivos) {
  const base = path.join(raizTmp, `caso-${++n}`);
  const cwd = path.join(base, 'proj');
  const home = path.join(base, 'home');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const [nombre, contenido] of Object.entries(archivos)) fs.writeFileSync(path.join(cwd, nombre), contenido);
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
  const cli = (...args) => spawnSync(process.execPath, [HOOK, 'deshacer', ...args], { cwd, env, encoding: 'utf8' });
  return { cwd, env, cli };
}

/** El hook respalda lo que `comando` va a borrar; devuelve ese respaldo (S). */
function respaldarAntesDe(f, comando) {
  const pre = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], {
    cwd: f.cwd,
    env: f.env,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: comando }, cwd: f.cwd, session_id: 's', tool_use_id: `t${n}` }),
    encoding: 'utf8',
  });
  assert.equal(pre.status, 0, pre.stderr);
  const [s] = listarRespaldos(f.cwd);
  assert.ok(s, 'el hook debió crear un respaldo');
  return s;
}

function respaldoNuevo(f, antes) {
  const nuevos = listarRespaldos(f.cwd).filter((m) => !antes.includes(m.id));
  assert.equal(nuevos.length, 1, 'restaurar deja exactamente un respaldo nuevo (el estado anterior)');
  return nuevos[0];
}

test('deshacer: si el estado anterior no guarda archivos ni git, no ofrece "para volver" y dice que no se puede reponer', () => {
  const f = fixture({ 'notas.txt': 'uno\n' });
  const archivo = path.join(f.cwd, 'notas.txt');
  const s = respaldarAntesDe(f, 'rm notas.txt');
  fs.rmSync(archivo);

  const antes = listarRespaldos(f.cwd).map((m) => m.id);
  const r = f.cli(s.id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^Restaurado ${s.id}\\.`));
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'uno\n');

  const p = respaldoNuevo(f, antes);
  assert.equal(p.archivos.length, 0);
  assert.equal(p.git, null);

  assert.doesNotMatch(r.stdout, /para volver/);
  assert.doesNotMatch(r.stdout, new RegExp(`remand deshacer ${p.id}`));
  assert.ok(
    r.stdout.includes(`  El estado anterior quedó en ${p.id} (no se puede reponer: lo que cubría no existía, así que ese respaldo no guarda archivos ni git)\n`),
    r.stdout
  );
  assert.match(r.stdout, /restaurado: notas\.txt/);

  // Y es verdad: deshacer P no borra el archivo recreado.
  const r2 = f.cli(p.id);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'uno\n');
});

test('deshacer (control): si el estado anterior guarda el archivo, la pista "para volver" sigue y es verdad', () => {
  const f = fixture({ 'notas.txt': 'uno\n' });
  const archivo = path.join(f.cwd, 'notas.txt');
  const s = respaldarAntesDe(f, 'rm notas.txt');
  // En vez de borrarlo, el archivo cambia: al restaurar S, P guarda la versión actual.
  fs.writeFileSync(archivo, 'dos\n');

  const antes = listarRespaldos(f.cwd).map((m) => m.id);
  const r = f.cli(s.id);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'uno\n');
  const p = respaldoNuevo(f, antes);
  assert.equal(p.archivos.length, 1);
  assert.ok(r.stdout.includes(`  El estado anterior quedó en ${p.id} (para volver: remand deshacer ${p.id})\n`), r.stdout);
  assert.doesNotMatch(r.stdout, /no se puede reponer/);

  const r2 = f.cli(p.id);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, new RegExp(`^Restaurado ${p.id}\\.`));
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'dos\n', 'deshacer P vuelve al estado anterior');
});

test('deshacer (control): con varias rutas, si alguna existía el estado anterior guarda algo y la pista sigue', () => {
  const f = fixture({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const s = respaldarAntesDe(f, 'rm a.txt b.txt');
  assert.equal(s.archivos.length, 2, JSON.stringify(s.archivos.map((a) => a.ruta)));
  fs.rmSync(path.join(f.cwd, 'a.txt'));

  const antes = listarRespaldos(f.cwd).map((m) => m.id);
  const r = f.cli(s.id);
  assert.equal(r.status, 0, r.stderr);
  const p = respaldoNuevo(f, antes);
  assert.equal(p.archivos.length, 1);
  assert.ok(r.stdout.includes(`  El estado anterior quedó en ${p.id} (para volver: remand deshacer ${p.id})\n`), r.stdout);
  assert.doesNotMatch(r.stdout, /no se puede reponer/);
});
