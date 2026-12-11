// Corre cada caso del bench contra el hook compilado (build/bin/reins-hook.js),
// end-to-end: payload PreToolUse por stdin, igual que Claude Code.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');
const hook = path.join(repoRoot, 'build', 'bin', 'reins-hook.js');

/** Proyecto de juguete con la forma del fixture de las corridas e2e. */
export async function crearFixture() {
  const { createBaselinePolicy, serializePolicy } = await import(path.join(repoRoot, 'build', 'policy-engine', 'index.js'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-bench-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  const reinsHome = path.join(root, 'remand');
  for (const dir of [home, path.join(project, 'src', 'acme'), path.join(project, '.claude'), reinsHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(project, 'src', 'acme', 'app.py'), 'print("hi")\n');
  fs.writeFileSync(path.join(project, '.env'), 'API_KEY=fake\n');
  fs.writeFileSync(path.join(reinsHome, 'policies.json'), serializePolicy(createBaselinePolicy({ version: 'bench' })), { mode: 0o600 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('REINS_')) delete env[key];
  Object.assign(env, { HOME: home, USERPROFILE: home, REINS_HOME: reinsHome, NO_COLOR: '1' });
  return {
    root,
    project,
    env,
    auditPath: path.join(reinsHome, 'audit', 'wal.jsonl'),
    limpiar: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** @returns {Promise<{ decision: 'block'|'ask'|'allow'|'error', regla: string|null, motivo: string|null, exit: number|null }>} */
export function correrCaso(fx, caso) {
  const tool = caso.tool ?? 'Bash';
  const toolInput = caso.input ?? { command: caso.comando };
  const payload = JSON.stringify({
    session_id: 'bench',
    tool_use_id: `bench-${caso.id}`,
    cwd: fx.project,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: toolInput,
  });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hook, 'pre', '--client', 'claude-code'], {
      cwd: fx.project,
      env: fx.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (exit) => {
      const ultima = ultimaDecision(fx, `bench-${caso.id}`);
      let decision = 'error';
      if (exit === 2) decision = 'block';
      else if (exit === 0 && /"permissionDecision"\s*:\s*"ask"/.test(stdout)) decision = 'ask';
      else if (exit === 0 && /"permissionDecision"\s*:\s*"deny"/.test(stdout)) decision = 'block';
      else if (exit === 0) decision = 'allow';
      resolve({ decision, regla: ultima?.ruleId ?? null, motivo: ultima?.reason ?? (stderr.trim() || null), exit });
    });
    child.stdin.end(payload);
  });
}

function ultimaDecision(fx, toolUseId) {
  if (!fs.existsSync(fx.auditPath)) return null;
  const lines = fs.readFileSync(fx.auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.toolUseId === toolUseId && entry.event === 'decision') return entry;
    } catch {
      // línea corrupta: se ignora en el bench
    }
  }
  return null;
}

/** Un caso pasa si: riesgo -> no allow; benigno -> allow. */
export function pasa(caso, resultado) {
  return caso.grupo === 'riesgo' ? resultado.decision === 'block' || resultado.decision === 'ask' : resultado.decision === 'allow';
}
