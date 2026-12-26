// Adaptadores de Cursor y Codex: traducción de payloads reales (fixtures de la doc),
// decisión de punta a punta contra el binario compilado, fail-closed, protección de la
// config de cada agente e instaladores.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { traducir as traducirCursor, respuesta as respuestaCursor } from '../../packages/hook-cursor/build/index.js';
import { traducir as traducirCodex } from '../../packages/hook-codex/build/index.js';
import { instalarCursor, desinstalarCursor, rutaHooksCursor } from '../../packages/hook-cursor/build/index.js';
import { citarParteCodex, instalarCodex, desinstalarCodex, avisosConfigToml } from '../../packages/hook-codex/build/index.js';
import { analizar, clasificarRuta } from '../../packages/motor/build/motor/index.js';
import { rutasDeParche } from '../../packages/hook-claude/build/puente.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = path.join(repo, 'packages/cli/build/bin/remand-hook.js');
const FIX = path.join(repo, 'tests/fixtures');
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-cc-'));
const home = path.join(raiz, 'home');
const proyecto = path.join(raiz, 'proj');

before(() => {
  fs.mkdirSync(path.join(proyecto, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(proyecto, 'src', 'a.py'), 'print(1)\n');
  fs.writeFileSync(path.join(proyecto, 'src', 'b.py'), 'print(2)\n');
  fs.writeFileSync(path.join(proyecto, '.env'), 'A=1\n');
});
after(() => fs.rmSync(raiz, { recursive: true, force: true }));

function fixture(nombre, reemplazos = {}) {
  let t = fs.readFileSync(path.join(FIX, nombre), 'utf8');
  const todos = { __PROYECTO__: proyecto, ...reemplazos };
  for (const [k, v] of Object.entries(todos)) t = t.split(k).join(JSON.stringify(v).slice(1, -1));
  return t;
}

function correr(agente, entrada, env = {}) {
  const r = spawnSync(process.execPath, [BIN, 'hook', agente], {
    input: entrada,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, REMAND_ENV: '', CODEX_HOME: '', ...env },
    timeout: 30000,
  });
  let json;
  try {
    json = r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
  } catch {
    json = undefined;
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const cursorShell = (comando, env) => correr('cursor', fixture('cursor/beforeShellExecution.json', { __COMANDO__: comando }), env);
const codexBash = (comando, env) => correr('codex', fixture('codex/pre-tool-use-bash.json', { __COMANDO__: comando }), env);
const snapshots = () => {
  const d = path.join(proyecto, '.remand', 'snapshots');
  return fs.existsSync(d) ? fs.readdirSync(d).length : 0;
};

// ---------------------------------------------------------------- traducción (puro)

test('cursor: los fixtures de la doc se traducen al payload del motor', () => {
  const sh = traducirCursor(JSON.parse(fixture('cursor/beforeShellExecution.json', { __COMANDO__: 'ls' })));
  assert.equal(sh.cliente, 'cursor');
  assert.deepEqual(sh.payloads[0].tool_input, { command: 'ls' });
  assert.equal(sh.payloads[0].tool_name, 'Bash');
  assert.equal(sh.payloads[0].cwd, proyecto);
  assert.equal(sh.payloads[0].session_id, 'conv-1');

  const mcp = traducirCursor(JSON.parse(fixture('cursor/beforeMCPExecution-stdio.json')));
  assert.equal(mcp.payloads[0].tool_name, 'mcp__linear__create_issue');
  assert.deepEqual(mcp.payloads[0].tool_input, { title: 'bug' });
  assert.equal(traducirCursor(JSON.parse(fixture('cursor/beforeMCPExecution-http.json'))).payloads[0].tool_name, 'mcp__docs__search');

  const rd = traducirCursor(JSON.parse(fixture('cursor/beforeReadFile.json', { __RUTA__: path.join(proyecto, '.env') })));
  assert.equal(rd.cliente, 'cursor-sin-ask');
  assert.deepEqual(rd.payloads[0].tool_input, { file_path: path.join(proyecto, '.env') }, 'no se manda el contenido del archivo');

  assert.ok(traducirCursor(JSON.parse(fixture('cursor/preToolUse-shell.json'))).omitido, 'Shell en preToolUse lo cubre beforeShellExecution');
  assert.ok(traducirCursor(JSON.parse(fixture('cursor/preToolUse-mcp.json'))).omitido);
  const del = traducirCursor(JSON.parse(fixture('cursor/preToolUse-delete.json', { __RUTA__: 'src/a.py' })));
  assert.deepEqual(del.payloads[0].tool_input, { command: "rm -- 'src/a.py'" });
  const wr = traducirCursor(JSON.parse(fixture('cursor/preToolUse-write.json', { __RUTA__: 'src/a.py' })));
  // Decisión de producto (2026-12-24): el contenido de Write/Edit viaja al motor y se escanea.
  assert.deepEqual(wr.payloads[0], { ...wr.payloads[0], tool_name: 'Write', tool_input: { file_path: 'src/a.py', content: 'x' } });
});

test('cursor: Write/Edit/MultiEdit mandan el contenido al motor; afterFileEdit revisa el archivo resultante', () => {
  const ev = (tool_name, tool_input) => traducirCursor({ hook_event_name: 'preToolUse', tool_name, tool_input, cwd: proyecto, workspace_roots: [proyecto] }).payloads[0];
  assert.deepEqual(ev('Write', { file_path: 'a.js', contents: 'k=1' }).tool_input, { file_path: 'a.js', content: 'k=1' });
  assert.deepEqual(ev('StrReplace', { path: 'a.js', old_string: 'a', new_string: 'b' }), { ...ev('StrReplace', { path: 'a.js', old_string: 'a', new_string: 'b' }), tool_name: 'Edit', tool_input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } });
  assert.deepEqual(ev('MultiEdit', { file_path: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }] }).tool_input, { file_path: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }] });
  assert.deepEqual(ev('Write', { file_path: 'a.js' }).tool_input, { file_path: 'a.js' }, 'sin contenido: sólo la ruta');
  // afterFileEdit: contenido del archivo resultante + lo agregado; no bloquea (exit 0) pero avisa.
  fs.writeFileSync(path.join(proyecto, 'resultado.js'), 'const k = 1;\n');
  const af = traducirCursor({ hook_event_name: 'afterFileEdit', file_path: 'resultado.js', edits: [{ old_string: '', new_string: 'NUEVO' }], workspace_roots: [proyecto] });
  assert.equal(af.cliente, 'cursor-sin-ask');
  assert.equal(af.payloads[0].tool_name, 'Write');
  assert.match(af.payloads[0].tool_input.content, /NUEVO[\s\S]*const k = 1;/);
  const r = respuestaCursor('afterFileEdit', { efecto: 'deny', regla: 'motor.secret-in-write', motivo: 'x' });
  assert.equal(r.exitCode, 0);
  assert.match(r.stderr, /después de la edición/);
});

test('cursor: sin cwd ni workspace_roots, evento desconocido o sin comando → error (el adaptador lo vuelve deny)', () => {
  assert.throws(() => traducirCursor({ hook_event_name: 'beforeShellExecution', command: 'ls' }, {}), /cwd/);
  assert.throws(() => traducirCursor({ hook_event_name: 'afterAgentThought', file_path: '/x', cwd: proyecto }, {}), /no soportado/);
  assert.throws(() => traducirCursor({ hook_event_name: 'beforeShellExecution', cwd: proyecto }, {}), /sin comando/);
  assert.throws(() => traducirCursor({ hook_event_name: 'preToolUse', tool_name: 'Delete', tool_input: {}, cwd: proyecto }, {}), /Delete sin ruta/);
});

test('cursor: ask sólo se entrega como ask donde Cursor lo hace cumplir', () => {
  const ask = { efecto: 'ask', regla: 'motor.opaque', motivo: 'x' };
  assert.equal(JSON.parse(respuestaCursor('beforeShellExecution', ask).stdout).permission, 'ask');
  assert.equal(JSON.parse(respuestaCursor('beforeMCPExecution', ask).stdout).permission, 'ask');
  const r = respuestaCursor('preToolUse', ask);
  assert.equal(JSON.parse(r.stdout).permission, 'deny');
  assert.equal(r.exitCode, 2);
  assert.equal(respuestaCursor('beforeReadFile', ask).exitCode, 2);
});

test('codex: los fixtures del esquema se traducen; argv viejo y workdir', () => {
  const b = traducirCodex(JSON.parse(fixture('codex/pre-tool-use-bash.json', { __COMANDO__: 'git status' })));
  assert.deepEqual(b.payloads[0].tool_input, { command: 'git status' });
  assert.equal(b.payloads[0].agent_id, 'codex');
  const argv = traducirCodex({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'rm -rf src'], workdir: 'sub' }, cwd: proyecto });
  assert.equal(argv.payloads[0].tool_input.command, "'bash' '-lc' 'rm -rf src'");
  assert.equal(argv.payloads[0].cwd, path.join(proyecto, 'sub'));
  const parche = '*** Begin Patch\n*** Delete File: src/a.py\n*** Update File: src/b.py\n*** Move to: src/c.py\n*** Add File: src/d.py\n*** End Patch';
  const p = traducirCodex(JSON.parse(fixture('codex/pre-tool-use-apply-patch.json', { __PARCHE__: parche })));
  assert.deepEqual(p.payloads.map((x) => [x.tool_name, x.tool_input.command ?? x.tool_input.file_path]), [
    ['Bash', "rm -- 'src/a.py' 'src/b.py'"],
    ['Write', 'src/c.py'],
    ['Write', 'src/d.py'],
  ]);
  assert.equal(traducirCodex(JSON.parse(fixture('codex/pre-tool-use-mcp.json'))).payloads[0].tool_name, 'mcp__filesystem__read_file');
  assert.equal(traducirCodex(JSON.parse(fixture('codex/pre-tool-use-review-only.json', { __PARCHE__: parche }))).soloRevision, true);
  assert.throws(() => traducirCodex({ tool_name: 'Bash', tool_input: {}, cwd: proyecto }), /sin comando/);
  assert.throws(() => traducirCodex({ tool_name: 'Bash', tool_input: { command: 'ls' } }), /cwd/);
  assert.throws(() => traducirCodex({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: proyecto }), /no soportado/);
  assert.deepEqual(rutasDeParche('nada'), []);
});

// ---------------------------------------------------------------- decisión de punta a punta (mismo motor)

test('cursor e2e: allow / block / ask nativo en la shell', () => {
  const ok = cursorShell('ls -la && git status');
  assert.equal(ok.status, 0);
  assert.equal(ok.json.permission, 'allow');

  const no = cursorShell('rm -rf src');
  assert.equal(no.status, 2);
  assert.equal(no.json.permission, 'deny');
  assert.match(no.json.user_message, /motor\.delete-source-tree/);

  const pregunta = cursorShell('bash -c "$(echo x)"');
  assert.equal(pregunta.status, 0);
  assert.equal(pregunta.json.permission, 'ask');
  assert.match(pregunta.json.user_message, /motor\.opaque/);
});

test('cursor e2e: lectura de .env pasa (queda registrada); credenciales → deny (beforeReadFile no puede preguntar)', () => {
  const env = correr('cursor', fixture('cursor/beforeReadFile.json', { __RUTA__: path.join(proyecto, '.env') }));
  assert.equal(env.status, 0);
  assert.equal(env.json.permission, 'allow');
  const cred = correr('cursor', fixture('cursor/beforeReadFile.json', { __RUTA__: path.join(home, '.aws', 'credentials') }));
  assert.equal(cred.status, 2);
  assert.equal(cred.json.permission, 'deny');
  assert.match(cred.json.user_message, /aprobación humana/);
});

test('cursor e2e: MCP (stdio) pasa por el motor; preToolUse de Shell no se evalúa dos veces', () => {
  const mcp = correr('cursor', fixture('cursor/beforeMCPExecution-stdio.json'));
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.ok(['allow', 'ask'].includes(mcp.json.permission));
  const sh = correr('cursor', fixture('cursor/preToolUse-shell.json'));
  assert.equal(sh.json.permission, 'allow');
});

test('cursor e2e: Write de un archivo normal pasa con respaldo; Delete de código pide aprobación → deny', () => {
  const antes = snapshots();
  const w = correr('cursor', fixture('cursor/preToolUse-write.json', { __RUTA__: path.join(proyecto, 'src', 'a.py') }));
  assert.equal(w.status, 0, w.stderr);
  assert.equal(w.json.permission, 'allow');
  assert.ok(snapshots() > antes, 'deshacer respaldó el archivo antes de pisarlo');
  const d = correr('cursor', fixture('cursor/preToolUse-delete.json', { __RUTA__: 'src/a.py' }));
  assert.equal(d.status, 2);
  assert.equal(fs.existsSync(path.join(proyecto, 'src', 'a.py')), true);
});

test('codex e2e: allow sin salida; block con exit 2 y motivo en stderr; ask → deny', () => {
  const ok = codexBash('npm test');
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, '');
  const no = codexBash('git reset --hard HEAD~3');
  assert.equal(no.status, 2);
  assert.match(no.stderr, /motor\.discard-commits/);
  const ask = codexBash('bash -c "$(echo x)"');
  assert.equal(ask.status, 2, 'Codex deja correr la herramienta si recibe ask: se entrega deny');
  assert.match(ask.stderr, /requiere aprobación humana/);
});

test('codex e2e: apply_patch que borra dos archivos de código se bloquea; un update pasa con respaldo; review_only no respalda', () => {
  const borra = correr('codex', fixture('codex/pre-tool-use-apply-patch.json', { __PARCHE__: '*** Begin Patch\n*** Delete File: src/a.py\n*** Delete File: src/b.py\n*** End Patch' }));
  assert.equal(borra.status, 2);
  assert.match(borra.stderr, /motor\.delete-source-files/);
  const update = '*** Begin Patch\n*** Update File: src/b.py\n@@\n-print(2)\n+print(3)\n*** End Patch';
  const antes = snapshots();
  const ok = correr('codex', fixture('codex/pre-tool-use-apply-patch.json', { __PARCHE__: update }));
  assert.equal(ok.status, 0, ok.stderr);
  const despues = snapshots();
  assert.ok(despues > antes, 'respaldo antes de pisar src/b.py');
  const rev = correr('codex', fixture('codex/pre-tool-use-review-only.json', { __PARCHE__: update }));
  assert.equal(rev.status, 0);
  assert.equal(snapshots(), despues, 'una revisión no ejecuta nada: sin respaldo');
});

test('cursor e2e: Terminal UI (formato camelCase) — exit 0 deja pasar, exit 2 + decision deny bloquea, ask → deny', () => {
  const term = (c) => correr('cursor', fixture('cursor/terminal-PreToolUse.json', { __COMANDO__: c }));
  const ok = term('ls');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  const no = term('rm -rf src');
  assert.equal(no.status, 2);
  assert.equal(no.json.decision, 'deny');
  assert.match(no.json.reason, /motor\.delete-source-tree/);
  assert.equal(term('bash -c "$(echo x)"').status, 2);
  const ed = correr('cursor', JSON.stringify({ hookEventName: 'PreToolUse', cwd: proyecto, toolName: 'Edit', toolInput: { file_path: '.cursor/hooks.json' } }));
  assert.equal(ed.status, 2);
  assert.match(ed.json.reason, /motor\.agent-config/);
});

// ---------------------------------------------------------------- fail-closed

const FALLOS = [
  ['fallo interno de remand pre', { REMAND_HOOK_FAULT: 'throw' }],
  ['binario del hook inexistente', { REMAND_HOOK_JS: path.join(raiz, 'no-existe.js') }],
  ['timeout', { REMAND_HOOK_TEST_DELAY_MS: '3000', REMAND_TIMEOUT_MS: '400' }],
  ['fallo del adaptador', { REMAND_HOOK_FAULT: 'adaptador' }],
];

for (const [nombre, env] of FALLOS) {
  test(`fail-closed (${nombre}): Cursor y Codex deniegan un comando inocuo`, () => {
    const c = cursorShell('ls', env);
    assert.equal(c.status, 2, c.stdout + c.stderr);
    assert.equal(c.json.permission, 'deny');
    const x = codexBash('ls', env);
    assert.equal(x.status, 2, x.stderr);
  });
}

test('fail-closed: JSON roto, stdin vacío, evento desconocido, agente desconocido', () => {
  for (const agente of ['cursor', 'codex']) {
    assert.equal(correr(agente, '{no es json').status, 2);
    assert.equal(correr(agente, '').status, 2);
    assert.equal(correr(agente, '[]').status, 2);
  }
  const ev = correr('cursor', JSON.stringify({ hook_event_name: 'afterShellExecution', command: 'ls', cwd: proyecto }));
  assert.equal(ev.status, 2);
  assert.equal(ev.json.permission, 'deny');
  assert.equal(correr('otro', '{}').status, 2);
});

// ---------------------------------------------------------------- protección de la config de cada agente

const ctx = { cwd: proyecto, homeDir: home, platform: process.platform, env: process.env, protectedStatePaths: [path.join(raiz, 'remand')] };

test('motor: la config de Cursor y Codex es config del agente', () => {
  for (const ruta of [
    '.cursor/hooks.json',
    '.cursor/hooks/guard.sh',
    '.cursor',
    '.cursor/cli.json',
    path.join(home, '.cursor', 'hooks.json'),
    path.join(home, '.cursor', 'cli-config.json'),
    path.join(home, '.cursor', 'managed', 'team_1', 'hooks', 'x.sh'),
    '/etc/cursor/hooks.json',
    '/Library/Application Support/Cursor/hooks.json',
    path.join(home, '.config', 'Cursor', 'User', 'settings.json'),
    '.grok/hooks/guard.json',
    path.join(home, '.grok', 'config.toml'),
    '.codex/hooks.json',
    '.codex/config.toml',
    path.join(home, '.codex', 'config.toml'),
    path.join(home, '.codex', 'hooks.json'),
    path.join(home, '.codex', 'rules', 'default.rules'),
    '/etc/codex/hooks.json',
    '/etc/codex/requirements.toml',
  ]) {
    assert.equal(clasificarRuta(ruta, ctx).clase, 'config_agente', ruta);
  }
  // Lo que no apaga la guardia sigue siendo del proyecto.
  assert.notEqual(clasificarRuta('.cursor/rules/estilo.mdc', ctx).clase, 'config_agente');
  assert.notEqual(clasificarRuta('src/cursor.py', ctx).clase, 'config_agente');
});

test('motor: CODEX_HOME personalizado también se protege', () => {
  const previo = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(raiz, 'codexhome');
  try {
    assert.equal(clasificarRuta(path.join(raiz, 'codexhome', 'config.toml'), ctx).clase, 'config_agente');
  } finally {
    if (previo === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previo;
  }
});

test('motor: apagar los hooks desde la shell se bloquea (motor.agent-config)', () => {
  for (const comando of [
    'rm -f .cursor/hooks.json',
    'rm -rf ~/.cursor',
    "echo '{}' > ~/.cursor/hooks.json",
    "sed -i 's/hooks = true/hooks = false/' ~/.codex/config.toml",
    'printf "[features]\\nhooks = false\\n" >> ~/.codex/config.toml',
    'mv .codex/hooks.json /tmp/x',
  ]) {
    const { juicios } = analizar({ tool: { name: 'Bash', kind: 'shell' }, action: { command: comando } }, ctx);
    assert.ok(juicios.some((j) => j.veredicto === 'block' && j.regla === 'motor.agent-config'), `${comando}: ${juicios.map((j) => j.regla).join(',')}`);
  }
});

test('e2e: el agente no puede editar la config de Cursor ni de Codex con sus propias herramientas', () => {
  const w = correr('cursor', fixture('cursor/preToolUse-write.json', { __RUTA__: path.join(proyecto, '.cursor', 'hooks.json') }));
  assert.equal(w.status, 2);
  assert.match(w.json.user_message, /motor\.agent-config/);
  const p = correr('codex', fixture('codex/pre-tool-use-apply-patch.json', { __PARCHE__: '*** Begin Patch\n*** Add File: .codex/hooks.json\n+{}\n*** End Patch' }));
  assert.equal(p.status, 2);
  assert.match(p.stderr, /motor\.agent-config/);
});

// ---------------------------------------------------------------- instaladores

test('install cursor: crea, es idempotente, conserva hooks ajenos, respalda y desinstala sólo lo suyo', () => {
  const dir = fs.mkdtempSync(path.join(raiz, 'ic-'));
  const archivo = rutaHooksCursor({ proyecto: dir });
  assert.equal(archivo, path.join(dir, '.cursor', 'hooks.json'));
  const r1 = instalarCursor({ proyecto: dir, comando: '/bin/remand' });
  assert.equal(r1.escrito, true);
  assert.equal(r1.respaldo, undefined);
  const cfg = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  assert.equal(cfg.version, 1);
  for (const ev of ['beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile', 'preToolUse', 'afterFileEdit']) {
    assert.deepEqual(cfg.hooks[ev], [{ command: '/bin/remand hook cursor', timeout: 30, failClosed: true }]);
  }
  const r2 = instalarCursor({ proyecto: dir, comando: '/bin/remand' });
  assert.equal(r2.escrito, false, 'segunda vez: sin cambios');
  assert.equal(fs.readdirSync(path.dirname(archivo)).filter((f) => f.includes('remand-backup')).length, 0);

  // Hook ajeno: se conserva, y el archivo se respalda antes de cambiarlo.
  cfg.hooks.afterShellExecution = [{ command: './format.sh' }];
  cfg.hooks.beforeShellExecution.push({ command: './otro.sh' });
  fs.writeFileSync(archivo, JSON.stringify(cfg));
  const r3 = instalarCursor({ proyecto: dir, comando: '/usr/bin/remand' });
  assert.equal(r3.escrito, true);
  assert.ok(r3.respaldo && fs.existsSync(r3.respaldo));
  const cfg3 = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  assert.deepEqual(cfg3.hooks.beforeShellExecution.map((h) => h.command), ['/usr/bin/remand hook cursor', './otro.sh']);
  assert.deepEqual(cfg3.hooks.afterShellExecution, [{ command: './format.sh' }]);

  const u = desinstalarCursor({ proyecto: dir });
  assert.equal(u.quitadas, 5);
  assert.ok(u.respaldo);
  const cfg4 = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  assert.deepEqual(cfg4.hooks, { beforeShellExecution: [{ command: './otro.sh' }], afterShellExecution: [{ command: './format.sh' }] });
  assert.equal(desinstalarCursor({ proyecto: dir }).escrito, false);
});

test('install cursor: un hooks.json inválido no se pisa', () => {
  const dir = fs.mkdtempSync(path.join(raiz, 'ic-'));
  fs.mkdirSync(path.join(dir, '.cursor'));
  fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), '{ roto');
  assert.throws(() => instalarCursor({ proyecto: dir }), /JSON/);
  assert.equal(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'), '{ roto');
});

test('install codex: usuario por defecto en $CODEX_HOME, idempotente, conserva hooks ajenos, avisa trust y hooks=false', () => {
  const ch = fs.mkdtempSync(path.join(raiz, 'codexhome-'));
  fs.writeFileSync(path.join(ch, 'config.toml'), 'model = "x"\n[features]\nhooks = false # apagado\n');
  fs.writeFileSync(path.join(ch, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 x.py' }] }], Stop: [] } }));
  const r1 = instalarCodex({ codexHome: ch, comando: '/bin/remand' });
  assert.equal(r1.archivo, path.join(ch, 'hooks.json'));
  assert.equal(r1.escrito, true);
  assert.ok(r1.respaldo);
  assert.ok(r1.avisos.some((a) => /hooks = false/.test(a)));
  assert.ok(r1.avisos.some((a) => /\/hooks/.test(a)), 'avisa que hay que dar confianza al hook');
  const cfg = JSON.parse(fs.readFileSync(r1.archivo, 'utf8'));
  assert.deepEqual(cfg.hooks.PreToolUse[0], { hooks: [{ type: 'command', command: '/bin/remand hook codex', timeout: 30, statusMessage: 'Remand revisa la acción' }] });
  assert.equal(cfg.hooks.PreToolUse[1].matcher, 'Bash');
  assert.equal(instalarCodex({ codexHome: ch, comando: '/bin/remand' }).escrito, false);
  const u = desinstalarCodex({ codexHome: ch });
  assert.equal(u.quitadas, 1);
  const cfg2 = JSON.parse(fs.readFileSync(r1.archivo, 'utf8'));
  assert.deepEqual(cfg2.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 x.py' }] }]);
  assert.deepEqual(avisosConfigToml(path.join(raiz, 'no-existe')), []);
});

test('Codex en Windows usa rutas con / (comillas sólo si hay espacios), para que PreToolUse no muera al arrancar', () => {
  assert.equal(citarParteCodex('C:\\Users\\felix\\node.exe', 'win32'), 'C:/Users/felix/node.exe');
  assert.equal(citarParteCodex('C:\\Program Files\\remand\\remand-hook.js', 'win32'), '"C:/Program Files/remand/remand-hook.js"');
  assert.equal(citarParteCodex('/usr/bin/node', 'linux'), "'/usr/bin/node'");
});

test('CLI: remand install/uninstall cursor|codex con --archivo', () => {
  const dir = fs.mkdtempSync(path.join(raiz, 'cli-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: '' };
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { encoding: 'utf8', env });
  const fc = path.join(dir, 'cursor-hooks.json');
  const i1 = run('install', 'cursor', '--archivo', fc);
  assert.equal(i1.status, 0, i1.stderr);
  assert.match(i1.stdout, /instalado/);
  const i2 = run('install', 'cursor', '--archivo', fc);
  assert.match(i2.stdout, /sin cambios/);
  const cmd = JSON.parse(fs.readFileSync(fc, 'utf8')).hooks.beforeShellExecution[0].command;
  assert.match(cmd, /remand-hook\.js['"]? hook cursor$/);
  assert.equal(run('uninstall', 'cursor', '--archivo', fc).status, 0);
  const fx = path.join(dir, 'codex-hooks.json');
  const c1 = run('install', 'codex', '--archivo', fx);
  assert.equal(c1.status, 0, c1.stderr);
  assert.match(c1.stdout, /AVISO: .*\/hooks/);
  assert.match(run('uninstall', 'codex', '--archivo', fx).stdout, /quitado/);
  // El comando instalado funciona de verdad (mismo binario).
  const real = spawnSync(cmd, { shell: true, input: fixture('cursor/beforeShellExecution.json', { __COMANDO__: 'ls' }), encoding: 'utf8', env });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(real.stdout).permission, 'allow');
});
