// Bloque 1 — resolución del destino de instalación: `confirmarHomeDestino` no puede
// caer al perfil real (os.homedir()) y debe verificar que el destino sea escribible.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as util from '../../packages/cli/build/util.js';

test('confirmarHomeDestino existe (el arreglo lo agrega)', () => {
  assert.equal(typeof util.confirmarHomeDestino, 'function');
});

test('sin HOME ni USERPROFILE no cae al perfil real: no confirmado', () => {
  const r = util.confirmarHomeDestino({});
  assert.equal(r.confirmado, false);
  assert.match(r.motivo, /HOME|USERPROFILE/);
  // No debe resolver al home real del proceso.
  assert.notEqual(r.home, os.homedir());
});

test('un destino que no se puede crear (un archivo bloquea la carpeta) no se confirma', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-destino-unit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(base, 'bloqueador'), 'x');
  const home = path.join(base, 'bloqueador', 'home');
  const r = util.confirmarHomeDestino({ HOME: home, USERPROFILE: home });
  assert.equal(r.confirmado, false);
  assert.match(r.motivo, /no puedo escribir|destino/i);
  assert.equal(fs.existsSync(home), false, 'no crea el destino bloqueado');
});

test('un destino escribible se confirma y resuelve', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-destino-unit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const r = util.confirmarHomeDestino({ HOME: home, USERPROFILE: home });
  assert.equal(r.confirmado, true, r.motivo);
  assert.equal(path.resolve(r.home), path.resolve(home));
});

test('un destino existente pero no escribible no se confirma (POSIX)', (t) => {
  if (process.platform === 'win32') return t.skip('Windows no aplica chmod a directorios');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-destino-unit-'));
  t.after(() => {
    try { fs.chmodSync(path.join(base, 'home'), 0o700); } catch { /* ya */ }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  fs.chmodSync(home, 0o500);
  const r = util.confirmarHomeDestino({ HOME: home });
  assert.equal(r.confirmado, false);
  assert.match(r.motivo, /no puedo escribir|destino/i);
});
