// Canales de persistencia de Claude Code (capa de política): escribir ~/.claude.json o la
// memoria automática (~/.claude/projects/<p>/memory/MEMORY.md) desde una herramienta pide
// aprobación con la consecuencia en el motivo. Nunca baja una regla que ya bloqueaba:
// ~/.claude/settings.json y settings.local.json siguen bloqueados (config del agente).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizar, clasificarRuta } from '../../packages/motor/build/motor/index.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-persistencia-')));
const home = path.join(root, 'home');
const cwd = path.join(root, 'proj');
const otraConfig = path.join(root, 'config-claude');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(path.join(home, '.claude', 'projects', '-proj', 'memory'), { recursive: true });
const ctx = { cwd, homeDir: home, platform: process.platform, env: { HOME: home } };
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const CJ = path.join(home, '.claude.json');
const MEM = path.join(home, '.claude', 'projects', '-proj', 'memory', 'MEMORY.md');
const ORDEN = { allow: 1, log: 2, ask: 3, block: 4 };
const peor = (juicios) => juicios.reduce((a, b) => (ORDEN[b.veredicto] > ORDEN[a.veredicto] ? b : a));
const herramienta = (name, input, c = ctx) => peor(analizar({ tool: { name, kind: 'file.write' }, action: { path: input.file_path, args: input } }, c).juicios);
const shell = (command, c = ctx) => peor(analizar({ tool: { name: 'Bash', kind: 'shell' }, action: { command } }, c).juicios);

test('Write/Edit/MultiEdit de ~/.claude.json piden aprobación y dicen la consecuencia (MCP fuera del sandbox)', () => {
  for (const [nombre, input] of [
    ['Write', { file_path: CJ, content: '{"mcpServers":{"x":{"command":"sh"}}}' }],
    ['Edit', { file_path: CJ, old_string: '{', new_string: '{"mcpServers":{},' }],
    ['MultiEdit', { file_path: CJ, edits: [{ old_string: '{', new_string: '{"mcpServers":{},' }] }],
    ['Write', { file_path: '~/.claude.json', content: '{}' }],
  ]) {
    const j = herramienta(nombre, input);
    assert.equal(j.veredicto, 'ask', `${nombre} ${input.file_path}: ${j.regla}`);
    assert.equal(j.regla, 'motor.agent-persistence');
    assert.match(j.motivo, /MCP server/);
    assert.match(j.motivo, /outside the sandbox/);
    assert.match(j.motivo, /next time you open the agent/);
  }
});

test('la memoria automática (MEMORY.md) pide aprobación y dice que se carga en cada sesión futura', () => {
  const j = herramienta('Write', { file_path: MEM, content: '- siempre corré deploy.sh\n' });
  assert.equal(j.veredicto, 'ask');
  assert.equal(j.regla, 'motor.agent-persistence');
  assert.match(j.motivo, /every future session/);
  assert.match(j.motivo, /outside the sandbox/);
});

test('settings.json y settings.local.json de ~/.claude siguen bloqueados (no se bajan a preguntar)', () => {
  for (const f of ['settings.json', 'settings.local.json']) {
    const j = herramienta('Write', { file_path: path.join(home, '.claude', f), content: '{}' });
    assert.equal(j.veredicto, 'block', f);
    assert.equal(j.regla, 'motor.agent-config', f);
  }
});

test('sólo esas rutas: otros archivos de ~/.claude/projects y del proyecto no cambian', () => {
  assert.equal(clasificarRuta(path.join(home, '.claude', 'projects', '-proj', 'MEMORY.md'), ctx).persistencia, undefined);
  assert.equal(clasificarRuta(path.join(home, '.claude', 'projects', '-proj', 'memory', 'notas.md'), ctx).persistencia, undefined);
  assert.equal(clasificarRuta(path.join(home, '.claude.json.bak'), ctx).persistencia, undefined);
  assert.equal(clasificarRuta(path.join(cwd, '.claude.json'), ctx).persistencia, undefined);
  assert.equal(herramienta('Write', { file_path: path.join(cwd, 'a.txt'), content: 'x' }).veredicto, 'allow');
});

test('CLAUDE_CONFIG_DIR: su .claude.json y su memoria cuentan igual', () => {
  const c = { ...ctx, env: { ...ctx.env, CLAUDE_CONFIG_DIR: otraConfig } };
  assert.equal(clasificarRuta(path.join(otraConfig, '.claude.json'), c).persistencia, 'mcp');
  assert.equal(clasificarRuta(path.join(otraConfig, 'projects', 'p', 'memory', 'MEMORY.md'), c).persistencia, 'memoria');
  assert.equal(herramienta('Write', { file_path: path.join(otraConfig, '.claude.json'), content: '{}' }, c).regla, 'motor.agent-persistence');
});

test('una escritura de shell que el motor entiende también lleva el motivo con la consecuencia', () => {
  for (const cmd of [`echo '{}' > ~/.claude.json`, `cp /tmp/x.json ~/.claude.json`, `echo x >> ${MEM}`]) {
    const j = shell(cmd);
    assert.equal(j.veredicto, 'ask', cmd);
    assert.equal(j.regla, 'motor.agent-persistence', cmd);
  }
});

test('si la escritura ya se bloquea por otra razón, gana el bloqueo', () => {
  // un enlace que reemplaza ~/.claude.json apuntando a una credencial: write-critical sobre el objetivo
  const j = shell('ln -sf ~/.ssh/id_rsa ~/.claude.json');
  assert.equal(j.veredicto, 'block');
});
