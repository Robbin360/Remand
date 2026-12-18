// remand init / doctor / estado / uninstall sobre un HOME y repos temporales:
// idempotencia, respaldo de config existente, detección de agentes y diagnóstico.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const aqui = path.dirname(fileURLToPath(import.meta.url));
const raiz = path.resolve(aqui, '..', '..');
const BIN = path.join(raiz, 'packages', 'cli', 'build', 'bin', 'remand-hook.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8')).version;

/** Directorio de Git en Windows: los tests de hooks necesitan git y sh en PATH. */
const GIT_DIRS = (() => {
  if (process.platform !== 'win32') return [];
  const found = spawnSync('where', ['git'], { encoding: 'utf8' });
  const first = (found.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!first) return [];
  const dir = path.dirname(first);
  return [dir, path.resolve(dir, '..', 'bin'), path.resolve(dir, '..', 'usr', 'bin')];
})();

function fixture(t, { agentes = ['claude'], git = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-init-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const proyecto = path.join(base, 'proyecto');
  for (const d of [home, bin, proyecto]) fs.mkdirSync(d, { recursive: true });
  for (const a of agentes) {
    if (process.platform === 'win32') {
      // En Windows un archivo sin extensión no es ejecutable: los agentes
      // reales llegan como claude.cmd o claude.exe.
      fs.writeFileSync(path.join(bin, `${a}.cmd`), '@exit /b 0\r\n');
    } else {
      fs.writeFileSync(path.join(bin, a), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
  }
  const systemDirs = process.platform === 'win32'
    ? [
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'),
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'Wbem'),
        ...GIT_DIRS,
      ]
    : ['/usr/local/bin', '/usr/bin', '/bin'];
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: [bin, path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    TMPDIR: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Prueba', GIT_AUTHOR_EMAIL: 'p@example.com', GIT_COMMITTER_NAME: 'Prueba', GIT_COMMITTER_EMAIL: 'p@example.com',
  };
  if (process.platform === 'win32') {
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows',
      ComSpec: process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    });
  }
  if (git) {
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: proyecto, env });
    fs.writeFileSync(path.join(proyecto, 'README.md'), 'hola\n');
    spawnSync('git', ['add', '.'], { cwd: proyecto, env });
    spawnSync('git', ['commit', '-qm', 'inicio'], { cwd: proyecto, env });
  }
  const remand = (args, opciones = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: opciones.cwd ?? proyecto, env: { ...env, ...opciones.env }, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { base, home, bin, proyecto, env, remand };
}

const leer = (p) => fs.readFileSync(p, 'utf8');
const respaldos = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes('.remand-respaldo-')) : []);

test('--version dice remand <versión de package.json> y todos los paquetes están en esa versión', (t) => {
  const f = fixture(t, { agentes: [], git: false });
  const r = f.remand(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), `remand ${VERSION}`);
  assert.equal(VERSION, '0.6.0');
  for (const p of fs.readdirSync(path.join(raiz, 'packages'))) {
    const pkg = JSON.parse(leer(path.join(raiz, 'packages', p, 'package.json')));
    assert.equal(pkg.version, VERSION, p);
    for (const [dep, v] of Object.entries(pkg.dependencies ?? {})) if (dep.startsWith('@remand/')) assert.equal(v, VERSION, `${p} -> ${dep}`);
  }
});

test('init instala Claude Code, política y git-guard; la segunda vez no cambia nada', (t) => {
  const f = fixture(t);
  const uno = f.remand(['init']);
  assert.equal(uno.code, 0, uno.out + uno.err);
  assert.match(uno.out, /Agentes detectados: Claude Code/);
  const settings = path.join(f.proyecto, '.claude', 'settings.local.json');
  const s = JSON.parse(leer(settings));
  const pre = s.hooks.PreToolUse[0].hooks[0];
  assert.match(pre.command, /remand-hook\.js['"]? pre --client claude-code$/);
  assert.equal(pre.onFailure, 'block');
  assert.equal(s.hooks.PostToolUse.length, 1);
  assert.ok(fs.existsSync(path.join(f.home, '.remand', 'policies.json')));
  assert.ok(fs.existsSync(path.join(f.home, '.remand', 'audit', 'wal.jsonl')));
  const prePush = path.join(f.proyecto, '.git', 'hooks', 'pre-push');
  assert.match(leer(prePush), /# remand-git-guard: pre-push/);
  assert.match(leer(path.join(f.proyecto, '.git', 'info', 'exclude')), /\/\.claude\/settings\.local\.json/);
  assert.equal(JSON.parse(leer(path.join(f.proyecto, '.remand', 'git-guard.json'))).ramasProtegidas.includes('main'), true);

  const antes = { settings: leer(settings), prePush: leer(prePush), preCommit: leer(path.join(f.proyecto, '.git', 'hooks', 'pre-commit')), exclude: leer(path.join(f.proyecto, '.git', 'info', 'exclude')) };
  const dos = f.remand(['init']);
  assert.equal(dos.code, 0, dos.out + dos.err);
  assert.match(dos.out, /no cambié nada/);
  assert.equal(leer(settings), antes.settings);
  assert.equal(leer(prePush), antes.prePush);
  assert.equal(leer(path.join(f.proyecto, '.git', 'hooks', 'pre-commit')), antes.preCommit);
  assert.equal(leer(path.join(f.proyecto, '.git', 'info', 'exclude')), antes.exclude);
  assert.deepEqual(respaldos(path.join(f.proyecto, '.claude')), []);
});

test('init respalda la config existente, conserva lo ajeno y no repite el respaldo', (t) => {
  const f = fixture(t);
  const settings = path.join(f.proyecto, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const original = { permissions: { allow: ['Bash(npm test)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mi-linter' }] }] } };
  fs.writeFileSync(settings, JSON.stringify(original, null, 2));
  const r = f.remand(['init']);
  assert.equal(r.code, 0, r.out + r.err);
  const copias = respaldos(path.dirname(settings));
  assert.equal(copias.length, 1);
  assert.deepEqual(JSON.parse(leer(path.join(path.dirname(settings), copias[0]))), original);
  const s = JSON.parse(leer(settings));
  assert.deepEqual(s.permissions, original.permissions);
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.ok(s.hooks.PreToolUse.some((e) => e.hooks[0].command === 'mi-linter'));
  f.remand(['init']);
  assert.equal(respaldos(path.dirname(settings)).length, 1);
});

test('init encadena un hook de git existente y uninstall lo devuelve intacto', (t) => {
  const f = fixture(t);
  const hook = path.join(f.proyecto, '.git', 'hooks', 'pre-commit');
  const propio = '#!/bin/sh\necho "lint propio" >&2\n';
  fs.writeFileSync(hook, propio, { mode: 0o755 });
  assert.equal(f.remand(['init']).code, 0);
  assert.equal(leer(hook + '.remand-previo'), propio);
  assert.match(leer(hook), /remand-git-guard/);
  fs.writeFileSync(path.join(f.proyecto, 'b.txt'), 'b\n');
  spawnSync('git', ['add', 'b.txt'], { cwd: f.proyecto, env: f.env });
  const c = spawnSync('git', ['commit', '-qm', 'b'], { cwd: f.proyecto, env: f.env, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stderr, /lint propio/);

  const u = f.remand(['uninstall']);
  assert.equal(u.code, 0, u.out + u.err);
  assert.equal(leer(hook), propio);
  assert.ok(!fs.existsSync(hook + '.remand-previo'));
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.git', 'hooks', 'pre-push')));
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.claude', 'settings.local.json')), 'el settings que creó init se borra si quedó vacío');
  const u2 = f.remand(['uninstall']);
  assert.equal(u2.code, 0);
  assert.match(u2.out, /No encontré nada/);
  assert.equal(leer(hook), propio);
});

test('doctor: 0 después de init, 1 sin instalar o con el hook roto; estado siempre 0', (t) => {
  const f = fixture(t);
  const sin = f.remand(['doctor']);
  assert.equal(sin.code, 1);
  assert.match(sin.out, /Claude Code está .* sin hook de Remand/);
  assert.equal(f.remand(['estado']).code, 0);

  assert.equal(f.remand(['init']).code, 0);
  const ok = f.remand(['doctor']);
  assert.equal(ok.code, 0, ok.out + ok.err);
  for (const esperado of [/✓ hook instalado/, /✓ falla cerrado: onFailure: block/, /✓ el hook responde: 'git status' pasa/, /✓ el hook bloquea: 'rm -rf \/' bloqueado/, /✓ almacén escribible/, /✓ pre-push/, /✓ pre-commit/, /sandbox\n  [✓!·] disponible: /, /· bóveda: sin iniciar/, /✓ política/]) {
    assert.match(ok.out, esperado);
  }
  const json = JSON.parse(f.remand(['doctor', '--json']).out);
  assert.ok(json.chequeos.length > 8);
  assert.equal(json.chequeos.filter((c) => c.estado === 'fallo').length, 0);

  // Hook apuntando a un binario que ya no existe.
  const settings = path.join(f.proyecto, '.claude', 'settings.local.json');
  const rotoPath = path.join(f.base, 'no-existe', 'remand.js');
  const config = JSON.parse(leer(settings));
  const reemplazar = (v) => {
    if (Array.isArray(v)) v.forEach(reemplazar);
    else if (v && typeof v === 'object') {
      if (typeof v.command === 'string') v.command = v.command.replaceAll(BIN, rotoPath);
      Object.values(v).forEach(reemplazar);
    }
  };
  reemplazar(config);
  fs.writeFileSync(settings, JSON.stringify(config, null, 2));
  const roto = f.remand(['doctor']);
  assert.equal(roto.code, 1);
  assert.match(roto.out, /no-existe[\\/]remand\.js, que no existe/);

  // git-guard borrado a mano.
  assert.equal(f.remand(['init']).code, 0);
  fs.rmSync(path.join(f.proyecto, '.git', 'hooks', 'pre-push'));
  const sinGuard = f.remand(['doctor']);
  assert.equal(sinGuard.code, 1);
  assert.match(sinGuard.out, /✗ pre-push/);
});

test('OpenCode: plugin global idempotente; uninstall lo deja salvo con --todo', (t) => {
  const f = fixture(t, { agentes: ['opencode'] });
  const r = f.remand(['init']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /Agentes detectados: OpenCode/);
  const plugin = path.join(f.home, '.config', 'opencode', 'plugins', 'remand.js');
  const texto = leer(plugin);
  assert.ok(texto.includes(JSON.stringify(BIN)), 'el plugin apunta al hook');
  assert.ok(!texto.includes('__REMAND_HOOK_JS__'));
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.claude')), 'sin Claude Code no se toca .claude');
  assert.equal(f.remand(['init']).code, 0);
  assert.equal(leer(plugin), texto);
  assert.deepEqual(respaldos(path.dirname(plugin)), []);
  const d = f.remand(['doctor']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /hook OpenCode\n {2}✓ plugin instalado/);
  const u = f.remand(['uninstall']);
  assert.match(u.out, /el plugin global sigue/);
  assert.ok(fs.existsSync(plugin));
  f.remand(['uninstall', '--todo']);
  assert.ok(!fs.existsSync(plugin));
});

test('Cursor y Codex detectados: init instala sus hooks, doctor los prueba, uninstall los quita; --solo fuerza uno', (t) => {
  const f = fixture(t, { agentes: ['cursor-agent', 'codex'] });
  const r = f.remand(['init']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /Cursor: hooks beforeShellExecution.*failClosed.*\.cursor[\\/]hooks\.json/);
  assert.match(r.out, /Codex: hook PreToolUse en ~[\\/]\.codex[\\/]hooks\.json/);
  assert.match(r.out, /\/hooks/, 'avisa que Codex pide aprobar el hook');
  const cursor = JSON.parse(leer(path.join(f.proyecto, '.cursor', 'hooks.json')));
  assert.match(cursor.hooks.beforeShellExecution[0].command, /hook cursor$/);
  assert.equal(cursor.hooks.beforeShellExecution[0].failClosed, true);
  const codex = JSON.parse(leer(path.join(f.home, '.codex', 'hooks.json')));
  assert.match(codex.hooks.PreToolUse[0].hooks[0].command, /hook codex$/);
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.claude')));
  // idempotente
  const otra = f.remand(['init']);
  assert.match(otra.out, /Cursor: ya estaba instalado/);
  // doctor prueba el hook en vivo para los dos
  const d = f.remand(['doctor']);
  assert.equal(d.code, 0, d.out + d.err);
  assert.match(d.out, /hook Cursor\n  ✓ hook instalado/);
  assert.match(d.out, /hook Codex.*el hook bloquea/s);
  // el adaptador responde de verdad con el comando que quedó escrito
  const ev = spawnSync(cursor.hooks.beforeShellExecution[0].command, {
    shell: true,
    input: JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'rm -rf src', cwd: f.proyecto, workspace_roots: [f.proyecto] }),
    encoding: 'utf8', cwd: f.proyecto, env: f.env,
  });
  assert.match(ev.stdout, /"permission":\s*"deny"/, ev.stdout + ev.stderr);
  const solo = f.remand(['init', '--solo', 'claude']);
  assert.equal(solo.code, 0);
  assert.ok(fs.existsSync(path.join(f.proyecto, '.claude', 'settings.local.json')));
  assert.equal(f.remand(['init', '--solo', 'vscode']).code, 1);
  // uninstall: el de proyecto (Cursor) se va; el global de Codex sólo con --todo
  const u = f.remand(['uninstall']);
  assert.equal(u.code, 0, u.out + u.err);
  assert.ok(!comandos(path.join(f.proyecto, '.cursor', 'hooks.json')).some((c) => /hook cursor/.test(c)));
  assert.ok(comandos(path.join(f.home, '.codex', 'hooks.json')).some((c) => /hook codex/.test(c)));
  f.remand(['uninstall', '--todo']);
  assert.ok(!comandos(path.join(f.home, '.codex', 'hooks.json')).some((c) => /hook codex/.test(c)));
});

function comandos(archivo) {
  if (!fs.existsSync(archivo)) return [];
  const salida = [];
  const visitar = (v) => {
    if (Array.isArray(v)) v.forEach(visitar);
    else if (v && typeof v === 'object') {
      if (typeof v.command === 'string') salida.push(v.command);
      Object.values(v).forEach(visitar);
    }
  };
  visitar(JSON.parse(leer(archivo)));
  return salida;
}

test('--usuario instala Claude Code en ~/.claude/settings.json; uninstall sin --todo no lo toca', (t) => {
  const f = fixture(t);
  const init = f.remand(['init', '--usuario', '--sin-git']);
  assert.equal(init.code, 0, init.out + init.err);
  const usuario = path.join(f.home, '.claude', 'settings.json');
  assert.equal(JSON.parse(leer(usuario)).hooks.PreToolUse.length, 1);
  assert.ok(!fs.existsSync(path.join(f.proyecto, '.git', 'hooks', 'pre-push')), '--sin-git');
  assert.equal(f.remand(['doctor']).code, 0);
  const u = f.remand(['uninstall']);
  assert.match(u.out, /sigue el hook global/);
  assert.equal(JSON.parse(leer(usuario)).hooks.PreToolUse.length, 1);
  f.remand(['uninstall', '--todo']);
  assert.ok(!fs.existsSync(usuario) || JSON.parse(leer(usuario)).hooks.PreToolUse.length === 0);
});

test('fuera de un repo git: init funciona y omite git-guard', (t) => {
  const f = fixture(t, { git: false });
  const r = f.remand(['init']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /no es un repo git; se omite/);
  const d = f.remand(['doctor']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /el proyecto no es un repo git/);
});

test('install/uninstall --settings siguen como en 0.5.x', (t) => {
  const f = fixture(t, { agentes: [], git: false });
  const s = path.join(f.base, 'otro', 'settings.json');
  assert.equal(f.remand(['install', '--settings', s]).code, 0);
  assert.equal(JSON.parse(leer(s)).hooks.PreToolUse.length, 1);
  const u = f.remand(['uninstall', '--settings', s]);
  assert.equal(u.code, 0);
  assert.match(u.out, /PreToolUse removed=1/);
});

test('doctor revisa la bóveda de verdad: sin iniciar, .env con valores, archivo cifrado que abre, permisos', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.proyecto, '.env'), 'STRIPE_SECRET_KEY=sk_' + 'live_51HxQxQxQxQxQxQxQxQxQxQxQx\nPORT=3000\n');
  assert.equal(f.remand(['init']).code, 0);
  assert.match(f.remand(['estado']).out, /bóveda +no instalado, con avisos/);
  let d = f.remand(['doctor']);
  assert.match(d.out, /bóveda[\s\S]*sin iniciar[\s\S]*remand boveda iniciar/);
  assert.match(d.out, /\.env \(1\) tienen valores en texto plano/);
  const i = f.remand(['boveda', 'iniciar', '--backend', 'archivo']);
  assert.equal(i.code, 0, i.out + i.err);
  d = f.remand(['doctor']);
  assert.equal(d.code, 0, d.out + d.err);
  assert.match(d.out, /✓ almacén: archivo cifrado \(AES-256-GCM\).*se abre bien, 0 secreto/);
  assert.doesNotMatch(d.out, /bóveda: no instalada en esta versión/);
  if (process.platform !== 'win32') {
    const llave = path.join(f.home, '.remand', 'boveda', 'llave');
    fs.chmodSync(llave, 0o644);
    d = f.remand(['doctor']);
    assert.equal(d.code, 1);
    assert.match(d.out, /legible por otros usuarios/);
  }
});

test('doctor arma el sandbox de verdad cuando hay bubblewrap/socat/rg (si no, avisa sin fallar)', (t) => {
  const f = fixture(t);
  assert.equal(f.remand(['init']).code, 0);
  const extra = (process.env.PATH ?? '').split(path.delimiter).filter((d) => ['bwrap', 'socat', 'rg'].some((p) => fs.existsSync(path.join(d, p))));
  const d = f.remand(['doctor'], { env: { PATH: [...extra, f.env.PATH].join(path.delimiter) } });
  assert.equal(d.code, 0, d.out + d.err);
  if (process.platform === 'linux' && ['bwrap', 'socat', 'rg'].every((p) => extra.some((dir) => fs.existsSync(path.join(dir, p))))) {
    assert.match(d.out, /sandbox\n  (✓ disponible: se arma de verdad|! disponible: no se puede armar)/);
  } else {
    assert.match(d.out, /sandbox\n  [✓!·] disponible: /);
  }
});
