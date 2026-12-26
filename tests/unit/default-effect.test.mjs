// Decisión de producto 5: REMAND_DEFAULT_EFFECT endurece el efecto por defecto (cuando
// ninguna regla coincide). Sin la variable, nada cambia; nunca afloja la política.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateAction, createBaselinePolicy, efectoPorDefecto, serializePolicy } from '../../packages/motor/build/policy-engine/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const limpio = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('REMAND_') && k !== 'NODE_TEST_CONTEXT'));

const policy = { snapshot: createBaselinePolicy({}), valid: true, source: 'snapshot' };
const ctx = (env = {}) => ({ cwd: os.tmpdir(), homeDir: os.homedir(), env });
// Una herramienta sin regla propia: cae en el efecto por defecto de la política.
const sinRegla = { tool: { name: 'TodoWrite', kind: 'other' }, action: { args: { todos: [] } } };

test('sin REMAND_DEFAULT_EFFECT: el defecto de la política, igual que antes', () => {
  const r = evaluateAction(sinRegla, policy, ctx(), {});
  assert.equal(r.effect, policy.snapshot.defaultEffect);
  assert.equal(r.ruleId, `default.${policy.snapshot.defaultEffect}`);
});

test('REMAND_DEFAULT_EFFECT=deny / ask endurece', () => {
  assert.equal(evaluateAction(sinRegla, policy, ctx({ REMAND_DEFAULT_EFFECT: 'deny' }), {}).effect, 'deny');
  assert.equal(evaluateAction(sinRegla, policy, ctx({ REMAND_DEFAULT_EFFECT: 'ASK' }), {}).effect, policy.snapshot.defaultEffect === 'deny' ? 'deny' : 'ask');
});

test('nunca afloja: allow o un valor inválido se ignoran', () => {
  assert.equal(efectoPorDefecto('ask', { REMAND_DEFAULT_EFFECT: 'allow' }), 'ask');
  assert.equal(efectoPorDefecto('deny', { REMAND_DEFAULT_EFFECT: 'ask' }), 'deny');
  assert.equal(efectoPorDefecto('ask', { REMAND_DEFAULT_EFFECT: 'nada' }), 'ask');
  assert.equal(efectoPorDefecto('allow', undefined), 'allow');
});

test('en el hook: ls sigue pasando; una herramienta sin regla se deniega con REMAND_DEFAULT_EFFECT=deny', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-defecto-'));
  fs.mkdirSync(path.join(home, '.remand'));
  fs.writeFileSync(path.join(home, '.remand', 'policies.json'), serializePolicy(createBaselinePolicy({ version: 't' })), { mode: 0o600 });
  const correr = (tool_name, tool_input, extra = {}) => spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], {
    input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: home, tool_name, tool_input }),
    env: { ...limpio, HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand'), ...extra }, encoding: 'utf8',
  });
  assert.equal(correr('Bash', { command: 'ls -la' }, { REMAND_DEFAULT_EFFECT: 'deny' }).status, 0);
  assert.equal(correr('TodoWrite', { todos: [] }).status, 0);
  const r = correr('TodoWrite', { todos: [] }, { REMAND_DEFAULT_EFFECT: 'deny' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /default\.deny/);
  fs.rmSync(home, { recursive: true, force: true });
});
