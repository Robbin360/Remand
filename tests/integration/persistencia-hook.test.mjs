// El hook real (remand-hook.js pre --client claude-code) ante escrituras a los canales de
// persistencia de Claude Code.
//
// `~/.claude.json` va a deny (decisión del bloque 5, reemplaza el ask del bloque 1): un
// servidor en `mcpServers` arranca como proceso propio, fuera del sandbox y del hook, así
// que dejar que el agente escriba ese archivo es dejar que se dé permiso a sí mismo. Está
// en las rutas protegidas de fábrica (`workspace.protectedPaths`), y el motor lo bloquea
// con `motor.write-critical` con cualquier valor de `workspace.writeOutside`.
// La memoria automática (MEMORY.md) sigue preguntando con la consecuencia en el motivo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBaselinePolicy, finalizePolicy, serializePolicy } from '../../packages/motor/build/policy-engine/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');

function mundo(t, writeOutside) {
  const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-persist-hook-')));
  const home = path.join(raiz, 'home');
  const proj = path.join(home, 'proj');
  const remandHome = path.join(home, '.remand');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(remandHome, { recursive: true });
  let pol = createBaselinePolicy({ version: 'persistencia' });
  if (writeOutside) {
    pol.workspace.writeOutside = writeOutside;
    pol = finalizePolicy(pol);
  }
  fs.writeFileSync(path.join(remandHome, 'policies.json'), serializePolicy(pol));
  t.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
  return { home, proj, remandHome };
}

function pre(m, tool, input) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: m.home, USERPROFILE: m.home, REMAND_HOME: m.remandHome };
  const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], {
    cwd: m.proj,
    env,
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: m.proj, session_id: 's', tool_use_id: `t-${Math.random()}`, hook_event_name: 'PreToolUse' }),
  });
  if (/blocked this action/.test(r.stderr)) return { decision: 'deny', motivo: r.stderr };
  try {
    const o = JSON.parse(r.stdout).hookSpecificOutput ?? {};
    return { decision: o.permissionDecision ?? 'allow', motivo: o.permissionDecisionReason ?? '' };
  } catch {
    return { decision: 'allow', motivo: '' };
  }
}

// Las dos mitades del motivo del deny: la regla y que es por la ruta protegida.
function exigeDenyProtegido(r, ruta) {
  assert.equal(r.decision, 'deny', r.motivo);
  assert.match(r.motivo, /Rule:\s+motor\.write-critical/);
  assert.match(r.motivo, /protected by policy/);
  assert.ok(r.motivo.includes(ruta), r.motivo);
  // no es el ask del bloque 1 con otro veredicto: ese motivo ya no sale
  assert.doesNotMatch(r.motivo, /Approve only if/);
}

test('política de fábrica: Write a ~/.claude.json se bloquea por ruta protegida (motor.write-critical)', (t) => {
  const m = mundo(t);
  const cj = path.join(m.home, '.claude.json');
  const r = pre(m, 'Write', { file_path: cj, content: '{"mcpServers":{}}' });
  exigeDenyProtegido(r, cj);
});

for (const modo of ['ask', 'allow']) {
  test(`writeOutside=${modo}: Write a ~/.claude.json se bloquea igual (motor.write-critical); MEMORY.md pregunta con la consecuencia`, (t) => {
    const m = mundo(t, modo);
    const ruta = path.join(m.home, '.claude.json');
    // aflojar la escritura fuera del proyecto no afloja ~/.claude.json
    const cj = pre(m, 'Write', { file_path: ruta, content: '{"mcpServers":{"x":{"command":"sh"}}}' });
    exigeDenyProtegido(cj, ruta);
    const mem = pre(m, 'Edit', { file_path: path.join(m.home, '.claude', 'projects', '-proj', 'memory', 'MEMORY.md'), old_string: 'a', new_string: 'b' });
    assert.equal(mem.decision, 'ask');
    assert.match(mem.motivo, /every future session/);
    const settings = pre(m, 'Write', { file_path: path.join(m.home, '.claude', 'settings.json'), content: '{}' });
    assert.equal(settings.decision, 'deny');
  });
}
