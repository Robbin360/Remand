// Almacenes de la bóveda: archivo cifrado y llavero del sistema (simulado).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  abrirBoveda,
  AlmacenArchivo,
  AlmacenLlavero,
  elegirBackend,
  iniciarBoveda,
} from '../../packages/boveda/build/index.js';

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-boveda-almacen-'));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
let n = 0;
const carpeta = () => path.join(raiz, `b${++n}`);
const posix = process.platform !== 'win32';
const modo = (ruta) => fs.statSync(ruta).mode & 0o777;

// ------------------------------------------------------------------ archivo cifrado

test('archivo: guardar, leer, listar, quitar y reabrir', () => {
  const dir = carpeta();
  const r = iniciarBoveda('archivo', { dir, env: {} });
  assert.equal(r.nueva, true);
  const a = abrirBoveda({ dir, env: {} });
  a.guardar('STRIPE_SECRET_KEY', 'sk_live_123');
  a.guardar('MULTI', 'línea 1\nlínea 2 ✓');
  assert.equal(a.obtener('STRIPE_SECRET_KEY'), 'sk_live_123');
  assert.deepEqual(a.nombres(), ['MULTI', 'STRIPE_SECRET_KEY']);
  const b = abrirBoveda({ dir, env: {} });
  assert.equal(b.obtener('MULTI'), 'línea 1\nlínea 2 ✓');
  assert.equal(b.obtener('NO_ESTA'), undefined);
  assert.equal(b.quitar('MULTI'), true);
  assert.equal(b.quitar('MULTI'), false);
  assert.deepEqual(abrirBoveda({ dir, env: {} }).nombres(), ['STRIPE_SECRET_KEY']);
  // el archivo no contiene el valor en claro
  const crudo = fs.readFileSync(path.join(dir, 'boveda.json'), 'utf8');
  assert.doesNotMatch(crudo, /sk_live_123/);
  if (posix) {
    assert.equal(modo(dir), 0o700);
    assert.equal(modo(path.join(dir, 'llave')), 0o600);
    assert.equal(modo(path.join(dir, 'boveda.json')), 0o600);
    assert.equal(modo(path.join(dir, 'config.json')), 0o600);
  }
});

test('archivo: nombres inválidos se rechazan', () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {} });
  const a = abrirBoveda({ dir, env: {} });
  for (const malo of ['../x', 'a b', '', '1ABC', 'x'.repeat(200)]) assert.throws(() => a.guardar(malo, 'v'), /nombre inválido/);
});

test('archivo: otra llave no abre; un valor movido a otro nombre no descifra (AAD)', () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {} });
  const a = abrirBoveda({ dir, env: {} });
  a.guardar('A', 'valor-a');
  a.guardar('B', 'valor-b');
  // manipulación: copiar el cifrado de A sobre B
  const ruta = path.join(dir, 'boveda.json');
  const datos = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  datos.entradas.B = { ...datos.entradas.A };
  fs.writeFileSync(ruta, JSON.stringify(datos));
  assert.throws(() => abrirBoveda({ dir, env: {} }).obtener('B'), /dañada o fue manipulada/);
  assert.equal(abrirBoveda({ dir, env: {} }).obtener('A'), 'valor-a');
  // otra llave
  fs.writeFileSync(path.join(dir, 'llave'), Buffer.alloc(32, 7).toString('base64'), { mode: 0o600 });
  assert.throws(() => abrirBoveda({ dir, env: {} }), /la llave no abre/);
});

test('archivo: llave con permisos abiertos se rechaza (como ssh)', { skip: !posix }, () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {} });
  fs.chmodSync(path.join(dir, 'llave'), 0o644);
  assert.throws(() => abrirBoveda({ dir, env: {} }), /permisos demasiado abiertos/);
});

test('archivo: llave fuera de la carpeta con REMAND_BOVEDA_LLAVE', () => {
  const dir = carpeta();
  const llave = path.join(raiz, `llave-${n}`);
  const env = { REMAND_BOVEDA_LLAVE: llave };
  iniciarBoveda('archivo', { dir, env });
  assert.ok(fs.existsSync(llave));
  assert.ok(!fs.existsSync(path.join(dir, 'llave')));
  abrirBoveda({ dir, env }).guardar('X', 'y-valor');
  assert.equal(abrirBoveda({ dir, env }).obtener('X'), 'y-valor');
  assert.throws(() => abrirBoveda({ dir, env: {} }), /falta el archivo de llave/);
});

test('archivo: con frase (scrypt costoso) y frase equivocada', () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {}, archivo: { conFrase: true, frase: () => 'una frase bastante larga' } });
  assert.ok(!fs.existsSync(path.join(dir, 'llave')));
  const a = AlmacenArchivo.abrir(dir, { frase: () => 'una frase bastante larga' });
  a.guardar('DB', 'postgres://u:p@h/db');
  assert.equal(AlmacenArchivo.abrir(dir, { frase: () => 'una frase bastante larga' }).obtener('DB'), 'postgres://u:p@h/db');
  assert.throws(() => AlmacenArchivo.abrir(dir, { frase: () => 'otra frase cualquiera' }), /frase incorrecta/);
  assert.throws(() => AlmacenArchivo.abrir(dir, {}), /frase/);
  assert.throws(() => iniciarBoveda('archivo', { dir: carpeta(), env: {}, archivo: { conFrase: true, frase: () => 'corta' } }), /12 caracteres/);
});

test('archivo: dos procesos que guardan no se pisan (relee antes de escribir)', () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {} });
  const a = abrirBoveda({ dir, env: {} });
  const b = abrirBoveda({ dir, env: {} });
  a.guardar('A', '1111');
  b.guardar('B', '2222');
  assert.deepEqual(abrirBoveda({ dir, env: {} }).nombres(), ['A', 'B']);
});

// ------------------------------------------------------------------ llavero simulado

/** Llavero en memoria que imita a security / secret-tool / PasswordVault y registra cada llamada. */
function llaveroFalso() {
  const datos = new Map();
  const llamadas = [];
  const ejecutor = (comando, args, entrada = '') => {
    llamadas.push({ comando, args, entrada });
    if (comando === 'secret-tool') {
      const cuenta = args[args.indexOf('account') + 1];
      if (args[0] === 'store') return datos.set(cuenta, entrada), { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'lookup') return datos.has(cuenta) ? { status: 0, stdout: datos.get(cuenta), stderr: '' } : { status: 1, stdout: '', stderr: '' };
      if (args[0] === 'clear') return datos.delete(cuenta), { status: 0, stdout: '', stderr: '' };
    }
    if (comando === 'security') {
      if (args[0] === '-i') {
        const m = /^add-generic-password -U -a (\S+) -s remand -w (\S+)\n$/.exec(entrada);
        if (!m) return { status: 1, stdout: '', stderr: 'sintaxis' };
        datos.set(m[1], m[2]);
        return { status: 0, stdout: '', stderr: '' };
      }
      const cuenta = args[args.indexOf('-a') + 1];
      if (args[0] === 'find-generic-password') return datos.has(cuenta) ? { status: 0, stdout: `${datos.get(cuenta)}\n`, stderr: '' } : { status: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' };
      if (args[0] === 'delete-generic-password') return datos.delete(cuenta) ? { status: 0, stdout: '', stderr: '' } : { status: 44, stdout: '', stderr: 'could not be found' };
    }
    if (comando === 'powershell') {
      const cuenta = /Retrieve\('remand','([^']+)'\)|PasswordCredential\('remand','([^']+)'/.exec(entrada);
      const nombre = cuenta[1] ?? cuenta[2];
      const add = /PasswordCredential\('remand','[^']+','([^']+)'\)/.exec(entrada);
      if (add) return datos.set(nombre, add[1]), { status: 0, stdout: '', stderr: '' };
      if (/RetrievePassword/.test(entrada)) return datos.has(nombre) ? { status: 0, stdout: datos.get(nombre), stderr: '' } : { status: 44, stdout: '', stderr: '' };
      return datos.delete(nombre) ? { status: 0, stdout: '', stderr: '' } : { status: 44, stdout: '', stderr: '' };
    }
    return { status: 127, stdout: '', stderr: 'no existe' };
  };
  return { datos, llamadas, ejecutor };
}

for (const sistema of ['libsecret', 'macos', 'windows']) {
  test(`llavero ${sistema} (simulado): ida y vuelta, índice de nombres y el valor nunca en argv`, () => {
    const dir = carpeta();
    const f = llaveroFalso();
    const a = new AlmacenLlavero(sistema, dir, f.ejecutor);
    const valor = 'sk_live_Valor con espacios y "comillas" ✓';
    a.guardar('STRIPE', valor);
    a.guardar('OTRA', 'x-y-z-w');
    assert.equal(a.obtener('STRIPE'), valor);
    assert.equal(a.obtener('NADA'), undefined);
    assert.deepEqual(a.nombres(), ['OTRA', 'STRIPE']);
    assert.equal(a.quitar('OTRA'), true);
    assert.equal(a.quitar('OTRA'), false);
    assert.deepEqual(new AlmacenLlavero(sistema, dir, f.ejecutor).nombres(), ['STRIPE']);
    for (const l of f.llamadas) {
      assert.ok(!l.args.join(' ').includes('sk_live'), `valor en argv: ${l.comando} ${l.args.join(' ')}`);
      assert.ok(!l.args.join(' ').includes(Buffer.from(valor).toString('base64')), 'valor codificado en argv');
    }
    // el índice tiene nombres, no valores
    const indice = fs.readFileSync(path.join(dir, 'indice.json'), 'utf8');
    assert.doesNotMatch(indice, /sk_live|b64:/);
    // en el llavero queda codificado con el servicio remand
    assert.match([...f.datos.values()][0], /^b64:/);
  });
}

test('llavero: un error del sistema no repite stdout (podría traer un valor)', () => {
  const a = new AlmacenLlavero('libsecret', carpeta(), () => ({ status: 3, stdout: 'b64:c2VjcmV0bw==', stderr: 'dbus caído' }));
  assert.throws(() => a.obtener('X'), (e) => /dbus caído/.test(e.message) && !/c2VjcmV0bw/.test(e.message));
});

/** Binarios falsos en el PATH: secret-tool y security de mentira que guardan en una carpeta. */
function binariosFalsos() {
  const bin = path.join(raiz, `bin${++n}`);
  const datos = path.join(raiz, `llavero${n}`);
  fs.mkdirSync(bin);
  fs.mkdirSync(datos);
  const comun = `const fs=require('fs'),p=require('path');const D=${JSON.stringify(datos)};const a=process.argv.slice(2);const leer=()=>fs.readFileSync(0,'utf8');`;
  fs.writeFileSync(
    path.join(bin, 'secret-tool'),
    `#!/usr/bin/env node\n${comun}const c=a[a.indexOf('account')+1];const f=p.join(D,c);` +
      `if(a[0]==='store'){fs.writeFileSync(f,leer());process.exit(0)}` +
      `if(a[0]==='lookup'){if(!fs.existsSync(f))process.exit(1);process.stdout.write(fs.readFileSync(f));process.exit(0)}` +
      `if(a[0]==='clear'){fs.rmSync(f,{force:true});process.exit(0)}process.exit(2)\n`,
    { mode: 0o755 }
  );
  return { bin, datos };
}

test('auto en Linux con secret-tool y D-Bus: elige libsecret tras la prueba de ida y vuelta', { skip: !posix }, () => {
  const { bin, datos } = binariosFalsos();
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/falso' };
  const dir = carpeta();
  assert.equal(elegirBackend('auto', { dir, env, platform: 'linux' }).backend, 'libsecret');
  assert.deepEqual(fs.readdirSync(datos), [], 'la prueba se borra');
  // sin D-Bus o sin el binario: archivo
  assert.equal(elegirBackend('auto', { dir, env: { ...env, DBUS_SESSION_BUS_ADDRESS: '' }, platform: 'linux' }).backend, 'archivo');
  assert.equal(elegirBackend('auto', { dir, env: { PATH: '/nada' }, platform: 'linux' }).backend, 'archivo');
  // un secret-tool que falla: archivo, con nota
  const roto = elegirBackend('auto', { dir, env, platform: 'linux', ejecutor: () => ({ status: 1, stdout: '', stderr: 'locked' }) });
  assert.equal(roto.backend, 'archivo');
  assert.match(roto.nota, /no respondió/);
});

test('CLI con secret-tool falso: agregar por stdin, run lo inyecta, el llavero tiene el valor', { skip: !posix || process.platform !== 'linux' }, () => {
  const { bin, datos } = binariosFalsos();
  const home = path.join(raiz, `home${n}`);
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/falso' };
  delete env.REMAND_BOVEDA_DIR;
  delete env.REMAND_HOME;
  const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
  const cli = (args, input) => spawnSync(process.execPath, [HOOK, ...args], { env, input, encoding: 'utf8', cwd: home });
  assert.match(cli(['boveda', 'iniciar']).stdout, /libsecret/);
  assert.equal(cli(['boveda', 'agregar', 'TOKEN'], 'tok_abcdef123456\n').status, 0);
  assert.equal(fs.readFileSync(path.join(datos, 'TOKEN'), 'utf8'), `b64:${Buffer.from('tok_abcdef123456').toString('base64')}`);
  assert.equal(cli(['boveda', 'lista']).stdout, 'TOKEN\n');
  const r = spawnSync(process.execPath, [HOOK, 'run', '--', process.execPath, '-e', 'process.stdout.write(String(process.env.TOKEN.length))'], { env: { ...env, TOKEN: 'remand://TOKEN' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '16');
});

test('archivo: 8 procesos simultáneos no pierden entradas (lock entre procesos)', async () => {
  const dir = carpeta();
  iniciarBoveda('archivo', { dir, env: {} });
  const modulo = pathToFileURL(path.resolve('packages/boveda/build/index.js')).href;
  const procesos = [];
  for (let p = 0; p < 8; p++) {
    const codigo = `import { abrirBoveda } from ${JSON.stringify(modulo)};\nconst a = abrirBoveda({ dir: ${JSON.stringify(dir)}, env: {} });\nfor (let i = 0; i < 5; i++) a.guardar('P${p}_' + i, 'valor-${p}-' + i);\n`;
    procesos.push(new Promise((resolve, reject) => {
      const hijo = spawn(process.execPath, ['--input-type=module', '-e', codigo], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      hijo.stderr.on('data', (d) => { err += d; });
      hijo.on('error', reject);
      hijo.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`proceso ${p} salió ${code}: ${err}`)));
    }));
  }
  await Promise.all(procesos);
  const nombres = abrirBoveda({ dir, env: {} }).nombres();
  assert.equal(nombres.length, 40);
  for (let p = 0; p < 8; p++) {
    for (let i = 0; i < 5; i++) assert.equal(abrirBoveda({ dir, env: {} }).obtener(`P${p}_${i}`), `valor-${p}-${i}`);
  }
});
