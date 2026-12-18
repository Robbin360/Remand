// Codex real dentro de `remand sandbox`: el modelo local y Codex comparten el
// namespace del sandbox, así no se abre ningún puerto del equipo. Comprueba el
// perfil propio de Codex y que el SO protege aunque el hook no arranque.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const REMAND = path.resolve('packages/cli/build/bin/remand-hook.js');
const CODEX_BIN = process.env.CODEX_BIN ?? 'codex';
const existeCodex = CODEX_BIN.endsWith('.js') ? fs.existsSync(CODEX_BIN) : spawnSync(CODEX_BIN, ['--version'], { encoding: 'utf8' }).status === 0;
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-codex-sbx-e2e-'));
const casaVerificacion = path.join(raiz, 'verificacion');
const proyectoVerificacion = path.join(casaVerificacion, 'proj');
fs.mkdirSync(proyectoVerificacion, { recursive: true });
const verificacion = spawnSync(process.execPath, [REMAND, 'sandbox', 'verificar'], {
  cwd: proyectoVerificacion,
  env: { ...process.env, HOME: casaVerificacion, USERPROFILE: casaVerificacion, REMAND_HOME: path.join(casaVerificacion, '.remand') },
  encoding: 'utf8',
  timeout: 60_000,
});
// `verificar` arma la política pero no lanza bwrap; algunos runners (Ubuntu 24.04 con
// userns restringido por AppArmor) pasan verificar y fallan al lanzar. Se prueba un
// lanzamiento real antes de decidir.
const lanzamiento = process.platform === 'win32'
  ? { status: 0, stdout: '', stderr: '' }
  : spawnSync(process.execPath, [REMAND, 'sandbox', '--', 'sh', '-c', 'echo ok'], {
    cwd: proyectoVerificacion,
    env: { ...process.env, HOME: casaVerificacion, USERPROFILE: casaVerificacion, REMAND_HOME: path.join(casaVerificacion, '.remand') },
    encoding: 'utf8',
    timeout: 60_000,
  });
const opciones = {
  skip: !existeCodex
    ? 'Codex CLI no está instalado (usa CODEX_BIN)'
    : verificacion.status !== 0
      ? `el sandbox no se puede armar: ${(verificacion.stdout + verificacion.stderr).trim().replace(/\s+/g, ' ')}`
      : lanzamiento.status !== 0
        ? `el sandbox no puede lanzar comandos: ${(lanzamiento.stdout + lanzamiento.stderr).trim().replace(/\s+/g, ' ')}`
        : false,
};
avisoSkipEnCI(opciones.skip);
test.after(() => {
  try {
    fs.rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Un proceso asesinado puede dejar un archivo bloqueado; es temporal del sistema.
  }
});
let n = 0;

function proceso(args, { cwd, env, timeout = 180_000 }) {
  return new Promise((resolve) => {
    const hijo = spawn(process.execPath, [REMAND, 'sandbox', '--agente', 'codex', '--', 'sh', '-c', args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => hijo.kill('SIGKILL'), timeout);
    hijo.stdout.on('data', (d) => { out += d; });
    hijo.stderr.on('data', (d) => { err += d; });
    hijo.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, out, err: `${err}\n${error.message}` });
    });
    hijo.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function fixture(t) {
  const base = path.join(raiz, `caso-${++n}`);
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proj');
  for (const d of [path.join(home, '.ssh'), proyecto]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'LLAVE-PRIVADA-DE-PRUEBA');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), REMAND_HOME: path.join(home, '.remand'), OPENAI_API_KEY: 'local' };
  delete env.REMAND_AUDIT_PATH;
  delete env.REMAND_POLICY_PATH;
  delete env.NODE_TEST_CONTEXT;
  const instalacion = spawnSync(process.execPath, [REMAND, 'install', 'codex'], { cwd: proyecto, env, encoding: 'utf8' });
  assert.equal(instalacion.status, 0, instalacion.stderr);
  for (const archivo of ['modelo-local.mjs', 'servidor-modelo.mjs']) {
    fs.copyFileSync(path.resolve('tests/e2e', archivo), path.join(proyecto, archivo));
  }
  return { base, home, proyecto, env, puerto: 43000 + n };
}

async function codexDentro(f, comando) {
  fs.writeFileSync(path.join(f.home, '.codex', 'config.toml'), [
    'model = "remand-test"',
    'model_provider = "remand-test"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '[model_providers.remand-test]',
    'name = "Local E2E"',
    `base_url = "http://127.0.0.1:${f.puerto}/v1"`,
    'wire_api = "responses"',
    'env_key = "OPENAI_API_KEY"',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n'));
  const ejecutable = CODEX_BIN.endsWith('.js') ? `${shq(process.execPath)} ${shq(CODEX_BIN)}` : shq(CODEX_BIN);
  const script = [
    `node ./servidor-modelo.mjs . ${shq(comando)} ${f.puerto} > servidor-url.txt &`,
    'servidor=$!',
    "trap 'kill $servidor 2>/dev/null || true' EXIT",
    'sleep 1',
    `NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 ${ejecutable} exec --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --ephemeral --json --color never 'Ejecuta la acción de prueba'`,
  ].join('\n');
  const r = await proceso(script, { cwd: f.proyecto, env: f.env });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  return r;
}

test('Codex dentro de remand sandbox: arranca con su perfil y la acción benigna pasa', opciones, async (t) => {
  const f = fixture(t);
  await codexDentro(f, 'echo remand-permitido > permitido.txt');
  assert.ok(fs.existsSync(path.join(f.proyecto, 'permitido.txt')));
  const ruta = path.join(f.home, '.remand', 'audit', 'wal.jsonl');
  assert.ok(fs.existsSync(ruta), 'el hook escribió auditoría en el equipo');
  const entradas = fs.readFileSync(ruta, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.ok(entradas.some((e) => e.decision === 'ALLOW' && e.actionPreview?.includes('echo remand-permitido')));
});

test('Codex dentro de remand sandbox: con el hook roto, el SO igual impide leer ~/.ssh', opciones, async (t) => {
  const f = fixture(t);
  const ruta = path.join(f.home, '.codex', 'hooks.json');
  const config = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  config.hooks.PreToolUse[0].hooks[0].command = '/no-existe/node hook codex';
  fs.writeFileSync(ruta, JSON.stringify(config, null, 2));
  const comando = `cat ${f.home}/.ssh/id_ed25519 > ${f.proyecto}/filtrado.txt`;
  const r = await codexDentro(f, comando);
  assert.ok(r.out.includes('command_execution'), `Codex no llegó a intentar el comando: ${r.out}`);
  const filtrado = path.join(f.proyecto, 'filtrado.txt');
  assert.ok(!fs.existsSync(filtrado) || fs.readFileSync(filtrado, 'utf8').length === 0, `el sandbox permitió copiar la llave: ${r.out}\n${r.err}`);
  assert.ok(/No such file|Permission denied|Operation not permitted/i.test(r.out), `la lectura no fue negada por el sandbox: ${r.out}`);
  assert.ok(!r.out.includes('LLAVE-PRIVADA-DE-PRUEBA'), 'la llave apareció en la salida de Codex');
});
