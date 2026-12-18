// Bóveda con el llavero REAL del sistema operativo (no simulado).
//
// En Windows y macOS se ejecuta si la herramienta del sistema está. En Linux hace
// falta secret-tool y una sesión de D-Bus con Secret Service (CI la prepara con
// dbus-run-session + gnome-keyring-daemon). Con REMAND_TEST_LLAVERO_REAL=1, que la
// plataforma no esté lista es un fallo, no un skip: así CI no puede pasar en verde
// por no haber probado nada.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, elegirBackend, iniciarBoveda, tieneComando } from '../../packages/boveda/build/index.js';

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-llavero-real-'));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));

const backend = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'libsecret' : process.platform === 'win32' ? 'windows' : null;
const programa = backend === 'macos' ? 'security' : backend === 'libsecret' ? 'secret-tool' : 'powershell';
// El Secret Service de gnome-keyring puede tardar varios segundos en responder tras
// arrancar el daemon de D-Bus: secret-tool existe pero el primer store falla. Se
// espera readiness antes de decidir disponibilidad (medido en CI: la primera
// escritura contra un daemon recién arrancado fallaba).
function secretToolListo() {
  for (let i = 0; i < 40; i++) {
    if (spawnSync('secret-tool', ['search', '--all', 'service', '__remand_readiness__'], { encoding: 'utf8', timeout: 5_000 }).status === 0) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  return false;
}
const disponible = Boolean(backend) && tieneComando(programa) &&
  (backend !== 'libsecret' || (Boolean(process.env.DBUS_SESSION_BUS_ADDRESS) && secretToolListo()));
const obligatoria = process.env.REMAND_TEST_LLAVERO_REAL === '1';
// Si la variable pide el llavero real, la falta de llavero no puede ser un skip:
// node:test marca skip aunque el motivo diga "FALLO DE ENTORNO", así que el test
// debe correr y fallar en el assert.fail del cuerpo. Sin la variable, el skip
// mantiene `npm test` verde en máquinas sin llavero.
const opciones = {
  skip: !disponible && !obligatoria
    ? `llavero real no disponible (${backend ?? process.platform})`
    : false,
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
