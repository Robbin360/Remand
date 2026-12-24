// Prueba del adaptador de OpenCode contra el hook compilado real (packages/cli/build/bin/remand-hook.js).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(repo, 'packages/cli/build/bin/remand-hook.js');
const proyecto = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-oc-proj-'));
let plugin;

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-oc-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.REMAND_HOOK_JS = HOOK;
  process.env.REMAND_NODE_BIN = process.execPath;
  delete process.env.REMAND_ENV;
  fs.mkdirSync(path.join(proyecto, 'src'));
  plugin = await import('../../packages/opencode/remand-opencode.js');
});

async function antes(tool, args) {
  const hooks = await plugin.default.server({ directory: proyecto });
  return hooks['tool.execute.before']({ tool, sessionID: 's', callID: 'c' }, { args });
}

test('allow: comando inocuo pasa', async () => {
  await antes('bash', { command: 'ls -la && git status' });
});

test('block: rm -rf src se deniega con el motivo de Remand', async () => {
  await assert.rejects(antes('bash', { command: 'rm -rf src' }), /BLOQUEADO \(motor\.delete-source-tree\)/);
});

test('block: git reset --hard se deniega', async () => {
  await assert.rejects(antes('bash', { command: 'git reset --hard origin/main' }), /BLOQUEADO \(motor\.discard-commits\)/);
});

test('ask -> deny con "requiere aprobación humana"', async () => {
  await assert.rejects(antes('bash', { command: 'bash -c "$(echo x)"' }), /REQUIERE APROBACIÓN HUMANA \(motor\.opaque\)/);
});

test('read de .env: log -> pasa', async () => {
  await antes('read', { filePath: path.join(proyecto, '.env') });
});

test('write sobre un secreto: ask -> deny', async () => {
  await assert.rejects(antes('write', { filePath: path.join(proyecto, '.env'), content: 'X=1' }), /REQUIERE APROBACIÓN HUMANA/);
});

test('edit normal en el proyecto pasa', async () => {
  await antes('edit', { filePath: path.join(proyecto, 'src/app.py'), oldString: 'a', newString: 'b' });
});

test('glob y list pasan (se auditan)', async () => {
  await antes('glob', { pattern: '**/*' });
  await antes('list', { path: proyecto });
});

test('grep: se traduce a Grep y pasa; sobre .env queda como lectura de secreto', async () => {
  assert.deepEqual(plugin.payloadsDe('grep', { pattern: 'KEY', include: '.env*' }, proyecto)[0].tool_input, { pattern: 'KEY', include: '.env*' });
  assert.equal(plugin.payloadsDe('list', {}, proyecto)[0].tool_name, 'LS');
  await antes('grep', { pattern: 'KEY', path: path.join(proyecto, '.env') });
});

test('herramientas propias sin efectos pasan (todowrite, task)', async () => {
  await antes('todowrite', { todos: [] });
  await antes('task', { prompt: 'x' });
});

test('webfetch y herramientas MCP se interceptan; sin política: ask -> deny con aviso claro', async () => {
  assert.deepEqual(plugin.payloadsDe('webfetch', { url: 'https://example.com' }, proyecto)[0].tool_name, 'WebFetch');
  assert.equal(plugin.payloadsDe('github_create_issue', { body: 'x' }, proyecto)[0].tool_name, 'mcp__github__create_issue');
  assert.equal(plugin.payloadsDe('raro', {}, proyecto)[0].tool_name, 'mcp__desconocido__raro');
  await assert.rejects(antes('webfetch', { url: 'https://example.com' }), /REQUIERE APROBACIÓN HUMANA \(policy\.unavailable\)[\s\S]*remand init/);
  await assert.rejects(antes('github_get_me', {}), /policy\.unavailable[\s\S]*remand init/);
});

test('apply_patch: borrar dos archivos de código en un parche se deniega', async () => {
  await assert.rejects(
    antes('apply_patch', { patchText: '*** Begin Patch\n*** Delete File: src/a.py\n*** Delete File: src/b.py\n*** End Patch' }),
    /BLOQUEADO \(motor\.delete-source-files\)/
  );
});

test('write de opencode.json se deniega (config del agente)', async () => {
  await assert.rejects(antes('write', { filePath: path.join(proyecto, 'opencode.json'), content: '{}' }), /BLOQUEADO \(motor\.agent-config\)/);
});

test('fail-closed: hook inexistente deniega', async () => {
  const previo = process.env.REMAND_HOOK_JS;
  process.env.REMAND_HOOK_JS = path.join(proyecto, 'no-existe.js');
  try {
    await assert.rejects(antes('bash', { command: 'ls' }), /fail-closed/);
  } finally {
    process.env.REMAND_HOOK_JS = previo;
  }
});

test('fail-closed: shell sin comando deniega', async () => {
  await assert.rejects(antes('bash', {}), /fail-closed/);
});

test('apply_patch: borrar un archivo de secretos se deniega', async () => {
  await assert.rejects(antes('apply_patch', { patchText: '*** Begin Patch\n*** Delete File: .env.production\n*** End Patch' }), /BLOQUEADO \(motor\.delete-secret\)/);
});
