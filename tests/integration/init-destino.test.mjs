// Bloque 1 — el instalador: `remand init` no puede escribir en un destino que no
// puede confirmar. Sin fallback al perfil real (os.homedir()) y sin instalación
// parcial: si no puede confirmar el directorio destino, sale con error y no escribe nada.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(raiz, 'packages', 'cli', 'build', 'bin', 'remand-hook.js');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-destino-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const proyecto = path.join(base, 'proyecto');
  fs.mkdirSync(proyecto, { recursive: true });
  // Un archivo bloquea la creación de `home`: el destino no se puede confirmar.
  // (Funciona en los tres sistemas: mkdir bajo un archivo falla con ENOTDIR/EEXIST.)
  fs.writeFileSync(path.join(base, 'bloqueador'), 'x');
  const home = path.join(base, 'bloqueador', 'home');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of ['XDG_CONFIG_HOME', 'REMAND_HOME', 'REMAND_POLICY_PATH', 'REMAND_AUDIT_PATH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'OPENCODE', 'REMAND_ENV']) delete env[k];
  const remand = (args, opciones = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: opciones.cwd ?? proyecto, env: { ...env, ...opciones.env }, encoding: 'utf8', timeout: 60_000 });
  return { base, home, proyecto, env, remand };
}

test('init con un destino no confirmable: sale con error y no escribe nada (sin instalación parcial)', (t) => {
  const f = fixture(t);
  const r = f.remand(['init', '--solo', 'claude,opencode', '--sin-git']);
  assert.notEqual(r.status, 0, `init no debe tener éxito:\n${r.stdout}${r.stderr}`);
  // No escribe nada: ni la config del proyecto, ni el manifiesto, ni crea el destino.
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.claude')), 'no debe escribir .claude del proyecto');
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.remand')), 'no debe escribir el manifiesto .remand');
  assert.ok(!fs.existsSync(f.home), 'no debe crear el directorio destino');
  const salida = `${r.stdout}${r.stderr}`;
  assert.match(salida, /no puedo confirmar el destino|no escribí nada/i, `el error debe explicar el destino no confirmado:\n${salida}`);
});

test('init con un destino escribible sigue funcionando (el arreglo no rompe el caso normal)', (t) => {
  const f = fixture(t);
  const home = path.join(f.base, 'home-ok');
  fs.mkdirSync(home, { recursive: true });
  const r = f.remand(['init', '--solo', 'opencode', '--sin-git'], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'remand.js')), 'el plugin se instala en el destino confirmado');
  assert.ok(fs.existsSync(path.join(home, '.remand', 'policies.json')), 'la política se crea en el destino confirmado');
});
