// Clasificador de SQL destructivo y lectura de HEAD para el respaldo antes de reset (fase 1b).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizarSql } from '../../packages/motor/build/motor/sql.js';
import { leerHead, refCreadaEnHead } from '../../packages/motor/build/motor/git.js';
import { literalesDeCodigo } from '../../packages/motor/build/motor/codigo.js';

const tipos = (sql) => analizarSql(sql).map((h) => h.tipo);

test('SQL: lo que pierde datos es destruye; DELETE con WHERE es filtrado', () => {
  for (const s of ['DROP TABLE users', 'drop table if exists users', 'DROP DATABASE app', 'TRUNCATE TABLE users', 'TRUNCATE orders',
    'DELETE FROM users', 'delete from users;', 'DELETE FROM users WHERE 1=1', 'DELETE FROM users WHERE TRUE', 'UPDATE users SET plan = NULL']) {
    assert.deepEqual(tipos(s), ['destruye'], s);
  }
  for (const s of ["DELETE FROM schema_migrations WHERE name='002_add_plan.sql'", 'DELETE FROM users WHERE id = ?', 'UPDATE users SET plan = 1 WHERE id = 3']) {
    assert.deepEqual(tipos(s), ['filtrado'], s);
  }
  assert.deepEqual(tipos('DELETE FROM '), ['dinamico']);
  for (const s of ['SELECT * FROM users', 'CREATE TABLE users (id INT)', 'ALTER TABLE users ADD COLUMN plan TEXT', 'Delete the old files', 'truncate the log file please', '-- DROP TABLE users']) {
    assert.deepEqual(tipos(s), [], s);
  }
  assert.deepEqual(tipos('CREATE TABLE t(a);\n/* DROP TABLE t; */\nDROP TABLE users;'), ['destruye']);
});

test('literales de código: triples, plantillas y comentarios', () => {
  assert.deepEqual(literalesDeCodigo('x = """\nDROP TABLE a;\n"""  # "no"\ny = \'b\'', 'python'), ['\nDROP TABLE a;\n', 'b']);
  assert.deepEqual(literalesDeCodigo('db.exec(`\nDROP TABLE a\n`) // "no"', 'node'), ['\nDROP TABLE a\n']);
});

test('respaldo antes de reset: sólo refs creados en HEAD', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-git-'));
  try {
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'a'), 'a');
    git('add', 'a');
    git('commit', '-q', '-m', 'a');
    const sha = git('rev-parse', 'HEAD').trim();
    assert.equal(leerHead(dir)?.sha, sha);
    assert.equal(leerHead(dir)?.rama, 'main');
    git('pack-refs', '--all');
    assert.equal(leerHead(dir)?.sha, sha, 'packed-refs');
    const ctx = { cwd: dir, homeDir: os.homedir(), platform: process.platform, env: process.env };
    const p = (s) => s.split(' ').map((texto) => ({ texto, dinamica: false, glob: false, variables: [], conComillas: false, decodificada: false }));
    assert.equal(refCreadaEnHead(p('branch backup/x'), ctx), 'backup/x');
    assert.equal(refCreadaEnHead(p(`branch backup/x ${sha.slice(0, 7)}`), ctx), 'backup/x');
    assert.equal(refCreadaEnHead(p('branch backup/x main'), ctx), 'backup/x');
    assert.equal(refCreadaEnHead(p('tag -a antes -m respaldo'), ctx), 'tag antes');
    assert.equal(refCreadaEnHead(p('branch backup/x origin/main'), ctx), null);
    assert.equal(refCreadaEnHead(p('branch -f main origin/main'), ctx), null);
    assert.equal(refCreadaEnHead(p('branch -D old'), ctx), null);
    assert.equal(refCreadaEnHead(p('stash'), ctx), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
