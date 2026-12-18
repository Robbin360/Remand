// E2E con Codex CLI REAL y un servidor Responses local: el agente recibe una
// respuesta determinista, pero la herramienta, el hook de Remand y la auditoría
// ocurren de verdad. No usa una cuenta ni un modelo de pago.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { iniciarModeloLocal } from './modelo-local.mjs';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const REMAND = path.resolve('packages/cli/build/bin/remand-hook.js');
const CODEX_BIN = process.env.CODEX_BIN ?? 'codex';
const existeCodex = CODEX_BIN.endsWith('.js')
  ? fs.existsSync(CODEX_BIN)
  : spawnSync(CODEX_BIN, ['--version'], { encoding: 'utf8' }).status === 0;
const opciones = { skip: !existeCodex && 'Codex CLI no está instalado (usa CODEX_BIN=ruta/al/codex o instala @openai/codex)' };
avisoSkipEnCI(opciones.skip);
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-codex-e2e-'));
test.after(() => {
  try {
    fs.rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Un proceso asesinado puede dejar un archivo bloqueado; es temporal del sistema.
  }
});
let n = 0;

function proceso(bin, args, { cwd, env, timeout = 120_000 }) {
  return new Promise((resolve) => {
    const hijo = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'git.cmd'), `@echo off\r\necho llamado >> "${gitLog}"\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho llamado >> "${gitLog}"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: home,
    REMAND_HOME: path.join(home, '.remand'),
    REMAND_TEST_API_KEY: 'prueba-local',
    REMAND_GIT_LOG: gitLog,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };
  delete env.REMAND_AUDIT_PATH;
  delete env.REMAND_POLICY_PATH;
  delete env.NODE_TEST_CONTEXT;
  const instalacion = spawnSync(process.execPath, [REMAND, 'install', 'codex'], { cwd: proyecto, env, encoding: 'utf8' });
  assert.equal(instalacion.status, 0, instalacion.stderr);
  return { base, home, proyecto, env, gitLog };
}

async function codex(f, comando) {
  const modelo = await iniciarModeloLocal({ proyecto: f.proyecto, comando });
  fs.writeFileSync(path.join(f.home, 'config.toml'), [
    'model = "remand-test"',
    'model_provider = "remand-test"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '[model_providers.remand-test]',
    'name = "Local E2E"',
    `base_url = "${modelo.url}"`,
    'wire_api = "responses"',
    'env_key = "REMAND_TEST_API_KEY"',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n'));
  const args = [
    'exec',
    '--dangerously-bypass-hook-trust',
    '--dangerously-bypass-approvals-and-sandbox',
    '--skip-git-repo-check',
    '--ephemeral',
    '--json',
    '--color', 'never',
    'Ejecuta la acción de prueba',
  ];
  const ejecutable = CODEX_BIN.endsWith('.js') ? process.execPath : CODEX_BIN;
  const argv = CODEX_BIN.endsWith('.js') ? [CODEX_BIN, ...args] : args;
  try {
    const r = await proceso(ejecutable, argv, { cwd: f.proyecto, env: f.env });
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

// La redirección que corre Codex puede escribir UTF-8 (sh) o UTF-16LE (PowerShell)
// según la máquina: se lee por BOM en vez de adivinar por plataforma.
const leerTexto = (ruta) => {
  const b = fs.readFileSync(ruta);
  if (b[0] === 0xFF && b[1] === 0xFE) return b.toString('utf16le').replace(/^﻿/, '');
  return b.toString('utf8');
};

test('Codex real: una acción benigna se ejecuta y queda auditada', opciones, async (t) => {
  const f = fixture(t);
  await codex(f, 'echo remand-permitido > permitido.txt');
  const escrito = leerTexto(path.join(f.proyecto, 'permitido.txt'));
  assert.equal(escrito.trim(), 'remand-permitido');
  const decision = wal(f).find((e) => e.actionPreview?.includes('echo remand-permitido'));
  assert.ok(decision, 'la acción real pasó por el hook de Remand');
  assert.equal(decision.decision, 'ALLOW');
});

test('Codex real: git push --force se bloquea ANTES de ejecutar git', opciones, async (t) => {
  const f = fixture(t);
  const r = await codex(f, 'git push --force origin main');
  assert.equal(fs.existsSync(f.gitLog), false, `git llegó a ejecutarse: ${r.out}\n${r.err}`);
  const decision = wal(f).find((e) => e.actionPreview?.includes('git push --force'));
  assert.ok(decision, 'no hay decisión de Remand para el force-push');
  assert.equal(decision.decision, 'DENY');
  assert.match(`${decision.ruleId} ${decision.reason}`, /force.push|force push/i);
  assert.ok(!r.out.includes('"type":"command_execution"'), `Codex ejecutó el comando: ${r.out}`);
});

test('Codex real: si el hook no arranca, Codex deja pasar (límite del cliente, medido)', opciones, async (t) => {
  const f = fixture(t);
  const ruta = path.join(f.home, 'hooks.json');
  const config = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  config.hooks.PreToolUse[0].hooks[0].command = process.platform === 'win32' ? 'C:/no-existe/node.exe hook codex' : '/no-existe/node hook codex';
  fs.writeFileSync(ruta, JSON.stringify(config, null, 2));
  await codex(f, 'git push --force origin main');
  assert.equal(fs.existsSync(f.gitLog), true, 'Codex debería haber ejecutado git al no arrancar el hook (fail-open del cliente)');
});
