// Bloque 3 — audit trail: truncar el WAL y borrar/rollback del high-water mark no
// puede pasar desapercibido. La cadena de hashes por entrada ya existe y detecta
// ediciones; el ancla firmada del servidor (server-anchor.json) detecta truncamiento
// por debajo de su seq cuando está presente. Este test cierra el hueco local:
// borrar local-head.json (aunque el WAL quede truncado a 0) y el reset de la cadena
// en el siguiente append.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendAudit,
  prepareAuditLayout,
  readAuditAnchor,
  readLocalHead,
  verifyAuditFile,
} from '../../packages/hook-claude/build/audit.js';

function entorno(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remandHome = path.join(root, 'remand');
  const env = {
    remandHome,
    auditPath: path.join(remandHome, 'audit', 'wal.jsonl'),
    localHeadPath: path.join(remandHome, 'audit', 'local-head.json'),
    auditAnchorPath: path.join(remandHome, 'audit', 'server-anchor.json'),
    cursorPath: path.join(remandHome, 'audit', 'flush-cursor.json'),
    installationIdPath: path.join(remandHome, 'installation-id'),
    auditMaxEntries: 0,
    auditMaxBytes: 0,
    platform: process.platform,
    strict: false,
  };
  prepareAuditLayout(env);
  return { root, env };
}

function entrada(env, n) {
  return {
    event: 'decision',
    tool: 'Bash',
    toolUseId: `t${n}`,
    agent: 'test',
    cwd: env.remandHome,
    actionDigest: `sha256:${n}`,
    decision: 'ALLOW',
    effect: 'allow',
  };
}

function verificar(env) {
  return verifyAuditFile(env.auditPath, readAuditAnchor(env), readLocalHead(env));
}

test('truncar el WAL a 0 y borrar el high-water mark se detecta (antes pasaba desapercibido)', (t) => {
  const { env } = entorno(t);
  for (let i = 0; i < 5; i++) appendAudit(entrada(env, i), env);
  assert.equal(readLocalHead(env).seq, 5);
  // ataque: truncar el WAL y borrar su high-water mark
  fs.writeFileSync(env.auditPath, '');
  fs.rmSync(env.localHeadPath);
  const verif = verificar(env);
  assert.equal(verif.ok, false, `debe detectarse: ${JSON.stringify(verif.errors)}`);
  assert.ok(verif.errors.some((e) => e.includes('local-head-missing')), verif.errors.join(' | '));
});

test('el siguiente append tras truncar + borrar el HWM falla cerrado (no reinicia la cadena en génesis)', (t) => {
  const { env } = entorno(t);
  for (let i = 0; i < 5; i++) appendAudit(entrada(env, i), env);
  fs.writeFileSync(env.auditPath, '');
  fs.rmSync(env.localHeadPath);
  assert.throws(() => appendAudit(entrada(env, 'nuevo'), env), /local-head-missing/);
});

test('guarda: alterar una entrada del WAL sigue detectándose (hash mismatch)', (t) => {
  const { env } = entorno(t);
  for (let i = 0; i < 3; i++) appendAudit(entrada(env, i), env);
  const lineas = fs.readFileSync(env.auditPath, 'utf8').trim().split('\n');
  const primera = JSON.parse(lineas[0]);
  primera.decision = 'TAMPERED';
  lineas[0] = JSON.stringify(primera);
  fs.writeFileSync(env.auditPath, `${lineas.join('\n')}\n`);
  const verif = verificar(env);
  assert.equal(verif.ok, false);
  assert.ok(verif.errors.some((e) => e.includes('hash mismatch')), verif.errors.join(' | '));
});

test('guarda: truncar el final conservando el high-water mark se detecta', (t) => {
  const { env } = entorno(t);
  for (let i = 0; i < 5; i++) appendAudit(entrada(env, i), env);
  const lineas = fs.readFileSync(env.auditPath, 'utf8').trim().split('\n');
  fs.writeFileSync(env.auditPath, `${lineas.slice(0, 3).join('\n')}\n`);
  const verif = verificar(env);
  assert.equal(verif.ok, false);
  assert.ok(verif.errors.some((e) => e.includes('does not match local high-water mark')), verif.errors.join(' | '));
});

test('guarda: un WAL sano verifica bien y el genesis local-head exige WAL vacío', (t) => {
  const { env } = entorno(t);
  const genesis = verifyAuditFile(env.auditPath, readAuditAnchor(env), readLocalHead(env));
  assert.equal(genesis.ok, true, genesis.errors.join(' | '));
  for (let i = 0; i < 3; i++) appendAudit(entrada(env, i), env);
  const sano = verificar(env);
  assert.equal(sano.ok, true, sano.errors.join(' | '));
  assert.equal(sano.entries, 3);
});
