// Redacción de la salida de remand run (incluido un valor partido entre trozos) y run de punta a punta.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { abrirBoveda, iniciarBoveda, nucleosBase64, Redactor } from '../../packages/boveda/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-boveda-redaccion-'));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));

const S = [
  { nombre: 'STRIPE', valor: 'sk_live_51Habcdef0123456789' },
  { nombre: 'DB', valor: 'postgres://app:p4ss@db/prod' },
];

/** Pasa `texto` por el redactor cortado en los puntos dados (bytes). */
function porTrozos(secretos, texto, cortes) {
  const r = new Redactor(secretos);
  const bytes = Buffer.from(texto, 'utf8');
  const salida = [];
  let desde = 0;
  for (const c of [...cortes, bytes.length]) {
    salida.push(r.filtrar(bytes.subarray(desde, c)));
    desde = c;
  }
  salida.push(r.terminar());
  return Buffer.concat(salida).toString('utf8');
}

test('reemplaza valores enteros y deja el resto igual', () => {
  const r = new Redactor(S);
  assert.equal(r.redactar('key=sk_live_51Habcdef0123456789 db=postgres://app:p4ss@db/prod fin'), 'key=[remand:STRIPE] db=[remand:DB] fin');
  assert.equal(new Redactor(S).redactar('nada que ver aquí: sk_live_ y postgres://'), 'nada que ver aquí: sk_live_ y postgres://');
  assert.equal(new Redactor([]).redactar('igual'), 'igual');
});

test('un valor partido entre trozos se redacta en cualquier punto de corte', () => {
  const texto = 'antes sk_live_51Habcdef0123456789 medio postgres://app:p4ss@db/prod después';
  const largo = Buffer.byteLength(texto);
  for (let c = 1; c < largo; c++) assert.equal(porTrozos(S, texto, [c]), 'antes [remand:STRIPE] medio [remand:DB] después', `corte en ${c}`);
  // byte a byte
  assert.equal(porTrozos(S, texto, Array.from({ length: largo - 1 }, (_, i) => i + 1)), 'antes [remand:STRIPE] medio [remand:DB] después');
  // tres cortes al azar, muchas veces
  for (let k = 0; k < 300; k++) {
    const cortes = [0, 0, 0].map(() => 1 + Math.floor(Math.random() * (largo - 1))).sort((a, b) => a - b);
    assert.equal(porTrozos(S, texto, cortes), 'antes [remand:STRIPE] medio [remand:DB] después');
  }
});

test('valores UTF-8 partidos a la mitad de un carácter', () => {
  const s = [{ nombre: 'FRASE', valor: 'contraseña-ñandú-✓-segura' }];
  const texto = `x contraseña-ñandú-✓-segura y`;
  const largo = Buffer.byteLength(texto);
  for (let c = 1; c < largo; c++) assert.equal(porTrozos(s, texto, [c]), 'x [remand:FRASE] y', `corte en ${c}`);
});

test('el final que parece el comienzo de un valor se retiene y se suelta al terminar', () => {
  const r = new Redactor(S);
  const a = r.filtrar('hola sk_live_51');
  assert.equal(a.toString(), 'hola ');
  assert.equal(r.terminar().toString(), 'sk_live_51');
});

test('gana el valor más largo cuando uno es prefijo de otro', () => {
  const s = [{ nombre: 'CORTO', valor: 'abcd1234' }, { nombre: 'LARGO', valor: 'abcd1234efgh5678' }];
  assert.equal(new Redactor(s).redactar('1 abcd1234efgh5678 2 abcd1234 3'), '1 [remand:LARGO] 2 [remand:CORTO] 3');
  assert.equal(porTrozos(s, '1 abcd1234efgh5678 2', [6]), '1 [remand:LARGO] 2');
});

test('formas codificadas: base64 (3 alineaciones y url), hex, JSON y URL', () => {
  const v = S[0].valor;
  const r = (t) => new Redactor(S).redactar(t);
  for (const pre of ['', 'x', 'xy']) {
    const b64 = Buffer.from(pre + v).toString('base64');
    assert.match(r(b64), /\[remand:STRIPE:b64\]/, `alineación ${pre.length}`);
    assert.doesNotMatch(r(b64), /NmFiY2RlZjAxMjM0/);
  }
  assert.match(r(Buffer.from(v).toString('base64url')), /\[remand:STRIPE:b64\]/);
  assert.equal(r(Buffer.from(v).toString('hex')), '[remand:STRIPE:hex]');
  assert.equal(r(Buffer.from(v).toString('hex').toUpperCase()), '[remand:STRIPE:hex]');
  assert.equal(r(`url=${encodeURIComponent(S[1].valor)}`), 'url=[remand:DB]');
  const multilinea = [{ nombre: 'PEM', valor: '-----BEGIN KEY-----\nabc"def\n-----END KEY-----' }];
  assert.equal(new Redactor(multilinea).redactar(JSON.stringify({ k: multilinea[0].valor })), '{"k":"[remand:PEM]"}');
  assert.equal(nucleosBase64(Buffer.from('ab')).length, 0, 'valores cortos no generan variantes base64');
});

test('valores de menos de 4 caracteres no se redactan (romperían la salida)', () => {
  assert.equal(new Redactor([{ nombre: 'PIN', valor: '12' }]).redactar('12 + 12'), '12 + 12');
});

// ------------------------------------------------------------------ remand run de punta a punta

function bovedaConSecretos() {
  const dir = path.join(raiz, `b${Math.random().toString(36).slice(2)}`);
  iniciarBoveda('archivo', { dir, env: {} });
  const a = abrirBoveda({ dir, env: {} });
  for (const s of S) a.guardar(s.nombre, s.valor);
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, '.env'), 'STRIPE_SECRET_KEY=remand://STRIPE\nDATABASE_URL=remand://DB\nPORT=3000\n');
  const env = { ...process.env, REMAND_BOVEDA_DIR: dir, HOME: dir };
  return { dir, proj, env };
}

test('remand run: inyecta, redacta stdout y stderr (también escrito de a un byte) y devuelve el código', () => {
  const b = bovedaConSecretos();
  const script = path.join(b.proj, 'app.js');
  fs.writeFileSync(
    script,
    `const v = process.env.STRIPE_SECRET_KEY + ' ' + process.env.DATABASE_URL + '\\n';
     let i = 0;
     const paso = () => { if (i < v.length) { process.stdout.write(v[i++]); setTimeout(paso, 1); } else {
       process.stderr.write('err ' + process.env.STRIPE_SECRET_KEY + '\\n');
       process.stdout.write(Buffer.from(process.env.STRIPE_SECRET_KEY).toString('base64') + '\\n');
       process.exitCode = 7; } };
     paso();`
  );
  const r = spawnSync(process.execPath, [HOOK, 'run', '--', process.execPath, script], { cwd: b.proj, env: b.env, encoding: 'utf8' });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout.split('\n')[0], '[remand:STRIPE] [remand:DB]');
  assert.match(r.stdout.split('\n')[1], /\[remand:STRIPE:b64\]/);
  assert.equal(r.stderr, 'err [remand:STRIPE]\n');
  assert.doesNotMatch(r.stdout + r.stderr, /sk_live|p4ss/);
});

test('remand run: referencias faltantes fallan sin ejecutar; --env-file; sin .env no abre la bóveda', () => {
  const b = bovedaConSecretos();
  const falta = spawnSync(process.execPath, [HOOK, 'run', '--', process.execPath, '-e', 'console.log("corrió")'], { cwd: b.proj, env: { ...b.env, X: 'remand://NO_ESTA' }, encoding: 'utf8' });
  assert.equal(falta.status, 2);
  assert.match(falta.stderr, /faltan en la bóveda: X \(remand:\/\/NO_ESTA\)/);
  assert.equal(falta.stdout, '');
  fs.writeFileSync(path.join(b.proj, 'prod.env'), 'K=remand://DB\n');
  const ef = spawnSync(process.execPath, [HOOK, 'run', '--env-file', 'prod.env', '--', process.execPath, '-e', 'process.stdout.write(process.env.K.length + " " + (process.env.STRIPE_SECRET_KEY ?? "no"))'], { cwd: b.proj, env: b.env, encoding: 'utf8' });
  assert.equal(ef.stdout, `${S[1].valor.length} no`);
  // carpeta sin .env y sin referencias: corre aunque la bóveda no exista
  const vacio = fs.mkdtempSync(path.join(raiz, 'vacio-'));
  const sin = spawnSync(process.execPath, [HOOK, 'run', '--', process.execPath, '-e', 'process.stdout.write("ok")'], { cwd: vacio, env: { ...b.env, REMAND_BOVEDA_DIR: path.join(raiz, 'no-existe') }, encoding: 'utf8' });
  assert.equal(sin.status, 0, sin.stderr);
  assert.equal(sin.stdout, 'ok');
  const noExiste = spawnSync(process.execPath, [HOOK, 'run', '--', 'programa-que-no-existe-xyz'], { cwd: vacio, env: b.env, encoding: 'utf8' });
  assert.equal(noExiste.status, 127);
});

test('remand run --sin-redaccion (sólo para la persona): la salida pasa tal cual', () => {
  const b = bovedaConSecretos();
  const r = spawnSync(process.execPath, [HOOK, 'run', '--sin-redaccion', '--', process.execPath, '-e', 'process.stdout.write(process.env.STRIPE_SECRET_KEY)'], { cwd: b.proj, env: b.env, encoding: 'utf8' });
  assert.equal(r.stdout, S[0].valor);
});

test('CLI: agregar no acepta el valor en argv; exportar sin terminal se niega', () => {
  const b = bovedaConSecretos();
  const argv = spawnSync(process.execPath, [HOOK, 'boveda', 'agregar', 'NUEVO', 'valor-en-argv'], { env: b.env, encoding: 'utf8', input: '' });
  assert.equal(argv.status, 1);
  assert.match(argv.stderr, /no se pasa como argumento/);
  const exp = spawnSync(process.execPath, [HOOK, 'boveda', 'exportar'], { env: b.env, encoding: 'utf8', input: 'exportar\n', detached: true });
  assert.notEqual(exp.status, 0);
  assert.doesNotMatch(exp.stdout, /sk_live/);
  const lista = spawnSync(process.execPath, [HOOK, 'boveda', 'lista'], { env: b.env, encoding: 'utf8' });
  assert.equal(lista.stdout, 'DB\nSTRIPE\n');
});
