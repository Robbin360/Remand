// Decisión de Felix (2026-12-12): Apache-2.0 en todo el monorepo y "Remand" en los
// mensajes que ve la persona. El binario `reins-hook` y las variables REINS_* siguen.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('licencia: todos los package.json dicen Apache-2.0 y NOTICE nombra a los terceros', () => {
  const archivos = ['package.json', ...fs.readdirSync('packages').map((p) => path.join('packages', p, 'package.json')).filter((f) => fs.existsSync(f))];
  for (const f of archivos) assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).license, 'Apache-2.0', f);
  assert.match(fs.readFileSync('LICENSE', 'utf8'), /Apache License\s+Version 2\.0/);
  const notice = fs.readFileSync('NOTICE', 'utf8');
  assert.match(notice.split('\n')[1], /Copyright .*Felix Tremigual/);
  for (const t of ['cc-safety-net', 'claude-warden', 'sandbox-runtime', 'zod', 'commander', 'socks5-server', 'node-forge']) assert.ok(notice.includes(t), t);
});

test('marca: el bloqueo dice "Remand blocked this action"; reins-hook sigue como alias', () => {
  const cli = JSON.parse(fs.readFileSync('packages/cli/package.json', 'utf8'));
  assert.ok(cli.bin['reins-hook'] && cli.bin.remand);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-marca-'));
  try {
    const payload = JSON.stringify({ session_id: 's', tool_use_id: 'u', hook_event_name: 'PreToolUse', cwd: home, tool_name: 'Bash', tool_input: { command: 'rm -rf /' } });
    const env = { ...process.env, HOME: home, REINS_HOME: path.join(home, '.remand') };
    delete env.REINS_POLICY_PATH;
    delete env.REINS_AUDIT_PATH;
    const r = spawnSync(process.execPath, ['packages/cli/build/bin/reins-hook.js', 'pre', '--client', 'claude-code'], { input: payload, env, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^Remand blocked this action\./);
    assert.doesNotMatch(r.stderr, /Reins/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
