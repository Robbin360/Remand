// Resolución de los binarios nativos que viven en paquetes opcionales por
// os/cpu: el paquete principal ya no los incluye.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PAQUETES_BINARIOS, paqueteBinario, rutaBinarioPlataforma } from '../../packages/sandbox/build/vendor.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../../packages/sandbox/package.json', import.meta.url), 'utf8')).version;

function paqueteFalso(base, nombre, archivo) {
  const dir = path.join(base, 'node_modules', nombre);
  fs.mkdirSync(archivo ? path.dirname(path.join(dir, archivo)) : dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: nombre, version: VERSION }));
  if (archivo) fs.writeFileSync(path.join(dir, archivo), 'binario de prueba');
  return { dir, requerir: createRequire(path.join(base, 'index.js')) };
}

// En macOS `os.tmpdir()` (/var/folders/…) es symlink de /private/var/… y la
// resolución de Node devuelve la realpath; se normalizan los dos lados.
const real = (p) => fs.realpathSync(p);

test('los paquetes opcionales cubren win32/linux x64/arm64 y el JAR no es uno de ellos', () => {
  assert.deepEqual(
    PAQUETES_BINARIOS.map((p) => `${p.nombre}:${p.os}/${p.cpu}:${p.archivo}`),
    [
      'remand-win32-x64:win32/x64:bin/srt-win.exe',
      'remand-win32-arm64:win32/arm64:bin/srt-win.exe',
      'remand-linux-x64:linux/x64:bin/apply-seccomp',
      'remand-linux-arm64:linux/arm64:bin/apply-seccomp',
    ],
  );
  assert.equal(paqueteBinario('darwin', 'arm64'), undefined);
  assert.equal(paqueteBinario('win32', 'x64')?.nombre, 'remand-win32-x64');
});

test('rutaBinarioPlataforma encuentra el binario del paquete opcional instalado', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-vendor-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const win = paqueteFalso(base, 'remand-win32-x64', 'bin/srt-win.exe');
  assert.equal(
    real(rutaBinarioPlataforma('win32', 'x64', { requerir: win.requerir })),
    real(path.join(win.dir, 'bin', 'srt-win.exe')),
  );
  const linux = paqueteFalso(base, 'remand-linux-arm64', 'bin/apply-seccomp');
  assert.equal(
    real(rutaBinarioPlataforma('linux', 'arm64', { requerir: linux.requerir })),
    real(path.join(linux.dir, 'bin', 'apply-seccomp')),
  );
});

test('sin el paquete opcional, el error nombra el paquete y explica cómo instalarlo', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-vendor-falta-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const requerir = createRequire(path.join(base, 'index.js'));
  assert.throws(
    () => rutaBinarioPlataforma('linux', 'x64', { requerir }),
    (error) => {
      assert.match(error.message, new RegExp(`falta el paquete opcional remand-linux-x64@${VERSION}`));
      assert.match(error.message, new RegExp(`npm install -g remand-linux-x64@${VERSION}`));
      assert.match(error.message, new RegExp(`npm install remand-linux-x64@${VERSION}`));
      assert.match(error.message, /--omit=optional/);
      assert.doesNotMatch(error.message, /ENOENT/);
      return true;
    },
  );
});

test('en el checkout del monorepo usa el vendor de sandbox-runtime si falta el paquete opcional', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-vendor-dev-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const srt = path.join(base, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
  fs.mkdirSync(path.join(srt, 'vendor', 'seccomp', 'x64'), { recursive: true });
  fs.writeFileSync(path.join(srt, 'package.json'), JSON.stringify({ name: '@anthropic-ai/sandbox-runtime', version: '0.0.83' }));
  fs.writeFileSync(path.join(srt, 'vendor', 'seccomp', 'x64', 'apply-seccomp'), 'binario de prueba');
  const requerir = createRequire(path.join(base, 'index.js'));
  assert.equal(
    real(rutaBinarioPlataforma('linux', 'x64', { requerir })),
    real(path.join(srt, 'vendor', 'seccomp', 'x64', 'apply-seccomp')),
  );
});

test('si el paquete está instalado pero falta el binario, el error lo dice y cómo reinstalar', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-vendor-sin-bin-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { requerir } = paqueteFalso(base, 'remand-win32-arm64', null);
  assert.throws(
    () => rutaBinarioPlataforma('win32', 'arm64', { requerir }),
    new RegExp(`remand-win32-arm64@${VERSION} está instalado pero no contiene bin/srt-win\\.exe`),
  );
});

test('una plataforma sin paquete nativo (macOS) falla con un mensaje explícito', () => {
  assert.throws(
    () => rutaBinarioPlataforma('darwin', 'arm64'),
    /remand no publica binarios nativos para darwin\/arm64/,
  );
});
