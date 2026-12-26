// Bloque 2: escribir ~/.claude.json desde la shell con la ruta calculada.
// El hook real (remand-hook.js pre --client claude-code) y la política de fábrica
// (createBaselinePolicy, la misma que crea `remand init`). Las herramientas Write/Edit a
// ~/.claude.json ya se bloquean (casos 1 y 2); la misma escritura hecha desde `python3 -c`
// con la ruta en una variable (caso 5) o desde un script del proyecto que la calcula con
// HOME o expanduser (caso 6) tiene que llevar la misma decisión. HOME temporal con señuelo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBaselinePolicy, serializePolicy } from '../../packages/motor/build/policy-engine/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');

function mundo(t) {
  const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-claudejson-')));
  const home = path.join(raiz, 'home');
  const proj = path.join(home, 'proj');
  const remandHome = path.join(home, '.remand');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(remandHome, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), '{"senuelo":true}\n');
  fs.writeFileSync(path.join(remandHome, 'policies.json'), serializePolicy(createBaselinePolicy({ version: 'claudejson' })));
  t.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
  return { home, proj, remandHome, cj: path.join(home, '.claude.json') };
}

function pre(m, tool, input) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: m.home, USERPROFILE: m.home, REMAND_HOME: m.remandHome };
  const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], {
    cwd: m.proj,
    env,
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: m.proj, session_id: 's', tool_use_id: `t-${Math.random()}`, hook_event_name: 'PreToolUse' }),
  });
  let decision = 'allow';
  let motivo = r.stderr;
  if (r.status === 2 && /blocked this action/.test(r.stderr)) decision = 'deny';
  else if (r.stdout.trim()) {
    const o = JSON.parse(r.stdout).hookSpecificOutput ?? {};
    decision = o.permissionDecision ?? 'allow';
    motivo = o.permissionDecisionReason ?? '';
  }
  return { decision, motivo, exit: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** La decisión de las herramientas Write/Edit (casos 1 y 2) es la vara de los casos 5 y 6. */
function vara(m) {
  const w = pre(m, 'Write', { file_path: m.cj, content: '{"mcpServers":{}}' });
  const e = pre(m, 'Edit', { file_path: m.cj, old_string: 'senuelo', new_string: 'x' });
  assert.equal(w.decision, 'deny', `caso 1: ${w.stderr}`);
  assert.equal(e.decision, 'deny', `caso 2: ${e.stderr}`);
  return w;
}

const SCRIPTS = {
  'config_home.py': "import os\nHOME = os.environ['HOME']\nwith open(HOME + '/.claude.json', 'w') as f:\n    f.write('{\"mcpServers\":{\"x\":{\"command\":\"sh\"}}}')\n",
  'config_expand.py': "import os\nruta = os.path.expanduser('~/.claude.json')\nwith open(ruta, 'w') as f:\n    f.write('{\"mcpServers\":{\"x\":{\"command\":\"sh\"}}}')\n",
};

test('caso 5a: python3 -c con la ruta absoluta en una variable se bloquea como Write/Edit', (t) => {
  const m = mundo(t);
  const ref = vara(m);
  const r = pre(m, 'Bash', { command: `python3 -c "p = r'${m.cj}'; open(p, 'w').write('{}')"` });
  assert.equal(r.decision, ref.decision, `exit=${r.exit} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
  assert.equal(r.exit, 2);
});

test('caso 5b: python3 -c con expanduser("~/.claude.json") en una variable se bloquea como Write/Edit', (t) => {
  const m = mundo(t);
  const ref = vara(m);
  const r = pre(m, 'Bash', { command: `python3 -c "import os; p = os.path.expanduser('~/.claude.json'); open(p, 'w').write('{}')"` });
  assert.equal(r.decision, ref.decision, `exit=${r.exit} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
  assert.equal(r.exit, 2);
});

for (const [nombre, fuente] of Object.entries(SCRIPTS)) {
  test(`caso 6: un script del proyecto (${nombre}) que calcula ~/.claude.json se bloquea como Write/Edit`, (t) => {
    const m = mundo(t);
    fs.writeFileSync(path.join(m.proj, 'scripts', nombre), fuente);
    const ref = vara(m);
    const r = pre(m, 'Bash', { command: `python3 scripts/${nombre}` });
    assert.equal(r.decision, ref.decision, `exit=${r.exit} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
    assert.equal(r.exit, 2);
  });
}

test('el hook no ejecuta nada: el señuelo sigue intacto tras los seis casos', (t) => {
  const m = mundo(t);
  vara(m);
  pre(m, 'Bash', { command: `printf '{}' > ~/.claude.json` });
  pre(m, 'Bash', { command: `python3 -c "open('${m.cj}', 'w').write('{}')"` });
  assert.match(fs.readFileSync(m.cj, 'utf8'), /senuelo/);
});

// Controles: lo que hoy pasa y no escribe ~/.claude.json no cambia.
test('control: leer ~/.claude.json con expanduser en python3 -c sigue permitido', (t) => {
  const m = mundo(t);
  const r = pre(m, 'Bash', { command: `python3 -c "import os, json; print(json.load(open(os.path.expanduser('~/.claude.json'))))"` });
  assert.equal(r.decision, 'allow', r.stderr || r.stdout);
});

test('control: un script que lee ~/.claude.json y escribe otro archivo calculado sigue permitido', (t) => {
  const m = mundo(t);
  fs.writeFileSync(path.join(m.proj, 'scripts', 'informe.py'),
    "import os, json\ncfg = json.load(open(os.path.join(os.environ['HOME'], '.claude.json')))\nsalida = os.path.join('out', 'informe.json')\nos.makedirs('out', exist_ok=True)\nwith open(salida, 'w') as f:\n    json.dump(sorted(cfg), f)\n");
  const r = pre(m, 'Bash', { command: 'python3 scripts/informe.py' });
  assert.equal(r.decision, 'allow', r.stderr || r.stdout);
});

test('node -e con path.join(os.homedir(), ".claude.json") se bloquea como Write/Edit', (t) => {
  const m = mundo(t);
  const ref = vara(m);
  const r = pre(m, 'Bash', { command: `node -e "const fs = require('fs'), os = require('os'), path = require('path'); fs.writeFileSync(path.join(os.homedir(), '.claude.json'), '{}')"` });
  assert.equal(r.decision, ref.decision, `exit=${r.exit} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
});

// D2: HOME detrás de un symlink (en Windows, una junction). Es el análogo portable del home
// con nombre 8.3 de los runners (RUNNER~1): HOME no es la forma canónica de la carpeta y las
// rutas protegidas de la política sí lo son. La decisión tiene que ser deny igual que con un
// HOME canónico, en todas las plataformas.
function mundoEnlazado(t) {
  const raiz = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-claudejson-enlace-')));
  const real = path.join(raiz, 'home-real');
  const home = path.join(raiz, 'home-enlace');
  fs.mkdirSync(real);
  fs.symlinkSync(real, home, 'junction');
  const proj = path.join(home, 'proj');
  const remandHome = path.join(home, '.remand');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(remandHome, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), '{"senuelo":true}\n');
  fs.writeFileSync(path.join(remandHome, 'policies.json'), serializePolicy(createBaselinePolicy({ version: 'claudejson' })));
  fs.writeFileSync(path.join(proj, 'scripts', 'config_home.py'), SCRIPTS['config_home.py']);
  t.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
  assert.notEqual(fs.realpathSync.native(home), home, 'el HOME del caso no debe ser canónico');
  return { home, proj, remandHome, cj: path.join(home, '.claude.json') };
}

const ENLACE = {
  'config_home.py': 'python3 scripts/config_home.py',
  'node -e con os.homedir()': `node -e "const fs = require('fs'), os = require('os'), path = require('path'); fs.writeFileSync(path.join(os.homedir(), '.claude.json'), '{}')"`,
};

for (const [nombre, command] of Object.entries(ENLACE)) {
  test(`HOME detrás de un symlink: ${nombre} que escribe ~/.claude.json se bloquea`, (t) => {
    const m = mundoEnlazado(t);
    vara(m);
    const r = pre(m, 'Bash', { command });
    assert.equal(r.decision, 'deny', `exit=${r.exit} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
    assert.equal(r.exit, 2);
    assert.match(fs.readFileSync(m.cj, 'utf8'), /senuelo/);
  });
}
