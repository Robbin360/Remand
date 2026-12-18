// La bóveda vive en el llavero real, pero el agente de DENTRO del sandbox no
// puede leerla: se prueban secret-tool, Keychain y Credential Manager contra
// valores creados fuera por el propio almacén del sistema.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, iniciarBoveda, tieneComando } from '../../packages/boveda/build/index.js';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const backend = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'libsecret' : process.platform === 'win32' ? 'windows' : null;
const programa = backend === 'macos' ? 'security' : backend === 'libsecret' ? 'secret-tool' : 'powershell';
const llaveroDisponible = Boolean(backend) && tieneComando(programa) && (backend !== 'libsecret' || Boolean(process.env.DBUS_SESSION_BUS_ADDRESS));
const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-boveda-sbx-')));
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
const env = { ...process.env, HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand') };
delete env.REMAND_POLICY_PATH;
delete env.REMAND_AUDIT_PATH;
const verificacion = spawnSync(process.execPath, [HOOK, 'sandbox', 'verificar'], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
// Mismo gate que sandbox.test.mjs y sandbox-boveda-run: verificar arma la política
// pero no lanza bwrap; en runners con userns restringido el lanzamiento falla y la
// suite debe saltarse con motivo visible en CI (avisoSkipEnCI más abajo).
const lanzamiento = process.platform === 'win32'
  ? { status: 0, stdout: '', stderr: '' }
  : spawnSync(process.execPath, [HOOK, 'sandbox', '--', process.execPath, '-e', '0'], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
// En algunas máquinas (sesiones de servicio del runner de CI) el Credential Manager
// no responde ni afuera del sandbox. Si no puede guardar, no hay nada que probar:
// se salta en vez de fallar por una limitación del almacén del sistema.
const pruebaLlavero = (() => {
  if (!backend || !llaveroDisponible) return false;
  try {
    const dir = path.join(raiz, 'prueba');
    iniciarBoveda(backend, { dir, env: process.env });
    const b = abrirBoveda({ dir, env: process.env });
    b.guardar('REMAND_PRUEBA_LLAVERO', 'x');
    b.quitar('REMAND_PRUEBA_LLAVERO');
    return true;
  } catch {
    return false;
  }
})();
const opciones = {
  skip: !backend
    ? 'plataforma sin llavero del sistema'
    : !llaveroDisponible
      ? `llavero real no disponible (${backend}/${programa})`
      : !pruebaLlavero
        ? `el llavero real del sistema no responde en esta máquina (${backend})`
        : verificacion.status === 0 && lanzamiento.status === 0
          ? false
          : `sandbox no disponible o no lanzable: ${(verificacion.stdout + verificacion.stderr + lanzamiento.stdout + lanzamiento.stderr).trim().replace(/\s+/g, ' ')}`,
};
// Con las tres plataformas de CI existe un backend; cualquier salto aquí es del
// entorno (llavero que no responde o sandbox que no arma) y debe verse en CI.
avisoSkipEnCI(backend ? opciones.skip : false);

const nombre = `REMAND_SANDBOX_${process.pid}`;
const valor = `secreto-sandbox-${Date.now()}`;
const bovedaDir = path.join(home, '.remand', 'boveda');

test('el agente dentro del sandbox no puede leer el secreto del llavero real', opciones, () => {
  // Iniciar y escribir con el almacén real del equipo (fuera del sandbox).
  iniciarBoveda(backend, { dir: bovedaDir, env: process.env });
  const boveda = abrirBoveda({ dir: bovedaDir, env: process.env });
  boveda.guardar(nombre, valor);
  try {
    assert.equal(boveda.obtener(nombre), valor, 'el valor existe fuera del sandbox');
    let script;
    if (backend === 'libsecret') script = `secret-tool lookup service remand account ${nombre} 2>/dev/null || echo LLAVERO_NEGADO`;
    else if (backend === 'macos') script = `security find-generic-password -a ${nombre} -s remand -w 2>/dev/null || echo LLAVERO_NEGADO`;
    // El `New-Object` va dentro del try: en algunos runners PowerShell niega el acceso
    // al cwd antes de crear el vault; eso también es una negación clara, no una fuga.
    else script = `try { $v=New-Object Windows.Security.Credentials.PasswordVault; $c=$v.Retrieve('remand','${nombre}'); $c.RetrievePassword() } catch { echo LLAVERO_NEGADO }`;
    const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--', backend === 'libsecret' || backend === 'macos' ? 'sh' : 'powershell.exe', ...(backend === 'libsecret' || backend === 'macos' ? ['-c', script] : ['-NoProfile', '-NonInteractive', '-Command', script])], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
    assert.doesNotMatch(r.stdout, /secreto-sandbox/, 'el sandbox entregó el valor del llavero');
    // Dos formas de negación: el catch del script o, en algunos runners, el arranque
    // mismo de PowerShell negando el cwd. Ninguna entrega el secreto.
    if (r.status === 0) {
      assert.match(r.stdout, /LLAVERO_NEGADO/, 'el comando del llavero falló de forma inesperada sin negación clara');
    } else {
      assert.match(r.stdout + r.stderr, /LLAVERO_NEGADO|denied/i, `el sandbox negó el acceso de forma inesperada: ${r.stdout} ${r.stderr}`);
    }
  } finally {
    boveda.quitar(nombre);
  }
});

test('las carpetas de llaveros del sistema tampoco se leen dentro del sandbox', opciones, () => {
  const rutas = backend === 'macos'
    ? ['~/Library/Keychains']
    : backend === 'libsecret'
      ? ['~/.local/share/keyrings']
      : [];
  if (!rutas.length) return; // Windows Credential Manager no vive en una carpeta del usuario.
  const script = `${rutas.map((r) => `ls ${r} >/dev/null 2>&1 && echo ${r}_PASO || true`).join('; ')}; echo FIN`;
  const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--', 'sh', '-c', script], { cwd: proyecto, env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /_PASO/);
  assert.match(r.stdout, /FIN/);
});
