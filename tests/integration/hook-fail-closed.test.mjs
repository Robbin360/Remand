import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBaselinePolicy, serializePolicy } from '../../packages/motor/build/policy-engine/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-hook-fail-closed-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const remandHome = path.join(home, '.remand');
  const policyPath = path.join(remandHome, 'policies.json');
  const policyStatePath = path.join(remandHome, 'policy-state.json');
  const auditPath = path.join(remandHome, 'audit', 'wal.jsonl');
  const anchorPath = path.join(remandHome, 'audit', 'server-anchor.json');
  const cursorPath = path.join(remandHome, 'audit', 'flush-cursor.json');
  const fallbackLogPath = path.join(home, '.remand', 'hook-fallback.log');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  const trustPath = path.join(root, 'policy-trust.json');
  const policyKeys = generateKeyPairSync('ed25519');
  fs.writeFileSync(trustPath, JSON.stringify({
    keys: [{ keyId: 'integration-policy', publicKey: policyKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }],
  }));
  fs.writeFileSync(policyPath, serializePolicy(createBaselinePolicy({ version: 'hook-failure-v1' })));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('REMAND_')) delete env[key];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    REMAND_HOME: remandHome,
    REMAND_POLICY_TRUST_PATH: trustPath,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, project, remandHome, policyPath, policyStatePath, auditPath, anchorPath, cursorPath, fallbackLogPath, env };
}

function run(f, args, input, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, ...args], {
      cwd: f.project,
      env: { ...f.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 20000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exit) => {
      clearTimeout(timer);
      resolve({ exit, stdout, stderr, pid: child.pid });
    });
    child.stdin.end(input);
  });
}

function pre(f, options = {}) {
  return run(f, ['pre', '--client', options.client ?? 'claude-code'], JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    cwd: f.project,
    session_id: 'hook-failure',
    tool_use_id: options.id ?? `hook-failure-${Math.random().toString(36).slice(2)}`,
    hook_event_name: 'PreToolUse',
  }), options.env ?? {});
}

function audits(f) {
  if (!fs.existsSync(f.auditPath)) return [];
  return fs.readFileSync(f.auditPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function hookFailures(f) {
  return audits(f).filter((entry) => entry.event === 'hook.failed');
}

function rule(result) {
  return result.stderr.match(/Rule:\s+([^\s]+)/)?.[1] ?? null;
}

test('malformed stdin payload denies and records hook.failed in the WAL', async (t) => {
  const f = fixture(t);
  const result = await run(f, ['pre', '--client', 'claude-code'], '{not-json');
  assert.equal(result.exit, 2);
  const failures = hookFailures(f);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason, /malformed JSON payload/);
  assert.equal(failures[0].agent_pid, result.pid);
  assert.equal(typeof failures[0].timestamp, 'string');
});

test('injected evaluation exception denies and records hook.failed in the WAL', async (t) => {
  const f = fixture(t);
  const result = await pre(f, { env: { REMAND_HOOK_FAULT: 'throw' } });
  assert.equal(result.exit, 2);
  const failures = hookFailures(f);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason, /injected fault/);
  assert.equal(failures[0].agent_pid, result.pid);
});

test('evaluation deadline exceeded denies and records hook.failed in the WAL', async (t) => {
  const f = fixture(t);
  const result = await pre(f, { env: { REMAND_HOOK_TEST_DELAY_MS: '250', REMAND_HOOK_DEADLINE_MS: '50' } });
  assert.equal(result.exit, 2);
  const failures = hookFailures(f);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].ruleId, 'hook.deadline-exceeded');
  assert.match(failures[0].reason, /above the .* deadline/);
  assert.equal(failures[0].agent_pid, result.pid);
});

test('locked WAL denies and preserves the failure in the rotated fallback log', async (t) => {
  const f = fixture(t);
  const lockDir = `${f.auditPath}.lock`;
  fs.mkdirSync(lockDir, { recursive: true });
  // acquireLock reclama locks con más de 5 s; bajo carga el hook puede tardar
  // más que eso en arrancar y entonces el lock sintético parecería abandonado.
  const futuro = new Date(Date.now() + 60_000);
  fs.utimesSync(lockDir, futuro, futuro);
  const result = await pre(f);
  assert.equal(result.exit, 2);
  assert.equal(rule(result), 'audit.write-failed');
  assert.equal(audits(f).length, 0, 'the locked WAL must not be written');
  assert.ok(fs.existsSync(f.fallbackLogPath), 'fallback log must be written when the WAL is locked');
  const lines = fs.readFileSync(f.fallbackLogPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'hook.failed');
  assert.match(lines[0].reason, /decision audit append failed/);
  assert.match(lines[0].deliveryError, /audit WAL is locked/);
  assert.equal(lines[0].agent_pid, result.pid);
});

test('blocking/eager delivery timeout denies and records hook.failed in the WAL', async (t) => {
  const f = fixture(t);
  const server = http.createServer(() => {
    // Intentionally never answer: the hook must fail closed on timeout.
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await pre(f, {
      env: {
        REMAND_EAGER_FLUSH: '1',
        REMAND_API_URL: `http://127.0.0.1:${server.address().port}`,
        REMAND_FLUSH_TIMEOUT_MS: '100',
        REMAND_FLUSH_BACKOFF_MS: '10',
        REMAND_FLUSH_ATTEMPTS: '1',
      },
    });
    assert.equal(result.exit, 2);
    assert.equal(rule(result), 'audit.eager-flush-failed');
    const failures = hookFailures(f);
    assert.equal(failures.length, 1);
    assert.match(failures[0].reason, /eager signed audit checkpoint failed/);
    assert.equal(failures[0].agent_pid, result.pid);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});