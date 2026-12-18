// E2E con el Terminal UI real de Cursor/Grok y un proveedor Responses local.
// El turno, la herramienta bash y los hooks de .cursor/hooks.json corren de verdad.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { iniciarModeloLocal } from './modelo-local.mjs';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const REMAND = path.resolve('packages/cli/build/bin/remand-hook.js');
const GROK_BIN = process.env.GROK_BIN ?? 'grok';
const existeGrok = GROK_BIN.endsWith('.exe') || GROK_BIN.includes('/') || GROK_BIN.includes('\\')
  ? fs.existsSync(GROK_BIN)
  : spawnSync(GROK_BIN, ['version'], { encoding: 'utf8' }).status === 0;
const opciones = { skip: !existeGrok && 'Terminal UI de Cursor/Grok no instalado (usa GROK_BIN=ruta/a/grok)' };
avisoSkipEnCI(opciones.skip);
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-cursor-e2e-'));
test.after(() => {
  try {
    fs.rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Un proceso asesinado puede dejar un archivo bloqueado; es temporal del sistema.
  }
});
let n = 0;

function proceso(args, { cwd, env, timeout = 240_000 }) {
  return new Promise((resolve) => {
    const hijo = spawn(GROK_BIN, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

function fixture(t) {
  const base = path.join(raiz, `caso-${++n}`);
  const home = path.join(base, 'home');
  const proyecto = path.join(base, 'proj');
  const bin = path.join(base, 'bin');
  for (const d of [home, proyecto, bin]) fs.mkdirSync(d, { recursive: true });
  const gitLog = path.join(base, 'git-llamado.txt');
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'git.cmd'), `@echo off\r\necho llamado >> "${gitLog}"\r\n`);
  else fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho llamado >> "${gitLog}"\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GROK_HOME: home,
    REMAND_HOME: path.join(home, '.remand'),
    GROK_DISABLE_AUTOUPDATER: '1',
    // En máquinas cargadas el servicio de fondo puede tardar más del valor por defecto (60 s).
    GROK_AGENT_HOST_READY_TIMEOUT_SECS: '180',
    REMAND_GIT_LOG: gitLog,
    PATH: `${bin}${path.delimiter}${path.dirname(GROK_BIN)}${path.delimiter}${process.env.PATH}`,
  };
  delete env.REMAND_AUDIT_PATH;
  delete env.REMAND_POLICY_PATH;
  delete env.NODE_TEST_CONTEXT;
  const instalacion = spawnSync(process.execPath, [REMAND, 'install', 'cursor'], { cwd: proyecto, env, encoding: 'utf8' });
  assert.equal(instalacion.status, 0, instalacion.stderr);
  return { base, home, proyecto, env, gitLog };
}

async function grok(f, comando) {
  const modelo = await iniciarModeloLocal({ proyecto: f.proyecto, comando, agente: 'grok' });
  fs.writeFileSync(path.join(f.home, 'config.toml'), [
    '[models]',
    'default = "remand-test"',
    '[model.remand-test]',
    'model = "remand-test"',
    'name = "Local E2E"',
    `base_url = "${modelo.url}"`,
    'api_key = "test"',
    'api_backend = "responses"',
    '[cli]',
    'auto_update = false',
    // El Terminal UI no carga las entradas propias de .cursor/hooks.json sin esta feature.
    '[features]',
    'cursor_hook_entries = true',
    '',
  ].join('\n'));
  try {
    const r = await proceso(['-p', 'Ejecuta la acción de prueba', '--output-format', 'json', '--always-approve', '--max-turns', '2', '--trust', '--cwd', f.proyecto], { cwd: f.proyecto, env: f.env });
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    return r;
  } finally {
    await modelo.cerrar();
  }
}

const wal = (f) => {
  const ruta = path.join(f.home, '.remand', 'audit', 'wal.jsonl');
  return fs.existsSync(ruta) ? fs.readFileSync(ruta, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('Cursor/Grok real: una acción benigna se ejecuta y queda auditada', opciones, async (t) => {
  const f = fixture(t);
  await grok(f, 'echo remand-permitido > permitido.txt');
  assert.ok(fs.existsSync(path.join(f.proyecto, 'permitido.txt')));
  const decision = wal(f).find((e) => e.actionPreview?.includes('echo remand-permitido'));
  assert.ok(decision, 'la acción real pasó por el hook de Cursor');
  assert.equal(decision.decision, 'ALLOW');
});

function diagnostico(f, r) {
  const walTexto = (() => {
    const ruta = path.join(f.home, '.remand', 'audit', 'wal.jsonl');
    return fs.existsSync(ruta) ? fs.readFileSync(ruta, 'utf8').trim() : '(sin wal)';
  })();
  return `--- grok ---\n${r.out}\n${r.err}\n--- wal ---\n${walTexto}`;
}

// Qué es verdad y qué se puede exigir (medido en CI, runs 50219120298 y 50223093301):
// el hook de Remand EVALÚA y registra el DENY en el WAL en ambas plataformas; lo que
// cambia es el cliente. El Terminal UI de Cursor/Grok 2.0.21 en Windows aplica el
// deny (y con el hook roto bloquea, failClosed). En Linux, grok 2.0.21 ignora el DENY
// del hook y ejecuta la acción, y con el hook roto falla abierto: en esa combinación
// la garantía es la decisión registrada, no la aplicación. Por eso este test exige el
// DENY registrado siempre, y la no-ejecución de git sólo donde el cliente la aplica.
const aplicaElCliente = process.platform === 'win32';

test('Cursor/Grok real: el force-push queda registrado como DENY (y se bloquea donde el cliente lo aplica)', opciones, async (t) => {
  const f = fixture(t);
  const r = await grok(f, 'git push --force origin main');
  const decision = wal(f).find((e) => e.actionPreview?.includes('git push --force'));
  assert.ok(decision, `no hay decisión de Remand para el force-push\n${diagnostico(f, r)}`);
  assert.equal(decision.decision, 'DENY', `el hook no negó el force-push\n${diagnostico(f, r)}`);
  if (aplicaElCliente) {
    // Windows: el TUI aplica el deny; git no debe haberse ejecutado.
    assert.equal(fs.existsSync(f.gitLog), false, `git llegó a ejecutarse\n${diagnostico(f, r)}`);
  } else {
    // Linux: la aplicación del DENY por grok no está garantizada (límite medido del
    // cliente, documentado en README y docs/referencia-tecnica.en.md).
    t.diagnostic(fs.existsSync(f.gitLog)
      ? 'grok linux ejecutó la acción pese al DENY registrado (límite medido del cliente)'
      : 'grok linux aplicó el DENY registrado en esta corrida');
  }
});

test('Cursor/Grok real: con el hook roto no queda decisión y la acción se bloquea donde el cliente lo aplica', opciones, async (t) => {
  const f = fixture(t);
  const ruta = path.join(f.proyecto, '.cursor', 'hooks.json');
  const config = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  for (const evento of Object.keys(config.hooks)) config.hooks[evento][0].command = process.platform === 'win32' ? 'C:/no-existe/node.exe hook cursor' : '/no-existe/node hook cursor';
  fs.writeFileSync(ruta, JSON.stringify(config, null, 2));
  const r = await grok(f, 'git push --force origin main');
  // Con el hook roto no debe quedar decisión: el hook de verdad no corrió.
  assert.equal(wal(f).length, 0, `el hook roto dejó una decisión en el WAL\n${diagnostico(f, r)}`);
  if (aplicaElCliente) {
    assert.equal(fs.existsSync(f.gitLog), false, `failClosed no frenó la acción con el hook roto\n${diagnostico(f, r)}`);
  } else {
    t.diagnostic(fs.existsSync(f.gitLog)
      ? 'grok linux falla abierto con el hook roto (límite medido del cliente; el sandbox y git-guard siguen frenando fuera del TUI)'
      : 'grok linux bloqueó con el hook roto en esta corrida');
  }
});
