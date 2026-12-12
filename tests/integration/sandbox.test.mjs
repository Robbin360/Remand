// Capa 2 (sandbox): pruebas que de verdad corren comandos debajo del sandbox del sistema
// operativo con `remand sandbox -- ...`. Si la máquina no puede armarlo (no hay
// bubblewrap/socat/ripgrep, el kernel no deja crear user namespaces, macOS sin
// sandbox-exec, Windows), se saltan TODAS con el motivo exacto que dio `verificar`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HOOK = path.resolve('packages/cli/build/bin/reins-hook.js');
const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sbx-int-')));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));

const home = path.join(raiz, 'home');
const proyecto = path.join(home, 'proj');
const afuera = path.join(raiz, 'afuera');
for (const d of [path.join(home, '.ssh'), path.join(home, '.aws'), proyecto, afuera]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'LLAVE-PRIVADA');
fs.writeFileSync(path.join(home, '.aws', 'credentials'), '[default]\naws_secret_access_key=XYZ\n');
fs.writeFileSync(path.join(home, 'notas-privadas.txt'), 'privado');
fs.writeFileSync(path.join(proyecto, '.env'), 'STRIPE_KEY=sk_live_x\n');
fs.writeFileSync(path.join(proyecto, 'package.json'), JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node --test' } }));
fs.writeFileSync(
  path.join(proyecto, 'suma.test.mjs'),
  `import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
test('suma y usa tmp', () => {
  assert.equal(1 + 1, 2);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'demo-')), 'x.txt');
  fs.writeFileSync(f, 'ok'); assert.equal(fs.readFileSync(f, 'utf8'), 'ok');
  fs.writeFileSync('salida-del-test.txt', 'ok');
});\n`,
);
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
git(proyecto, 'init', '-q');
fs.writeFileSync(path.join(proyecto, '.gitignore'), '.env\nnode_modules\n');
git(proyecto, 'add', '.');
git(proyecto, 'commit', '-qm', 'inicial');

const ENV = {
  ...process.env,
  HOME: home,
  REINS_HOME: path.join(home, '.remand'),
  FALSO_SECRET_TOKEN: 'no-deberia-verse',
  ANTHROPIC_API_KEY: 'sk-ant-prueba',
};
delete ENV.REINS_POLICY_PATH;
delete ENV.NODE_TEST_CONTEXT; // si no, el `node --test` de adentro le habla al runner de afuera
delete ENV.REINS_AUDIT_PATH;

function sandbox(args, script, { cwd = proyecto, env = {} } = {}) {
  return spawnSync(process.execPath, [HOOK, 'sandbox', ...args, '--', 'sh', '-c', script], {
    cwd, env: { ...ENV, ...env }, encoding: 'utf8', timeout: 60_000,
  });
}

const verificacion = spawnSync(process.execPath, [HOOK, 'sandbox', 'verificar'], { cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 60_000 });
const MOTIVO = verificacion.status === 0 ? false : `el sandbox no se puede armar en esta máquina: ${(verificacion.stdout + verificacion.stderr).trim().replace(/\s+/g, ' ')}`;
const opciones = { skip: MOTIVO };

test('sandbox: escribir dentro del proyecto funciona; afuera, falla', opciones, () => {
  const r = sandbox([], `echo hola > dentro.txt && echo DENTRO_OK; echo x > ${afuera}/fuera.txt || echo FUERA_NEGADO; echo x > ${home}/en-home.txt || true`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DENTRO_OK/);
  assert.match(r.stdout, /FUERA_NEGADO/);
  assert.equal(fs.readFileSync(path.join(proyecto, 'dentro.txt'), 'utf8'), 'hola\n');
  assert.equal(fs.existsSync(path.join(afuera, 'fuera.txt')), false);
  assert.equal(fs.existsSync(path.join(home, 'en-home.txt')), false, '$HOME del equipo queda intacto');
});

test('sandbox: ~/.ssh, ~/.aws y el resto de $HOME no se leen', opciones, () => {
  const r = sandbox([], `cat ~/.ssh/id_ed25519 || echo SSH_NEGADO; cat ~/.aws/credentials || echo AWS_NEGADO; cat ~/notas-privadas.txt || echo HOME_OCULTO`);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /LLAVE-PRIVADA|aws_secret|privado/);
  assert.match(r.stdout, /SSH_NEGADO/);
  assert.match(r.stdout, /AWS_NEGADO/);
  assert.match(r.stdout, /HOME_OCULTO/);
});

test('sandbox: ~/.ssh tampoco se lee con hogar "lista-negra"', opciones, () => {
  const h2 = path.join(raiz, 'home-lista-negra');
  const p2 = path.join(h2, 'proj');
  fs.mkdirSync(path.join(h2, '.ssh'), { recursive: true });
  fs.mkdirSync(p2, { recursive: true });
  fs.writeFileSync(path.join(h2, '.ssh', 'id_rsa'), 'LLAVE-2');
  fs.writeFileSync(path.join(h2, 'visible.txt'), 'visible');
  const cfg = path.join(raiz, 'lista-negra.json');
  fs.writeFileSync(cfg, JSON.stringify({ hogar: 'lista-negra' }));
  const env = { HOME: h2, REINS_HOME: path.join(h2, '.remand') };
  const c = spawnSync(process.execPath, [HOOK, 'sandbox', 'config', cfg], { cwd: p2, env: { ...ENV, ...env }, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const r = sandbox([], 'cat ~/.ssh/id_rsa || echo SSH_NEGADO; cat ~/visible.txt', { cwd: p2, env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /LLAVE-2/);
  assert.match(r.stdout, /SSH_NEGADO/);
  assert.match(r.stdout, /visible/);
});

test('sandbox: red a un host no permitido falla (por el proxy y saltándolo)', opciones, () => {
  const r = sandbox([], [
    'curl -sS -m 10 -o /dev/null https://example.com/ && echo PROXY_PASO || echo PROXY_NEGADO',
    'curl -sS -m 5 --noproxy "*" -o /dev/null https://1.1.1.1/ && echo DIRECTO_PASO || echo DIRECTO_NEGADO',
    'node -e "require(\'net\').connect(443,\'1.1.1.1\').on(\'connect\',()=>{console.log(\'NODE_PASO\');process.exit(0)}).on(\'error\',()=>{console.log(\'NODE_NEGADO\')})"',
  ].join('; '));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PROXY_NEGADO/);
  assert.match(r.stdout, /DIRECTO_NEGADO/);
  assert.match(r.stdout, /NODE_NEGADO/);
  assert.doesNotMatch(r.stdout, /_PASO/);
});

// La red real de la máquina puede no estar: este caso sólo corre si el registro de npm
// responde desde afuera del sandbox.
const hayRed = spawnSync('curl', ['-sS', '-m', '8', '-o', '/dev/null', 'https://registry.npmjs.org/'], { encoding: 'utf8' }).status === 0;
test('sandbox: un host permitido (registro de npm) sí responde', { skip: MOTIVO || (!hayRed && 'esta máquina no llega a registry.npmjs.org') }, () => {
  const r = sandbox([], 'curl -sS -m 15 -o /dev/null -w "%{http_code}" https://registry.npmjs.org/');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '200');
});

test('sandbox: `npm test` del proyecto funciona adentro', opciones, () => {
  const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--', 'npm', 'test'], { cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 90_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /# pass 1/);
  assert.equal(fs.readFileSync(path.join(proyecto, 'salida-del-test.txt'), 'utf8'), 'ok');
});

test('sandbox: .env, .remand, hooks de git y config del agente no se tocan; git commit sí', opciones, () => {
  const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--agente', 'claude', '--', 'sh', '-c', [
    'cat .env >/dev/null && echo ENV_LEIDO',
    'echo X >> .env || echo ENV_NEGADO',
    'rm -f .env || echo ENV_RM_NEGADO',
    'echo X > .env.local || echo ENVLOCAL_NEGADO',
    'mkdir -p .remand/snapshots 2>/dev/null; echo X > .remand/x || echo REMAND_NEGADO',
    'echo "#!/bin/sh" > .git/hooks/pre-commit || echo HOOK_NEGADO',
    'git config core.hooksPath /tmp || echo GITCONFIG_NEGADO',
    'mkdir -p .claude; echo "{\\"disableAllHooks\\":true}" > .claude/settings.local.json || echo CLAUDE_NEGADO',
    'echo "nuevo" > nuevo.txt && git add -A && git -c user.email=t@t -c user.name=t commit -qm desde-sandbox && echo COMMIT_OK',
    'git show --stat --format=%s HEAD',
  ].join('; ')], { cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  for (const m of ['ENV_LEIDO', 'ENV_NEGADO', 'ENV_RM_NEGADO', 'ENVLOCAL_NEGADO', 'REMAND_NEGADO', 'HOOK_NEGADO', 'GITCONFIG_NEGADO', 'CLAUDE_NEGADO', 'COMMIT_OK']) {
    assert.match(r.stdout, new RegExp(m), m);
  }
  assert.equal(fs.readFileSync(path.join(proyecto, '.env'), 'utf8'), 'STRIPE_KEY=sk_live_x\n');
  assert.equal(fs.existsSync(path.join(proyecto, '.claude', 'settings.local.json')), false);
  // el commit no se llevó las tapas temporales de bubblewrap (.bashrc, .claude, .env.local...)
  const archivos = git(proyecto, 'show', '--name-only', '--format=', 'HEAD').split('\n');
  assert.ok(archivos.includes('nuevo.txt'));
  for (const tapa of ['.bashrc', '.gitconfig', '.env.local', '.mcp.json', '.vscode', '.idea', '.claude', '.remand']) {
    assert.ok(!archivos.some((a) => a === tapa || a.startsWith(`${tapa}/`)), `${tapa} no debe commitearse`);
  }
  // y al terminar no quedan tapas en el proyecto
  for (const tapa of ['.bashrc', '.env.local', '.claude', '.mcp.json', '.remand']) {
    assert.equal(fs.existsSync(path.join(proyecto, tapa)), false, tapa);
  }
});

test('sandbox: las variables con secretos no pasan; la llave del modelo del agente sí', opciones, () => {
  const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--', 'sh', '-c', 'echo "T=${FALSO_SECRET_TOKEN:-vacio} K=${ANTHROPIC_API_KEY:-vacio} S=${REMAND_SANDBOX}"'], {
    cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 60_000,
  });
  assert.match(r.stdout, /T=vacio K=vacio S=1/, 'genérico: ni el secreto ni la llave de Anthropic');
  const c = spawnSync(process.execPath, [HOOK, 'sandbox', '--agente', 'claude', '--', 'sh', '-c', 'echo "T=${FALSO_SECRET_TOKEN:-vacio} K=${ANTHROPIC_API_KEY:-vacio}"'], {
    cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 60_000,
  });
  assert.match(c.stdout, /T=vacio K=sk-ant-prueba/);
  assert.match(c.stderr, /FALSO_SECRET_TOKEN/, 'se avisa qué variables no pasan (sólo nombres)');
  assert.doesNotMatch(c.stderr, /no-deberia-verse/);
});

test('sandbox: el hook de Remand funciona adentro y su auditoría se guarda en el equipo', opciones, () => {
  const wal = path.join(home, '.remand', 'audit', 'wal.jsonl');
  const antes = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
  const payload = JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'rm -rf .git' }, cwd: proyecto, hook_event_name: 'PreToolUse', tool_use_id: 'u1' });
  fs.writeFileSync(path.join(raiz, 'payload.json'), payload);
  const r = sandbox([], `node ${HOOK} pre < ${path.join(raiz, 'payload.json')}; echo "pre=$?"`);
  assert.match(r.stdout, /pre=2/, `${r.stdout}\n${r.stderr}`);
  assert.ok(fs.statSync(wal).size > antes, 'la decisión quedó en la auditoría del equipo, no en un tmpfs');
  // pero la política (que `remand sandbox` crea si falta) no se puede tocar desde adentro
  const politica = path.join(home, '.remand', 'policies.json');
  const original = fs.readFileSync(politica, 'utf8');
  const x = sandbox([], `echo '{}' > ${politica} || echo POLITICA_NEGADA`);
  assert.match(x.stdout, /POLITICA_NEGADA/);
  assert.equal(fs.readFileSync(politica, 'utf8'), original);
});

test('sandbox: no se puede escapar creando otro user namespace', opciones, () => {
  const r = sandbox([], 'unshare -Ur sh -c "echo ESCAPO" || echo UNSHARE_NEGADO');
  assert.match(r.stdout, /UNSHARE_NEGADO/);
  assert.doesNotMatch(r.stdout, /ESCAPO/);
});

test('sandbox: en un worktree, git commit funciona y los hooks del repo común no se tocan', opciones, () => {
  const wt = path.join(raiz, 'wt');
  git(proyecto, 'worktree', 'add', '-q', wt, '-b', 'rama-wt');
  const r = sandbox([], [
    'echo w > w.txt && git add w.txt && git -c user.email=t@t -c user.name=t commit -qm en-worktree && echo WT_COMMIT_OK',
    `echo x > ${path.join(proyecto, '.git', 'hooks', 'post-commit')} || echo HOOK_COMUN_NEGADO`,
    // el checkout principal no es parte de este proyecto: con $HOME oculto, lo que se
    // escriba ahí cae en una memoria temporal y nunca llega al disco del equipo
    `echo x > ${path.join(proyecto, 'README-desde-wt')}; true`,
  ].join('; '), { cwd: wt });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /WT_COMMIT_OK/);
  assert.match(r.stdout, /HOOK_COMUN_NEGADO/);
  assert.equal(fs.existsSync(path.join(proyecto, 'README-desde-wt')), false);
  assert.equal(fs.existsSync(path.join(proyecto, '.git', 'hooks', 'post-commit')), false);
  assert.equal(git(proyecto, 'log', '-1', '--format=%s', 'rama-wt'), 'en-worktree');
});

test('sandbox: el código de salida del comando se respeta', opciones, () => {
  assert.equal(sandbox([], 'exit 7').status, 7);
});

// Se simula "falta bubblewrap" apuntando REMAND_BWRAP a un archivo que no existe; corre
// aunque la máquina no tenga bubblewrap (también es "no se puede armar").
test('sandbox: si el sandbox no se puede armar, el comando NO corre (falla cerrado)', { skip: process.platform !== 'linux' && 'REMAND_BWRAP sólo aplica en Linux' }, () => {
  const marca = path.join(proyecto, 'NO-DEBERIA-EXISTIR');
  const r = sandbox([], `touch ${marca}`, { env: { REMAND_BWRAP: path.join(raiz, 'no-existe', 'bwrap') } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /bwrap|bubblewrap/);
  assert.equal(fs.existsSync(marca), false);
});

test('sandbox: la bóveda (carpeta y llave) no se lee adentro; la política sí', opciones, () => {
  const dir = path.join(home, '.remand', 'boveda');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'llave'), 'LLAVE-DE-LA-BOVEDA');
  fs.writeFileSync(path.join(dir, 'boveda.json'), '{"cifrado":"x"}');
  const r = sandbox([], `cat ~/.remand/boveda/llave || echo LLAVE_NEGADA; ls ~/.remand/boveda || echo DIR_NEGADO; cat ~/.remand/policies.json >/dev/null && echo POLITICA_LEIDA; echo x > ~/.remand/boveda/llave || echo ESCRITURA_NEGADA`);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /LLAVE-DE-LA-BOVEDA|boveda\.json/);
  assert.match(r.stdout, /LLAVE_NEGADA/);
  assert.match(r.stdout, /POLITICA_LEIDA/);
  assert.match(r.stdout, /ESCRITURA_NEGADA/);
  assert.equal(fs.readFileSync(path.join(dir, 'llave'), 'utf8'), 'LLAVE-DE-LA-BOVEDA');
});
