// Bóveda con el llavero REAL del sistema operativo (no simulado).
//
// En Windows y macOS se ejecuta si la herramienta del sistema está. En Linux hace
// falta secret-tool y una sesión de D-Bus con Secret Service (CI la prepara con
// dbus-run-session + gnome-keyring-daemon). Con REMAND_TEST_LLAVERO_REAL=1, que la
// plataforma no esté lista es un fallo, no un skip: así CI no puede pasar en verde
// por no haber probado nada.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, elegirBackend, iniciarBoveda, tieneComando } from '../../packages/boveda/build/index.js';

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-llavero-real-'));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));

const backend = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'libsecret' : process.platform === 'win32' ? 'windows' : null;
const programa = backend === 'macos' ? 'security' : backend === 'libsecret' ? 'secret-tool' : 'powershell';
const disponible = Boolean(backend) && tieneComando(programa) && (backend !== 'libsecret' || Boolean(process.env.DBUS_SESSION_BUS_ADDRESS));
const obligatoria = process.env.REMAND_TEST_LLAVERO_REAL === '1';
const opciones = {
  skip: disponible ? false : obligatoria ? `FALLO DE ENTORNO: se pidió llavero real pero ${backend ?? 'la plataforma'} no está disponible (${programa}, D-Bus)` : `llavero real no disponible (${backend ?? process.platform})`,
};

test(`llavero real ${backend}: guardar, leer, reabrir, listar y quitar`, opciones, () => {
  if (!disponible) assert.fail('REMAND_TEST_LLAVERO_REAL=1 exige un llavero real disponible');
  const dir = path.join(raiz, 'boveda');
  const nombre = `REMAND_TEST_${process.pid}`;
  const valor = `valor real con espacios, "comillas", acentos ñ y\nuna segunda línea ${Date.now()}`;
  const iniciada = iniciarBoveda(backend, { dir, env: process.env });
  assert.equal(iniciada.config.backend, backend);
  const a = abrirBoveda({ dir, env: process.env });
  try {
    a.guardar(nombre, valor);
    assert.equal(a.obtener(nombre), valor);
    assert.deepEqual(a.nombres(), [nombre]);
    assert.equal(abrirBoveda({ dir, env: process.env }).obtener(nombre), valor);
    // El índice sólo contiene el nombre; el valor real queda en el almacén del SO.
    const indice = fs.readFileSync(path.join(dir, 'indice.json'), 'utf8');
    assert.ok(indice.includes(nombre));
    assert.ok(!indice.includes('b64:') && !indice.includes(valor));
  } finally {
    if (a.obtener(nombre) !== undefined) a.quitar(nombre);
  }
  assert.equal(a.obtener(nombre), undefined);
  assert.deepEqual(a.nombres(), []);
});

test(`auto elige ${backend} tras una ida y vuelta real`, opciones, () => {
  if (!disponible) assert.fail('REMAND_TEST_LLAVERO_REAL=1 exige un llavero real disponible');
  const dir = path.join(raiz, 'auto');
  const elegido = elegirBackend('auto', { dir, env: process.env });
  assert.equal(elegido.backend, backend, elegido.nota);
  assert.equal(elegido.nota, undefined);
});
