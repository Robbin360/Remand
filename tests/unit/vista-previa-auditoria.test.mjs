// Vista previa de la auditoría (redactPreview): se corta y después se tapa, sin
// medio secreto en el borde, y si la revisión de secretos se corta no se guarda
// nada del texto.
//
// Los secretos de prueba se arman en tiempo de ejecución (prefijo + caracteres
// aleatorios): ningún valor con forma de credencial queda escrito en este archivo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MARGEN_PREVIEW, MAX_PREVIEW, PREVIEW_RETENIDA, redactPreview } from '../../packages/hook-claude/build/redact.js';
import { taparSecretosConEstado, taparSecretosEnTexto } from '../../packages/motor/build/motor/secretos/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(repo, 'packages/cli/build/bin/remand-hook.js');

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const aleatorio = (n) => Array.from(crypto.randomBytes(n), (b) => ALNUM[b % ALNUM.length]).join('');
/** Token con el formato de un PAT clásico de GitHub (`ghp_` + 36), armado al vuelo. */
const tokenGithub = () => ['gh', 'p_', aleatorio(36)].join('');
/** Relleno de comando sin nada que tapar. */
const relleno = (n) => 'echo listo && '.repeat(Math.ceil(n / 14)).slice(0, n);
/** Llave PEM falsa de `lineas` líneas de 64 caracteres base64. */
function llavePem(lineas) {
  const cuerpo = Array.from({ length: lineas }, () => crypto.randomBytes(48).toString('base64')).join('\n');
  const tipo = ['RSA', 'PRIVATE', 'KEY'].join(' ');
  return `-----BEGIN ${tipo}-----\n${cuerpo}\n-----END ${tipo}-----`;
}

test('vista previa: el tope de 240 caracteres sigue igual', () => {
  assert.equal(MAX_PREVIEW, 240);
  assert.equal(redactPreview('x '.repeat(1000)).length, 240);
  assert.equal(redactPreview(''), '');
  assert.equal(redactPreview(undefined), '');
  assert.equal(redactPreview('ls -la src'), 'ls -la src');
});

test('vista previa: un secreto dentro de los 240 caracteres se tapa', () => {
  const token = tokenGithub();
  const vista = redactPreview(`git clone https://${token}@github.com/o/r.git && ${relleno(5000)}`);
  assert.ok(!vista.includes(token), vista);
  assert.ok(!vista.includes('ghp_'), vista);
  assert.ok(vista.startsWith('git clone https://[REDACTED]@github.com/o/r.git && echo listo'), vista);
  assert.equal(vista.length, MAX_PREVIEW);
});

test('vista previa: un secreto que cruza el corte de 240 se tapa entero (ni el prefijo ghp_ queda)', () => {
  for (let inicio = MAX_PREVIEW - 40; inicio < MAX_PREVIEW; inicio += 1) {
    const token = tokenGithub();
    const texto = `${relleno(inicio - 1)} ${token} ${relleno(2000)}`;
    assert.equal(texto.indexOf(token), inicio);
    const vista = redactPreview(texto);
    assert.ok(vista.length <= MAX_PREVIEW, `${vista.length}`);
    assert.ok(!vista.includes('ghp_') && !vista.includes(token.slice(4, 10)), `inicio ${inicio}: ${vista.slice(-60)}`);
    assert.ok(vista.startsWith(relleno(inicio - 1)), `inicio ${inicio}`);
  }
});

test('vista previa: un secreto en el borde de la ventana revisada no se cuela (la vista termina antes)', () => {
  const token = tokenGithub();
  const inicio = MAX_PREVIEW + MARGEN_PREVIEW - 10; // la ventana corta el token
  const vista = redactPreview(`${relleno(inicio - 1)} ${token} fin`);
  assert.equal(vista, relleno(MAX_PREVIEW));
});

test('vista previa: si lo tapado encoge el texto, lo que entra a la vista desde atrás también se revisa', () => {
  const token = tokenGithub();
  const llave = llavePem(100); // ~6,5 KB: más largo que el margen
  assert.ok(llave.length > MARGEN_PREVIEW + MAX_PREVIEW);
  const texto = `printf '${llave}' > k.pem; curl https://${token}@example.com/x ${relleno(3000)}`;
  const vista = redactPreview(texto);
  assert.ok(!vista.includes('ghp_') && !vista.includes(token.slice(4, 10)), vista);
  assert.ok(!/[A-Za-z0-9+/]{20,}/.test(vista.replace(/\[REDACTED\]/g, '')), `sin cuerpo de la llave: ${vista}`);
  assert.ok(vista.includes('curl https://[REDACTED]@example.com/x'), vista);
});

test('vista previa: 1 MiB con el secreto al principio se procesa rápido y se tapa', () => {
  const token = tokenGithub();
  // Relleno armado contra el backtracking de JS: revisado entero, la revisión se corta por tiempo.
  const texto = `git clone https://${token}@github.com/o/r.git ${'key '.repeat(262_144)}`;
  assert.ok(texto.length > 1024 * 1024);
  redactPreview('calentar'); // carga las reglas fuera de la medición
  const inicio = performance.now();
  const vista = redactPreview(texto);
  const ms = performance.now() - inicio;
  assert.ok(ms < 100, `${Math.round(ms)} ms`);
  assert.notEqual(vista, PREVIEW_RETENIDA);
  assert.ok(!vista.includes('ghp_'), vista);
  assert.ok(vista.startsWith('git clone https://[REDACTED]@github.com/o/r.git key key'), vista);
  assert.equal(vista.length, MAX_PREVIEW);
});

test('vista previa: si la revisión de secretos se corta, se guarda el marcador y nada del texto', () => {
  const token = tokenGithub();
  const texto = `git clone https://${token}@github.com/o/r.git && ls`;
  // presupuestoMs < 0: el reloj se agota antes de la primera regla (corte simulado).
  const vista = redactPreview(texto, { presupuestoMs: -1 });
  assert.equal(vista, PREVIEW_RETENIDA);
  assert.ok(!vista.includes('ghp_') && !vista.includes('git clone') && !vista.includes('github.com'), vista);
  assert.equal(redactPreview('ls -la src', { presupuestoMs: -1 }), PREVIEW_RETENIDA);

  const r = taparSecretosConEstado(texto, { presupuestoMs: -1 });
  assert.equal(r.incompleto, true);
  assert.match(r.motivoIncompleto, /stopped after -1 ms/);
  const ok = taparSecretosConEstado(texto);
  assert.equal(ok.incompleto, false);
  assert.ok(!ok.texto.includes(token));
  assert.equal(taparSecretosEnTexto(texto), ok.texto, 'taparSecretosEnTexto sigue devolviendo el texto tapado');
});

test('hook: en wal.jsonl la vista previa de un comando con un token cruzando el corte no deja el prefijo', () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-vista-'));
  try {
    const proyecto = path.join(raiz, 'proj');
    fs.mkdirSync(proyecto, { recursive: true });
    const token = tokenGithub();
    const comando = `${relleno(MAX_PREVIEW - 8)} ${token} ${relleno(500)}`;
    const payload = JSON.stringify({ session_id: 's', tool_use_id: 'u', hook_event_name: 'PreToolUse', cwd: proyecto, tool_name: 'Bash', tool_input: { command: comando } });
    const entorno = { ...process.env, HOME: raiz, USERPROFILE: raiz, REMAND_HOME: path.join(raiz, '.remand') };
    for (const k of ['REMAND_POLICY_PATH', 'REMAND_AUDIT_PATH', 'REMAND_ENV', 'REMAND_SECRETOS']) delete entorno[k];
    const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], { input: payload, env: entorno, encoding: 'utf8' });
    const wal = fs.readFileSync(path.join(raiz, '.remand', 'audit', 'wal.jsonl'), 'utf8');
    const vistas = wal.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => typeof e.actionPreview === 'string' && e.actionPreview);
    assert.ok(vistas.length > 0, r.stderr);
    for (const e of vistas) {
      assert.ok(!e.actionPreview.includes('ghp_') && !e.actionPreview.includes(token.slice(4, 10)), e.actionPreview);
      assert.ok(e.actionPreview.startsWith(relleno(MAX_PREVIEW - 8)), e.actionPreview);
    }
    // El token entero no aparece en ningún campo del WAL.
    assert.ok(!wal.includes(token.slice(4)), 'token en el WAL');
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});
