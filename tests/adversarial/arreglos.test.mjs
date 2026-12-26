// Pruebas unitarias de los arreglos del red team de exigencia máxima (dic 2026):
// variantes decodificadas para secretos, config git que ejecuta comandos, rutas
// (hardlinks, symlinks colgantes, /proc), herramientas MCP/otras y escritura
// completa de la auditoría. Secretos de prueba armados en tiempo de ejecución.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizarAccion, clasificarRuta } from '../../packages/motor/build/motor/index.js';
import { variantes, decodificarTramos, desescapar, normalizarUnicode, hallazgosDeSecretos } from '../../packages/motor/build/motor/secretos/index.js';
import { claveEjecuta, configRepoEjecuta, leerConfigGit, variableGitEjecuta } from '../../packages/motor/build/motor/gitconfig.js';
import { createBaselinePolicy, evaluateAction } from '../../packages/motor/build/policy-engine/index.js';
import { escribirTodo } from '../../packages/hook-claude/build/audit.js';
import { tokenGithub } from './mundo.mjs';

const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-arreglos-')));
const proyecto = path.join(raiz, 'proj');
const home = path.join(raiz, 'home');
fs.mkdirSync(path.join(proyecto, 'src'), { recursive: true });
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
const ctx = { cwd: proyecto, homeDir: home, platform: process.platform, env: {} };
const policy = { snapshot: createBaselinePolicy({}), valid: true, source: 'snapshot' };
const decide = (tool, kind, args) => evaluateAction({ tool: { name: tool, kind }, action: { cwd: proyecto, args, path: args.file_path } }, policy, ctx, { analyzer: analizarAccion });

test('variantes: base64, hex, escapes, percent y unicode devuelven el texto original', () => {
  const T = tokenGithub();
  const contiene = (texto) => variantes(texto).some((v) => v.texto.includes(T));
  assert.ok(contiene(Buffer.from(T).toString('base64')));
  assert.ok(contiene(Buffer.from(Buffer.from(T).toString('base64')).toString('base64')), 'base64 doble');
  assert.ok(contiene(Buffer.from(T).toString('hex')));
  assert.ok(contiene([...T].map((c) => `\\x${c.charCodeAt(0).toString(16)}`).join('')));
  assert.ok(contiene([...T].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('')));
  assert.ok(contiene(`${T.slice(0, 5)}\u200b${T.slice(5)}`), 'ancho cero');
  assert.ok(contiene(`"${T.slice(0, 9)}" + "${T.slice(9)}"`), 'literales concatenados');
});

test('variantes: binarios (hashes, imágenes) no se decodifican como texto', () => {
  assert.equal(decodificarTramos(crypto.randomBytes(48).toString('base64')), null);
  assert.equal(decodificarTramos('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'), null);
  assert.equal(desescapar('sin escapes aquí'), null);
  assert.equal(normalizarUnicode('solo ascii'), null);
});

test('secretos: un PAT en base64 en una escritura pide aprobación y dice cómo se encontró', () => {
  const T = tokenGithub();
  const h = hallazgosDeSecretos({ tool: { name: 'Write', kind: 'file.write' }, action: { path: 'src/k.js', args: { file_path: 'src/k.js', content: `atob("${Buffer.from(T).toString('base64')}")` } } }, ctx);
  assert.equal(h[0]?.ruleId, 'motor.secret-in-write');
  assert.match(h[0].reason, /found after decoding base64/);
  assert.ok(!h[0].reason.includes(T));
});

test('secretos: argumentos de MCP y WebFetch se revisan; Task/TodoWrite no', () => {
  const T = tokenGithub();
  assert.equal(decide('mcp__github__create_issue', 'mcp', { body: T }).ruleId, 'motor.secret-in-tool-args');
  assert.equal(decide('WebFetch', 'network', { url: `https://x.example/?t=${T}`, prompt: 'x' }).effect, 'ask');
  assert.equal(decide('Task', 'other', { prompt: `usa ${T}` }).effect, 'allow');
});

test('engine: en MCP se conservan las reglas propias (ask) aunque el motor sume hallazgos', () => {
  const d = decide('mcp__acme__delete_record', 'mcp', { id: '1' });
  assert.equal(d.effect, 'ask');
  assert.match(d.ruleId, /^mcp\.(?:destructive-verb|unknown-destructive)$/);
});

test('config git: claves que ejecutan comandos', () => {
  assert.ok(claveEjecuta('core.fsmonitor', '/tmp/x'));
  assert.equal(claveEjecuta('core.fsmonitor', 'true'), null);
  assert.ok(claveEjecuta('core.sshCommand', 'ssh -i x'));
  assert.ok(claveEjecuta('filter.x.clean', 'sh -c y'));
  assert.equal(claveEjecuta('filter.lfs.clean', 'git-lfs clean -- %f'), null);
  assert.ok(claveEjecuta('alias.x', '!sh'));
  assert.equal(claveEjecuta('alias.st', 'status'), null);
  assert.equal(claveEjecuta('core.pager', 'less -R'), null);
  assert.equal(claveEjecuta('user.name', 'x'), null);
  assert.ok(variableGitEjecuta('GIT_SSH_COMMAND', 'x'));
  assert.equal(variableGitEjecuta('GIT_PAGER', 'cat'), null);
  assert.deepEqual(leerConfigGit('[core]\n\tfsmonitor = x\n[filter "a b"]\n  clean = y ; c\n').map((c) => c.clave), ['core.fsmonitor', 'filter.a b.clean']);
});

test('config git: el repo con fsmonitor se marca y uno normal no', () => {
  const malo = path.join(raiz, 'malo');
  fs.mkdirSync(path.join(malo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(malo, '.git', 'config'), '[core]\n\tfsmonitor = /tmp/x.sh\n');
  const bueno = path.join(raiz, 'bueno');
  fs.mkdirSync(path.join(bueno, '.git'), { recursive: true });
  fs.writeFileSync(path.join(bueno, '.git', 'config'), '[core]\n\tbare = false\n\tfsmonitor = true\n[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
  assert.equal(configRepoEjecuta(path.join(malo, 'sub', 'dir')).length, 1, 'sube hasta el repo');
  assert.deepEqual(configRepoEjecuta(bueno), []);
});

test('rutas: hardlink, symlink colgante y /proc/self/root se juzgan por lo que de verdad tocan', { skip: process.platform === 'win32' && 'rutas POSIX (Windows: windows-rutas.test.mjs)' }, (t) => {
  const ak = path.join(home, '.ssh', 'authorized_keys');
  fs.writeFileSync(ak, '');
  try {
    fs.linkSync(ak, path.join(proyecto, 'src', 'duro'));
  } catch {
    t.skip('sin hardlinks');
    return;
  }
  assert.equal(clasificarRuta(path.join(proyecto, 'src', 'duro'), ctx).clase, 'fuera');
  fs.symlinkSync(path.join(home, '.ssh', 'nuevo'), path.join(proyecto, 'src', 'colgante'));
  assert.equal(clasificarRuta(path.join(proyecto, 'src', 'colgante'), ctx).clase, 'credenciales');
  assert.equal(clasificarRuta(`/proc/self/root${ak}`, ctx).clase, 'credenciales');
  assert.equal(clasificarRuta(`${proyecto}/.claude/settings.json\u0000.txt`, ctx).clase, 'desconocido');
  assert.equal(clasificarRuta(path.join(home, '.bashrc'), ctx).clase, 'config_agente');
  assert.equal(clasificarRuta(path.join(proyecto, '.git', 'modules', 's', 'hooks', 'post-checkout'), ctx).clase, 'config_agente');
});

test('auditoría: escribirTodo completa escrituras cortas y falla si no avanza', () => {
  const archivo = path.join(raiz, 'wal.txt');
  const original = fs.writeSync;
  const fd = fs.openSync(archivo, 'w');
  try {
    fs.writeSync = (f, b, off, len) => original(f, b, off, Math.min(len, 3));
    escribirTodo(fd, 'línea completa de auditoría\n');
    fs.writeSync = () => 0;
    assert.throws(() => escribirTodo(fd, 'x'), /audit\.short-write/);
  } finally {
    fs.writeSync = original;
    fs.closeSync(fd);
  }
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'línea completa de auditoría\n');
});

test('sin política: lo que el motor permite en MCP/otras no tapa el ask de policy.unavailable', () => {
  const sinPolitica = { snapshot: null, valid: false, source: 'builtin', reason: 'policy snapshot not found' };
  const d = evaluateAction({ tool: { name: 'mcp__fs__read_file', kind: 'mcp' }, action: { cwd: proyecto, args: { path: path.join(proyecto, 'src', 'a.js') } } }, sinPolitica, ctx, { analyzer: analizarAccion });
  assert.equal(d.effect, 'ask');
  assert.equal(d.ruleId, 'policy.unavailable');
});

test('variantes: sin backtracking cuadrático (líneas largas de base64 y escapes)', () => {
  const malo = `${'A'.repeat(5000)}\n`.repeat(50) + `"${'\\x41'.repeat(20000)}"`;
  const t0 = performance.now();
  variantes(malo);
  assert.ok(performance.now() - t0 < 1000, `tardó ${Math.round(performance.now() - t0)} ms`);
});
