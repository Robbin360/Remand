import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-remand-state-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('REMAND_')) delete env[key];
  Object.assign(env, { HOME: home, USERPROFILE: home });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, project, remandHome: path.join(home, '.remand'), env };
}

function run(f, args, input, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, ...args], {
      cwd: f.project,
      env: { ...f.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exit) => resolve({ exit, stdout, stderr }));
    child.stdin.end(input);
  });
}

const payload = JSON.stringify({
  tool_name: 'Bash',
  tool_input: { command: 'npm test' },
  session_id: 'remand-state-path',
  hook_event_name: 'PreToolUse',
});

test('install and hook state live under ~/.remand', async (t) => {
  const f = fixture(t);
  assert.equal((await run(f, ['install', '--settings', path.join(f.root, 'settings.json')])).exit, 0);
  assert.equal((await run(f, ['policy', 'init'])).exit, 0);

  assert.ok(fs.existsSync(path.join(f.remandHome, 'installation-id')), 'installation id must live under ~/.remand');
  assert.ok(fs.existsSync(path.join(f.remandHome, 'policies.json')), 'policy must live under ~/.remand');

  const pre = await run(f, ['pre', '--client', 'claude-code'], payload);
  assert.equal(pre.exit, 0, pre.stderr);
  assert.ok(fs.existsSync(path.join(f.remandHome, 'audit', 'wal.jsonl')), 'WAL must live under ~/.remand');
});

test('WAL lock under ~/.remand writes fallback to ~/.remand', async (t) => {
  const f = fixture(t);
  assert.equal((await run(f, ['install', '--settings', path.join(f.root, 'settings.json')])).exit, 0);
  assert.equal((await run(f, ['policy', 'init'])).exit, 0);

  const lockPath = path.join(f.remandHome, 'audit', 'wal.jsonl.lock');
  fs.mkdirSync(lockPath, { recursive: true });
  // acquireLock reclama locks con más de 5 s; el mtime futuro evita que la carga
  // de la máquina haga parecer abandonado el lock sintético.
  const futuro = new Date(Date.now() + 60_000);
  fs.utimesSync(lockPath, futuro, futuro);
  const pre = await run(f, ['pre', '--client', 'claude-code'], payload);
  assert.equal(pre.exit, 2);
  assert.match(pre.stderr, /audit WAL is locked/);

  const fallbackLogPath = path.join(f.remandHome, 'hook-fallback.log');
  assert.ok(fs.existsSync(fallbackLogPath), 'fallback log must live under ~/.remand');
  const lines = fs.readFileSync(fallbackLogPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines[0].event, 'hook.failed');
});