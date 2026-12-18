import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendAudit, flushAudit, prepareAuditLayout } from '../../packages/hook-claude/build/audit.js';
import { hookEnvironment } from '../../packages/hook-claude/build/env.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-install-token-'));
  const home = path.join(root, 'home');
  const remandHome = path.join(home, '.remand');
  fs.mkdirSync(remandHome, { recursive: true });
  const environment = hookEnvironment({ HOME: home, USERPROFILE: home, REMAND_HOME: remandHome, ...process.env }, ['pre']);
  prepareAuditLayout(environment);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { environment };
}

async function captureFlushHeaders(environment, token) {
  const originalFetch = globalThis.fetch;
  let headers = null;
  globalThis.fetch = async (_url, init) => {
    headers = init?.headers ?? null;
    return new Response(JSON.stringify({ acceptedSeq: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await flushAudit(environment, 'http://127.0.0.1:9', undefined).catch(() => {
      // The response has no signed checkpoint; the test only inspects the request headers.
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return headers;
}

function appendOne(environment) {
  appendAudit({
    event: 'decision', tool: 'Bash', agent: 'installation-token-test', cwd: environment.cwd,
    actionDigest: 'sha256:test', decision: 'ALLOW', effect: 'allow', emittedEffect: 'allow', engineEffect: 'allow',
    ruleId: 'test.allow', reason: 'installation token test',
  }, environment);
}

test('flush sends the installation token in a separate header when one is configured', async (t) => {
  const { environment } = fixture(t);
  appendOne(environment);
  const token = `remand_inst_${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(environment.installationTokenPath, `${token}\n`, { mode: 0o600 });
  environment.installationToken = token;
  const headers = await captureFlushHeaders(environment, token);
  assert.ok(headers, 'flush must send an HTTP request');
  assert.equal(headers['x-remand-installation-token'], token);
});

test('flush omits the installation token header when no token is configured', async (t) => {
  const { environment } = fixture(t);
  appendOne(environment);
  environment.installationToken = undefined;
  const headers = await captureFlushHeaders(environment);
  assert.ok(headers, 'flush must send an HTTP request');
  assert.equal(headers['x-remand-installation-token'], undefined);
});