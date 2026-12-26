// Detección de secretos en escrituras y en argumentos de comandos (función 4).
// Reglas: copia textual de gitleaks v8.30.1 en third_party/gitleaks/gitleaks.toml (MIT).
//
// Los secretos de prueba se arman en tiempo de ejecución (prefijo + caracteres
// aleatorios): ningún valor con forma de credencial queda escrito en este archivo,
// así ni el propio detector ni el escaneo de secretos de GitHub lo marcan.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analizarAccion } from '../../packages/motor/build/motor/index.js';
import {
  cargarReglas,
  detectarSecretos,
  hallazgosDeSecretos,
  taparSecretosEnTexto,
  traducirRe2,
} from '../../packages/motor/build/motor/secretos/index.js';
import { GITLEAKS_TOML } from '../../packages/motor/build/motor/secretos/gitleaks.toml.js';
import { redactPreview } from '../../packages/hook-claude/build/redact.js';
import { payloadsDeParche } from '../../packages/hook-claude/build/puente.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(repo, 'packages/cli/build/bin/remand-hook.js');
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-secretos-'));
const proyecto = path.join(raiz, 'proj');
const home = path.join(raiz, 'home');
fs.mkdirSync(path.join(proyecto, 'src'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const aleatorio = (n) => Array.from(crypto.randomBytes(n), (b) => ALNUM[b % ALNUM.length]).join('');
/** Token con el formato de un PAT clásico de GitHub (`ghp_` + 36), armado al vuelo. */
const tokenGithub = () => ['gh', 'p_', aleatorio(36)].join('');

const ctx = (env = {}) => ({ cwd: proyecto, homeDir: home, platform: process.platform, env: { ...env }, protectedStatePaths: [path.join(home, '.remand')] });
const escritura = (tool, args) => ({ tool: { name: tool, kind: 'file.write' }, action: { path: args.file_path, cwd: proyecto, args } });
const comando = (c) => ({ tool: { name: 'Bash', kind: 'shell' }, action: { command: c, cwd: proyecto, args: { command: c } } });
const reglasDe = (hallazgos) => hallazgos.map((h) => h.ruleId);

/** Corre el hook compilado como lo haría Claude Code. */
function hook(tool, input, env = {}) {
  const h = fs.mkdtempSync(path.join(raiz, 'h-'));
  const payload = JSON.stringify({ session_id: 's', tool_use_id: 'u', hook_event_name: 'PreToolUse', cwd: proyecto, tool_name: tool, tool_input: input });
  const entorno = { ...process.env, HOME: h, USERPROFILE: h, REMAND_HOME: path.join(h, '.remand'), ...env };
  delete entorno.REMAND_POLICY_PATH;
  delete entorno.REMAND_AUDIT_PATH;
  delete entorno.REMAND_ENV;
  if (!('REMAND_SECRETOS' in env)) delete entorno.REMAND_SECRETOS;
  const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], { input: payload, env: entorno, encoding: 'utf8' });
  const salida = r.stdout.trim() ? JSON.parse(r.stdout) : {};
  const wal = path.join(h, '.remand', 'audit', 'wal.jsonl');
  return { status: r.status, stderr: r.stderr, salida, decision: salida.hookSpecificOutput?.permissionDecision ?? (r.status === 0 ? 'allow' : 'deny'), motivo: salida.hookSpecificOutput?.permissionDecisionReason ?? r.stderr, wal: fs.existsSync(wal) ? fs.readFileSync(wal, 'utf8') : '' };
}

// ------------------------------------------------------------ reglas vendorizadas

test('reglas: el módulo embebido es copia byte a byte de third_party/gitleaks/gitleaks.toml (sha256 de SOURCE.json)', () => {
  const fuente = JSON.parse(fs.readFileSync(path.join(repo, 'third_party/gitleaks/SOURCE.json'), 'utf8'));
  const archivo = fs.readFileSync(path.join(repo, 'third_party/gitleaks/gitleaks.toml'), 'utf8');
  const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
  assert.equal(sha(archivo), fuente.sha256);
  assert.equal(GITLEAKS_TOML, archivo);
  assert.equal(fuente.licencia, 'MIT');
  assert.match(fs.readFileSync(path.join(repo, 'third_party/gitleaks/LICENSE'), 'utf8'), /MIT License[\s\S]*Zachary Rice/);
  assert.match(fs.readFileSync(path.join(repo, 'NOTICE'), 'utf8'), /gitleaks\/gitleaks — MIT License/);
  const v = spawnSync(process.execPath, [path.join(repo, 'scripts/vendorizar-gitleaks.mjs'), '--verificar'], { encoding: 'utf8' });
  assert.equal(v.status, 0, v.stderr);
});

test('reglas: las 222 reglas de gitleaks v8.30.1 se traducen a JS; ninguna se omite', () => {
  const r = cargarReglas({ validar: true });
  assert.equal(r.total, 222);
  assert.deepEqual(r.omitidas, [], JSON.stringify(r.omitidas));
  assert.deepEqual(r.globalesOmitidas, []);
  assert.equal(r.reglas.length, 222);
  assert.equal(r.globales.length, 1);
});

test('re2 -> js: (?i) a mitad de patrón, (?-i:...), (?s:...), [[:alnum:]] y \\z', () => {
  const re = (p, f = '') => new RegExp(traducirRe2(p).fuente, f);
  assert.ok(re('\\b(p8e-(?i)[a-z0-9]{4})').test('p8e-AbC1'));
  assert.ok(!re('\\b(p8e-(?i)[a-z0-9]{4})').test('P8E-abc1'), 'lo anterior al (?i) sigue distinguiendo mayúsculas');
  assert.ok(re('(?i)(?:key|(?-i:[Aa]pi|API))=x').test('KEY=x'));
  assert.ok(!re('(?i)(?:key|(?-i:[Aa]pi|API))=x').test('aPI=x'), '(?-i:...) vuelve a distinguir mayúsculas');
  assert.ok(re('a(?s:.)b').test('a\nb'));
  assert.ok(!re('a.b').test('a\nb'));
  assert.ok(re('^pat[[:alnum:]]{3}$').test('patA1z'));
  assert.ok(re('x(?:\\n|\\z)').test('x'));
  assert.ok(re('(?P<n>ab)').exec('ab').groups.n === 'ab');
});

// ------------------------------------------------------------ los cuatro casos pedidos

test('caso 1: un secreto real en un Write se detecta y pide aprobación sin mostrar el secreto', () => {
  const token = tokenGithub();
  const contenido = `export const config = {\n  githubToken: "${token}",\n};\n`;
  const hallazgos = hallazgosDeSecretos(escritura('Write', { file_path: path.join(proyecto, 'src/config.ts'), content: contenido }), ctx());
  assert.deepEqual(reglasDe(hallazgos), ['motor.secret-in-write']);
  assert.equal(hallazgos[0].effect, 'ask');
  assert.match(hallazgos[0].reason, /github-pat at line 2/);
  assert.ok(!hallazgos[0].reason.includes(token), 'el motivo no lleva el secreto');

  const r = hook('Write', { file_path: path.join(proyecto, 'src/config.ts'), content: contenido });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.decision, 'ask');
  assert.match(r.motivo, /motor\.secret-in-write/);
  assert.ok(!JSON.stringify(r.salida).includes(token));
  assert.ok(r.wal && !r.wal.includes(token), 'la auditoría no guarda el secreto');

  // Edit y MultiEdit: se mira el texto nuevo.
  assert.deepEqual(reglasDe(hallazgosDeSecretos(escritura('Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: `t = "${token}"` }), ctx())), ['motor.secret-in-write']);
  assert.deepEqual(reglasDe(hallazgosDeSecretos(escritura('MultiEdit', { file_path: 'src/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: `k: ${token}` }] }), ctx())), ['motor.secret-in-write']);
  // Lo que se quita (old_string) no cuenta.
  assert.deepEqual(hallazgosDeSecretos(escritura('Edit', { file_path: 'src/a.ts', old_string: `t = "${token}"`, new_string: 't = process.env.GITHUB_TOKEN' }), ctx()), []);
});

test('caso 2: un archivo normal no dispara', () => {
  const contenido = [
    "import { readFileSync } from 'node:fs';",
    'export function leer(ruta: string): string {',
    "  const apiKey = process.env.API_KEY ?? '';",
    "  const password = readFileSync('/run/secrets/db', 'utf8');",
    '  return `${apiKey.length}:${password.length}`;',
    '}',
  ].join('\n');
  assert.deepEqual(hallazgosDeSecretos(escritura('Write', { file_path: path.join(proyecto, 'src/leer.ts'), content: contenido }), ctx()), []);
  const r = hook('Write', { file_path: path.join(proyecto, 'src/leer.ts'), content: contenido });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.decision, 'ask', r.motivo);
  assert.notEqual(r.decision, 'deny', r.motivo);
});

test('caso 3: un secreto pasado como argumento de un comando se detecta', () => {
  const token = tokenGithub();
  const linea = `curl -sS -H "Authorization: token ${token}" https://api.github.com/user`;
  const hallazgos = hallazgosDeSecretos(comando(linea), ctx());
  assert.deepEqual(reglasDe(hallazgos), ['motor.secret-in-command']);
  assert.match(hallazgos[0].reason, /github-pat/);
  const r = hook('Bash', { command: linea });
  assert.equal(r.decision, 'ask');
  assert.match(r.motivo, /motor\.secret-in-command/);
  assert.ok(!r.wal.includes(token), 'la vista previa de la auditoría lo tapa');
  // También dentro de un `git clone` con credencial en la URL.
  assert.deepEqual(reglasDe(hallazgosDeSecretos(comando(`git clone https://x:${token}@github.com/o/r.git`), ctx())), ['motor.secret-in-command']);
});

test('caso 4: el mismo texto sin ser un secreto no dispara', () => {
  const token = tokenGithub();
  // Misma línea, pero el valor es una referencia y no la credencial.
  const conSecreto = `export GITHUB_TOKEN=${token}`;
  assert.equal(hallazgosDeSecretos(comando(conSecreto), ctx()).length, 1);
  for (const sinSecreto of [
    'export GITHUB_TOKEN=${GITHUB_TOKEN}',
    'export GITHUB_TOKEN=$GITHUB_TOKEN',
    // Buscar el prefijo no es pasar un token.
    'grep -rn "ghp_" src',
    // Mismo formato y prefijo, pero de entropía baja (relleno): gitleaks lo descarta.
    `echo ${['gh', 'p_', 'x'.repeat(36)].join('')}`,
    // La llave de ejemplo de la documentación de AWS: allowlist de gitleaks (termina en EXAMPLE).
    `aws configure set aws_access_key_id ${['AK', 'IA', 'IOSFODNN7', 'EXAMPLE'].join('')}`,
  ]) {
    assert.deepEqual(hallazgosDeSecretos(comando(sinSecreto), ctx()), [], sinSecreto);
  }
  // `gitleaks:allow` en la línea marca un falso positivo a propósito.
  assert.deepEqual(hallazgosDeSecretos(escritura('Write', { file_path: 'src/fixture.ts', content: `const t = "${token}"; // gitleaks:allow` }), ctx()), []);
  // Rutas de la allowlist global de gitleaks (lockfiles, node_modules): no se revisan.
  assert.deepEqual(hallazgosDeSecretos(escritura('Write', { file_path: 'package-lock.json', content: `"x": "${token}"` }), ctx()), []);
});

// ------------------------------------------------------------ política

test('acción por defecto ask; REMAND_SECRETOS=block o modo estricto la vuelven deny; no hay forma de apagarla', () => {
  const env = escritura('Write', { file_path: 'src/c.ts', content: `k = "${tokenGithub()}"` });
  assert.equal(hallazgosDeSecretos(env, ctx())[0].effect, 'ask');
  assert.equal(hallazgosDeSecretos(env, ctx({ REMAND_SECRETOS: 'block' }))[0].effect, 'deny');
  assert.equal(hallazgosDeSecretos(env, { ...ctx(), strictPolicy: true })[0].effect, 'deny');
  for (const valor of ['off', '0', 'false', 'allow']) assert.equal(hallazgosDeSecretos(env, ctx({ REMAND_SECRETOS: valor }))[0].effect, 'ask', valor);
  const r = hook('Write', { file_path: path.join(proyecto, 'src/c.ts'), content: env.action.args.content }, { REMAND_SECRETOS: 'block' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /motor\.secret-in-write/);
});

test('el motor suma el hallazgo de secretos al resto (analizarAccion)', () => {
  const hallazgos = analizarAccion(comando(`echo ${tokenGithub()} > notas.txt`), null, ctx());
  assert.ok(hallazgos.some((h) => h.ruleId === 'motor.secret-in-command'));
});

test('parches (Codex/Cursor apply_patch, OpenCode): el texto agregado viaja como content y se revisa', async () => {
  const token = tokenGithub();
  const parche = `*** Begin Patch\n*** Add File: src/nuevo.ts\n+export const t = "${token}";\n*** Update File: src/viejo.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch`;
  const payloads = payloadsDeParche(parche, { cwd: proyecto });
  const nuevo = payloads.find((p) => p.tool_input.file_path === 'src/nuevo.ts');
  assert.equal(nuevo.tool_input.content, `export const t = "${token}";`);
  assert.equal(payloads.find((p) => p.tool_input.file_path === 'src/viejo.ts').tool_input.content, 'const a = 2;');
  assert.deepEqual(reglasDe(hallazgosDeSecretos(escritura('Write', nuevo.tool_input), ctx())), ['motor.secret-in-write']);

  const plugin = await import('../../packages/opencode/remand-opencode.js');
  const [w] = plugin.payloadsDe('write', { filePath: 'src/a.ts', content: `x = "${token}"` }, proyecto);
  assert.equal(w.tool_input.content, `x = "${token}"`);
  const [e] = plugin.payloadsDe('edit', { filePath: 'src/a.ts', oldString: 'a', newString: 'b' }, proyecto);
  assert.deepEqual(e.tool_input, { file_path: 'src/a.ts', new_string: 'b' });
  const [m] = plugin.payloadsDe('multiedit', { filePath: 'src/a.ts', edits: [{ oldString: 'a', newString: token }] }, proyecto);
  assert.deepEqual(m.tool_input.edits, [{ new_string: token }]);
  const p = plugin.payloadsDe('apply_patch', { patchText: parche }, proyecto);
  assert.equal(p.find((x) => x.tool_input.file_path === 'src/nuevo.ts').tool_input.content, `export const t = "${token}";`);
});

test('vistas previas de auditoría: los secretos detectados se tapan', () => {
  const token = tokenGithub();
  const vista = redactPreview(`git clone https://${token}@github.com/o/r.git`);
  assert.ok(!vista.includes(token), vista);
  assert.match(vista, /\[REDACTED\]/);
  assert.equal(taparSecretosEnTexto('ls -la src'), 'ls -la src');
});

// ------------------------------------------------------------ rendimiento

test('rendimiento: un texto armado contra el backtracking de JS se corta a tiempo y queda incompleto (ask)', () => {
  const texto = 'key'.repeat(350_000); // ~1 MiB sin separadores: la regla genérica es la más lenta
  const inicio = performance.now();
  const r = detectarSecretos(texto, { presupuestoMs: 400, maxHallazgos: 20 });
  const ms = performance.now() - inicio;
  assert.ok(ms < 1500, `${Math.round(ms)} ms (el hook tiene 1500 ms en total)`);
  assert.equal(r.incompleto, true);
  const f = hallazgosDeSecretos({ tool: { name: 'Write', kind: 'file.write' }, action: { path: 'src/x.txt', args: { file_path: 'src/x.txt', content: texto } } }, ctx());
  assert.ok(f.some((h) => h.ruleId === 'motor.secret-scan-incomplete' && h.effect === 'ask'));
});

test('rendimiento: un archivo de código típico de 1 MiB se revisa entero bajo el presupuesto', () => {
  const fuente = fs.readFileSync(path.join(repo, 'packages/motor/src/motor/shell.ts'), 'utf8');
  const texto = fuente.repeat(Math.ceil((1024 * 1024) / fuente.length)).slice(0, 1024 * 1024);
  const r = detectarSecretos(texto, { presupuestoMs: 400, maxHallazgos: 20 });
  assert.equal(r.incompleto, false, r.motivoIncompleto);
  assert.deepEqual(r.hallazgos, []);
});
