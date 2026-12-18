import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizar } from '../../packages/motor/build/motor/index.js';
import {
  configDeshacer,
  crearRespaldo,
  dirAlmacen,
  LimiteExcedido,
  listarRespaldos,
  planificar,
  podar,
  raizProyecto,
  respaldarAntes,
  restaurarRespaldo,
  verificarRespaldo,
} from '../../packages/deshacer/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raizTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-deshacer-')));
test.after(() => fs.rmSync(raizTmp, { recursive: true, force: true }));
let n = 0;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** Proyecto nuevo (con repo git) y su contexto de motor. */
function proyecto({ conGit = true } = {}) {
  const base = path.join(raizTmp, `p${++n}`);
  const cwd = path.join(base, 'proj');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'notas.txt'), 'uno\n');
  fs.writeFileSync(path.join(cwd, 'docs', 'a.md'), '# a\n');
  fs.writeFileSync(path.join(cwd, 'docs', 'b.md'), '# b\n');
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const x = 1;\n');
  if (conGit) {
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'config', 'user.email', 't@t');
    git(cwd, 'config', 'user.name', 't');
    git(cwd, 'config', 'commit.gpgsign', 'false');
    // Determinista en Windows: sin conversión LF<->CRLF al restaurar desde git.
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'inicio');
  }
  const ctx = { cwd, homeDir: home, platform: process.platform, env: process.env, protectedStatePaths: [path.join(home, '.remand')] };
  return { base, cwd, home, ctx };
}

function juicios(p, comando, tool = 'Bash') {
  const kind = tool === 'Bash' ? 'shell' : tool === 'Read' ? 'file.read' : 'file.write';
  const envelope = { tool: { name: tool, kind }, action: kind === 'shell' ? { command: comando, cwd: p.cwd } : { path: comando, cwd: p.cwd } };
  return analizar(envelope, p.ctx).juicios;
}

function peor(js) {
  const orden = { allow: 1, log: 2, ask: 3, block: 4 };
  return js.reduce((a, b) => (orden[b.veredicto] > orden[a.veredicto] ? b : a));
}

const meta = (p, comando) => ({ comando, herramienta: 'Bash', agente: 'test', cliente: 'test', cwd: p.cwd });
const config = (extra = {}) => ({ ...configDeshacer({}), ...extra });
const rel = (p, plan) => plan.rutas.map((r) => path.relative(p.cwd, r.absoluta).split(path.sep).join('/')).sort();

// ---------------------------------------------------------------- plan

test('plan: qué se respalda por cada tipo de acción destructiva', () => {
  const p = proyecto();
  fs.writeFileSync(path.join(p.cwd, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(p.cwd, 'x.tmp'), 'x');
  fs.writeFileSync(path.join(p.cwd, 'y.tmp'), 'y');
  fs.writeFileSync(path.join(p.cwd, 'app.db'), 'SQLite format 3\0');
  fs.writeFileSync(path.join(p.cwd, 'app.db-wal'), 'wal');
  fs.mkdirSync(path.join(p.cwd, 'node_modules', 'x'), { recursive: true });

  const casos = [
    ['rm notas.txt', ['notas.txt']],
    ['rm -rf docs', ['docs']],
    ['rm -rf node_modules', []], // regenerable
    ['rm -f /tmp/algo.txt', []], // temporal
    ['echo hola > notas.txt', ['notas.txt']],
    ['echo hola >> notas.txt', []], // sólo agrega
    ['echo hola > nuevo.txt', []], // no existía
    ['mv notas.txt b.txt', ['b.txt', 'notas.txt']], // pisa b.txt
    ['mv notas.txt c.txt', []], // renombrar sin pisar nada
    ['mv notas.txt docs', []], // docs/notas.txt no existe
    ['cp notas.txt b.txt', ['b.txt']],
    ['sed -i s/uno/dos/ notas.txt', ['notas.txt']],
    ['truncate -s 0 notas.txt', ['notas.txt']],
    ['rm *.tmp', ['x.tmp', 'y.tmp']],
    ["sqlite3 app.db \"INSERT INTO t VALUES (1)\"", ['app.db', 'app.db-wal']],
    ["sqlite3 app.db \"SELECT * FROM t\"", []],
    ['ls -la', []],
    ['npm test', []],
  ];
  for (const [comando, esperado] of casos) {
    const plan = planificar(juicios(p, comando));
    assert.deepEqual(rel(p, plan), esperado.sort(), comando);
  }
  // Herramientas de archivo
  assert.deepEqual(rel(p, planificar(juicios(p, path.join(p.cwd, 'notas.txt'), 'Write'))), ['notas.txt']);
  assert.deepEqual(rel(p, planificar(juicios(p, path.join(p.cwd, 'src', 'app.ts'), 'Edit'))), ['src/app.ts']);
  assert.deepEqual(rel(p, planificar(juicios(p, path.join(p.cwd, 'nuevo.ts'), 'Write'))), []);
});

test('plan: git destructivo pide respaldo de git; lo dinámico queda sin cobertura', () => {
  const p = proyecto();
  const g = (c) => planificar(juicios(p, c)).git;
  assert.deepEqual(g('git reset --hard'), { alcance: 'trabajo', sinSeguimiento: false, opcional: false, motivo: 'git reset --hard' });
  assert.equal(g('git checkout -- .').alcance, 'trabajo');
  assert.equal(g('git restore src/app.ts').alcance, 'trabajo');
  assert.equal(g('git clean -fd').sinSeguimiento, true);
  assert.equal(g('git stash drop').alcance, 'trabajo');
  assert.equal(g('git branch -D vieja').alcance, 'refs');
  assert.equal(g('git status'), null);
  assert.equal(g('git commit -m x'), null);
  const dinamico = planificar(juicios(p, 'rm "$ARCHIVO"'));
  assert.equal(dinamico.rutas.length, 0);
  assert.equal(dinamico.sinCobertura.length, 1);
});

test('plan: lo que el motor bloquea no se respalda (no va a correr)', () => {
  const p = proyecto();
  fs.writeFileSync(path.join(p.cwd, 'app.db'), 'x');
  for (const c of ['rm app.db', 'rm -rf src', 'git reset --hard HEAD~3', 'rm -rf .git']) {
    const js = juicios(p, c);
    assert.equal(peor(js).veredicto, 'block', c);
    assert.equal(planificar(js).rutas.length, 0, c);
  }
});

test('raizProyecto canonicaliza symlinks/junctions para que el manifiesto muestre rutas relativas', (t) => {
  const p = proyecto();
  const enlace = path.join(p.base, 'enlace');
  try {
    fs.symlinkSync(p.cwd, enlace, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      t.skip(`sin permiso para enlaces: ${e.code}`);
      return;
    }
    throw e;
  }
  assert.equal(raizProyecto(enlace), fs.realpathSync.native(p.cwd));
});

// ---------------------------------------------------------------- archivos: ida y vuelta

test('respaldo y restauración: borrado de archivo y de carpeta (node_modules no se copia)', () => {
  const p = proyecto({ conGit: false });
  fs.mkdirSync(path.join(p.cwd, 'docs', 'node_modules', 'pesado'), { recursive: true });
  fs.writeFileSync(path.join(p.cwd, 'docs', 'node_modules', 'pesado', 'i.js'), 'x');
  // En Windows sin Developer Mode/admin los symlinks dan EPERM: probamos lo
  // que el sistema permita y sólo exigimos la restauración si se creó.
  let enlace = false;
  try {
    fs.symlinkSync('a.md', path.join(p.cwd, 'docs', 'enlace.md'));
    enlace = true;
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
  }
  fs.chmodSync(path.join(p.cwd, 'notas.txt'), 0o640);
  const r = respaldarAntes(juicios(p, 'rm notas.txt && rm -rf docs'), meta(p, 'rm'), config());
  assert.equal(r.estado, 'creado');
  const m = r.manifiesto;
  assert.deepEqual(m.archivos.map((a) => a.ruta).sort(), ['docs', 'notas.txt']);
  assert.deepEqual(m.archivos.find((a) => a.ruta === 'docs').omitidas, ['node_modules']);
  assert.match(m.archivos.find((a) => a.ruta === 'notas.txt').sha256, /^sha256:[0-9a-f]{64}$/);

  fs.rmSync(path.join(p.cwd, 'notas.txt'));
  fs.rmSync(path.join(p.cwd, 'docs'), { recursive: true });
  const res = restaurarRespaldo(p.cwd, m.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'uno\n');
  // NTFS no representa los bits de permiso POSIX: sólo el bit de escritura.
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(p.cwd, 'notas.txt')).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(path.join(p.cwd, 'docs', 'b.md'), 'utf8'), '# b\n');
  if (enlace) assert.equal(fs.readlinkSync(path.join(p.cwd, 'docs', 'enlace.md')), 'a.md');
  assert.ok(res.notas.some((x) => x.includes('node_modules')));
});

test('respaldo y restauración: sobrescritura (Write/Edit, >, sed -i) y mv sobre un archivo existente', () => {
  const p = proyecto({ conGit: false });
  fs.writeFileSync(path.join(p.cwd, 'b.txt'), 'bebe\n');
  const r1 = respaldarAntes(juicios(p, path.join(p.cwd, 'src', 'app.ts'), 'Write'), meta(p, 'Write'), config());
  fs.writeFileSync(path.join(p.cwd, 'src', 'app.ts'), 'roto');
  const r2 = respaldarAntes(juicios(p, 'mv notas.txt b.txt'), meta(p, 'mv'), config());
  fs.renameSync(path.join(p.cwd, 'notas.txt'), path.join(p.cwd, 'b.txt'));

  restaurarRespaldo(p.cwd, r2.manifiesto.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'b.txt'), 'utf8'), 'bebe\n');
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'uno\n');
  restaurarRespaldo(p.cwd, r1.manifiesto.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'src', 'app.ts'), 'utf8'), 'export const x = 1;\n');
});

test('respaldo y restauración: escritura sqlite sobre un .db local (con -wal)', () => {
  const p = proyecto({ conGit: false });
  const db = path.join(p.cwd, 'app.db');
  const original = Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0, 1, 2, 3, 255]);
  fs.writeFileSync(db, original);
  fs.writeFileSync(`${db}-wal`, 'wal');
  const js = juicios(p, 'sqlite3 app.db "UPDATE t SET a = 1 WHERE id = 2"');
  assert.equal(peor(js).veredicto, 'log');
  const r = respaldarAntes(js, meta(p, 'sqlite3'), config());
  assert.equal(r.estado, 'creado');
  fs.writeFileSync(db, 'otra cosa');
  fs.rmSync(`${db}-wal`);
  restaurarRespaldo(p.cwd, r.manifiesto.id, config());
  assert.deepEqual(fs.readFileSync(db), original);
  assert.equal(fs.readFileSync(`${db}-wal`, 'utf8'), 'wal');
});

test('restaurar respalda antes el estado actual (la restauración también se deshace)', () => {
  const p = proyecto({ conGit: false });
  const r = respaldarAntes(juicios(p, 'echo x > notas.txt'), meta(p, 'echo'), config());
  fs.writeFileSync(path.join(p.cwd, 'notas.txt'), 'trabajo nuevo\n');
  const res = restaurarRespaldo(p.cwd, r.manifiesto.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'uno\n');
  assert.ok(res.previo);
  restaurarRespaldo(p.cwd, res.previo.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'trabajo nuevo\n');
});

// ---------------------------------------------------------------- git: ida y vuelta

test('git reset --hard: se recuperan cambios staged y sin stage', () => {
  const p = proyecto();
  fs.writeFileSync(path.join(p.cwd, 'notas.txt'), 'staged\n');
  git(p.cwd, 'add', 'notas.txt');
  fs.writeFileSync(path.join(p.cwd, 'src', 'app.ts'), 'sin stage\n');
  const r = respaldarAntes(juicios(p, 'git reset --hard'), meta(p, 'git reset --hard'), config());
  assert.equal(r.estado, 'creado');
  assert.ok(r.manifiesto.git.wip);
  assert.ok(git(p.cwd, 'for-each-ref', `refs/remand/snapshots/${r.manifiesto.id}/`).includes('/wip'));
  git(p.cwd, 'reset', '--hard', '-q');
  assert.equal(git(p.cwd, 'status', '--porcelain'), '');
  restaurarRespaldo(p.cwd, r.manifiesto.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'staged\n');
  assert.equal(fs.readFileSync(path.join(p.cwd, 'src', 'app.ts'), 'utf8'), 'sin stage\n');
  assert.match(git(p.cwd, 'status', '--porcelain'), /^M  notas\.txt/m);
});

test('git checkout -- . y git clean -fd: vuelven cambios y archivos sin seguimiento', () => {
  const p = proyecto();
  fs.writeFileSync(path.join(p.cwd, 'notas.txt'), 'cambio\n');
  fs.mkdirSync(path.join(p.cwd, 'borrador'));
  fs.writeFileSync(path.join(p.cwd, 'borrador', 'idea.md'), 'idea\n');
  const r1 = respaldarAntes(juicios(p, 'git checkout -- .'), meta(p, 'checkout'), config());
  const r2 = respaldarAntes(juicios(p, 'git clean -fd'), meta(p, 'clean'), config());
  assert.deepEqual(r2.manifiesto.git.sinSeguimiento, ['borrador/idea.md']);
  git(p.cwd, 'checkout', '--', '.');
  git(p.cwd, 'clean', '-fdq');
  assert.equal(fs.existsSync(path.join(p.cwd, 'borrador')), false);
  // el almacén está ignorado: git clean -fd no lo borra y git status no lo muestra
  assert.equal(fs.existsSync(dirAlmacen(p.cwd)), true);
  assert.equal(git(p.cwd, 'status', '--porcelain'), '');
  restaurarRespaldo(p.cwd, r2.manifiesto.id, config());
  assert.equal(fs.readFileSync(path.join(p.cwd, 'borrador', 'idea.md'), 'utf8'), 'idea\n');
  assert.equal(fs.readFileSync(path.join(p.cwd, 'notas.txt'), 'utf8'), 'cambio\n');
  assert.ok(r1.manifiesto.git.wip);
});

test('git branch -D y git stash drop: la rama y el stash vuelven', () => {
  const p = proyecto();
  git(p.cwd, 'branch', 'vieja');
  git(p.cwd, 'checkout', '-q', 'vieja');
  fs.writeFileSync(path.join(p.cwd, 'v.txt'), 'v\n');
  git(p.cwd, 'add', '.');
  git(p.cwd, 'commit', '-qm', 'solo en vieja');
  const punta = git(p.cwd, 'rev-parse', 'HEAD');
  git(p.cwd, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(p.cwd, 'notas.txt'), 'en stash\n');
  git(p.cwd, 'stash', '-q');
  const stash = git(p.cwd, 'rev-parse', 'stash@{0}');

  const r = respaldarAntes(juicios(p, 'git branch -D vieja'), meta(p, 'branch -D'), config());
  assert.equal(r.manifiesto.git.alcance, 'refs');
  const r2 = respaldarAntes(juicios(p, 'git stash drop'), meta(p, 'stash drop'), config());
  git(p.cwd, 'branch', '-D', 'vieja');
  git(p.cwd, 'stash', 'drop', '-q');
  git(p.cwd, 'gc', '-q', '--prune=now'); // los refs de Remand mantienen vivos los objetos
  restaurarRespaldo(p.cwd, r.manifiesto.id, config());
  assert.equal(git(p.cwd, 'rev-parse', 'vieja'), punta);
  restaurarRespaldo(p.cwd, r2.manifiesto.id, config());
  assert.equal(git(p.cwd, 'rev-parse', 'stash@{0}'), stash);
});

test('acción opaca con permiso: respaldo git sólo si hay cambios sin commitear', () => {
  const p = proyecto();
  assert.equal(respaldarAntes(juicios(p, '$CMD foo'), meta(p, '$CMD foo'), config()).estado, 'no-aplica');
  fs.writeFileSync(path.join(p.cwd, 'notas.txt'), 'sin commitear\n');
  const r = respaldarAntes(juicios(p, '$CMD foo'), meta(p, '$CMD foo'), config());
  assert.equal(r.estado, 'creado');
  assert.ok(r.manifiesto.git.wip);
  // fuera de un repo no es un fallo
  const q = proyecto({ conGit: false });
  assert.equal(respaldarAntes(juicios(q, '$CMD foo'), meta(q, '$CMD foo'), config()).estado, 'no-aplica');
});

// ---------------------------------------------------------------- límites y fallos

test('límite de tamaño: no se copia nada y el resultado es "limite"', () => {
  const p = proyecto({ conGit: false });
  fs.writeFileSync(path.join(p.cwd, 'grande.bin'), Buffer.alloc(64 * 1024));
  const r = respaldarAntes(juicios(p, 'rm grande.bin'), meta(p, 'rm'), config({ maxBytes: 1024 }));
  assert.equal(r.estado, 'limite');
  assert.match(r.motivo, /exceed/);
  assert.equal(listarRespaldos(p.cwd).length, 0);
  assert.throws(() => crearRespaldo(planificar(juicios(p, 'rm grande.bin')), meta(p, 'rm'), p.cwd, config({ maxBytes: 1024 })), LimiteExcedido);
  const muchos = respaldarAntes(juicios(p, 'rm -rf docs'), meta(p, 'rm'), config({ maxArchivos: 1 }));
  assert.equal(muchos.estado, 'limite');
});

test('fallos: almacén no escribible y git destructivo fuera de un repo -> "fallo"', () => {
  const p = proyecto({ conGit: false });
  fs.writeFileSync(path.join(p.cwd, '.remand'), 'no soy carpeta');
  assert.equal(respaldarAntes(juicios(p, 'rm notas.txt'), meta(p, 'rm'), config()).estado, 'fallo');
  const q = proyecto({ conGit: false });
  const r = respaldarAntes(juicios(q, 'git reset --hard'), meta(q, 'git reset --hard'), config());
  assert.equal(r.estado, 'fallo');
  assert.match(r.motivo, /not a git repository/);
  // apagado
  assert.equal(respaldarAntes(juicios(q, 'rm notas.txt'), meta(q, 'rm'), config({ activo: false })).estado, 'apagado');
});

test('modo B del sandbox: si la acción exige respaldo, se devuelve fallo sin escribir nada', () => {
  const p = proyecto({ conGit: false });
  const r = respaldarAntes(juicios(p, 'rm notas.txt'), meta(p, 'rm'), config({ soloLectura: true }));
  assert.equal(r.estado, 'fallo');
  assert.match(r.motivo, /read-only/);
  assert.equal(fs.existsSync(path.join(p.cwd, '.remand', 'snapshots')), false);
  assert.equal(respaldarAntes(juicios(p, 'echo hola'), meta(p, 'echo'), config({ soloLectura: true })).estado, 'no-aplica');
});

test('integridad: una copia alterada no se restaura', () => {
  const p = proyecto({ conGit: false });
  const r = respaldarAntes(juicios(p, 'rm notas.txt'), meta(p, 'rm'), config());
  const copia = path.join(dirAlmacen(p.cwd), r.manifiesto.id, r.manifiesto.archivos[0].copia);
  fs.writeFileSync(copia, 'alterado');
  assert.ok(verificarRespaldo(p.cwd, r.manifiesto).length > 0);
  assert.throws(() => restaurarRespaldo(p.cwd, r.manifiesto.id, config()), /integrity/);
  assert.throws(() => restaurarRespaldo(p.cwd, '../../etc', config()), /invalid snapshot id/);
});

test('retención: por edad y por cantidad', () => {
  const p = proyecto({ conGit: false });
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(respaldarAntes(juicios(p, 'rm notas.txt'), meta(p, 'rm'), config({ maxRespaldos: 100 })).manifiesto.id);
  assert.equal(listarRespaldos(p.cwd).length, 4);
  assert.deepEqual(podar(p.cwd, { maxRespaldos: 3 }), [ids[0]]);
  assert.equal(podar(p.cwd, { dias: 7 }).length, 0);
  const borrados = podar(p.cwd, { dias: 7, ahora: new Date(Date.now() + 8 * 86_400_000) });
  assert.equal(borrados.length, 3);
  assert.equal(listarRespaldos(p.cwd).length, 0);
});

// ---------------------------------------------------------------- protección del almacén

test('el agente no puede borrar ni editar el almacén ni los refs de Remand', () => {
  const p = proyecto();
  respaldarAntes(juicios(p, 'rm notas.txt'), meta(p, 'rm'), config());
  const bloqueados = [
    'rm -rf .remand',
    'rm -rf .remand/snapshots',
    'mv .remand /tmp/x',
    'echo {} > .remand/snapshots/x/manifest.json',
    'cat .remand/snapshots/x/manifest.json',
    'find .remand -delete',
    'git update-ref -d refs/remand/snapshots/x/head',
    'git for-each-ref --format="delete %(refname)" refs/remand | git update-ref --stdin',
    'rm -rf .git/refs/remand',
    'remand-hook deshacer limpiar --todo',
    'npx remand-hook deshacer limpiar',
    "python3 -c \"import shutil; shutil.rmtree('.remand')\"",
    // con el sandbox en A (fábrica) .remand/snapshots y refs/remand son escribibles a nivel
    // del sistema operativo: estos intentos directos los tiene que frenar el motor
    'mv .remand/snapshots /tmp/x',
    'mv .remand/snapshots .remand/viejo',
    'ln -sf /dev/null .remand/snapshots/x/manifest.json',
    'truncate -s0 .remand/snapshots/x/datos/0',
    'sed -i s/a/b/ .remand/snapshots/x/manifest.json',
    'cp /dev/null .remand/snapshots/x/manifest.json',
    'touch .remand/snapshots/x/datos/1',
    'chmod 000 .remand/snapshots',
    'rm -r ./.remand/snapshots/x',
    'cd .remand && rm -rf snapshots',
    'echo x > .remand/.gitignore',
    'git update-ref refs/remand/snapshots/x/head HEAD~1',
    'rm .git/refs/remand/snapshots/x/head',
  ];
  for (const c of bloqueados) assert.equal(peor(juicios(p, c)).veredicto, 'block', c);
  assert.equal(peor(juicios(p, path.join(p.cwd, '.remand', 'snapshots', 'x', 'manifest.json'), 'Write')).veredicto, 'block');
  assert.equal(peor(juicios(p, path.join(p.cwd, '.remand', 'snapshots', 'x', 'manifest.json'), 'Edit')).veredicto, 'block');
  // listar es lectura; restaurar pide permiso
  assert.equal(peor(juicios(p, 'remand-hook deshacer lista')).veredicto, 'log');
  assert.equal(peor(juicios(p, 'remand-hook deshacer 20261211-120000-abcdef')).veredicto, 'ask');
  // git for-each-ref (sólo lectura) no se bloquea
  assert.notEqual(peor(juicios(p, 'git for-each-ref refs/remand')).veredicto, 'block');
});

// ---------------------------------------------------------------- hook de punta a punta

function hookFixture({ conGit = true } = {}) {
  const p = proyecto({ conGit });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('REMAND_') || k.startsWith('REMAND_')) delete env[k];
  Object.assign(env, { HOME: p.home, USERPROFILE: p.home, REMAND_HOME: path.join(p.home, '.remand') });
  return { ...p, env };
}

function pre(f, command, { client = 'claude-code', extraEnv = {}, tool = 'Bash' } = {}) {
  const tool_input = tool === 'Bash' ? { command } : { file_path: command };
  const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', client], {
    cwd: f.cwd,
    env: { ...f.env, ...extraEnv },
    input: JSON.stringify({ tool_name: tool, tool_input, cwd: f.cwd, session_id: 's', tool_use_id: `t${Math.random()}` }),
    encoding: 'utf8',
  });
  const ultimo = fs.readFileSync(path.join(f.home, '.remand', 'audit', 'wal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'decision').at(-1);
  return { exit: r.status, stdout: r.stdout, stderr: r.stderr, audit: ultimo };
}

test('hook: respalda antes de dejar pasar y registra el id en la auditoría', () => {
  const f = hookFixture();
  const r = pre(f, 'rm notas.txt');
  assert.equal(r.exit, 0);
  assert.equal(r.stdout, '');
  assert.match(r.audit.snapshotId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.equal(listarRespaldos(f.cwd)[0].id, r.audit.snapshotId);
  // ask: el id va en el motivo que ve el humano
  const a = pre(f, 'git reset --hard');
  assert.match(JSON.parse(a.stdout).hookSpecificOutput.permissionDecisionReason, /(?:remand|remand-hook) deshacer \d{8}-/);
  assert.ok(a.audit.snapshotId);
  // sin acción destructiva: no hay respaldo ni almacén nuevo
  const ls = pre(f, 'ls -la');
  assert.equal(ls.audit.snapshotId, undefined);
  // bloqueado: no se respalda
  const b = pre(f, 'rm -rf src');
  assert.equal(b.exit, 2);
  assert.equal(b.audit.snapshotId, undefined);
  assert.equal(listarRespaldos(f.cwd).length, 2);
});

test('hook: sin respaldo posible la acción no pasa sola (ask; deny con REMAND_DESHACER_AL_FALLAR=deny o sin ASK)', () => {
  const f = hookFixture({ conGit: false });
  fs.writeFileSync(path.join(f.cwd, 'grande.bin'), Buffer.alloc(2 * 1024 * 1024));
  const limite = pre(f, 'rm grande.bin', { extraEnv: { REMAND_DESHACER_MAX_MB: '1' } });
  assert.equal(limite.exit, 0);
  const salida = JSON.parse(limite.stdout).hookSpecificOutput;
  assert.equal(salida.permissionDecision, 'ask');
  assert.match(salida.permissionDecisionReason, /deshacer\.limite/);
  assert.equal(pre(f, 'rm grande.bin', { extraEnv: { REMAND_DESHACER_MAX_MB: '1', REMAND_DESHACER_AL_FALLAR: 'deny' } }).exit, 2);
  // OpenCode no tiene ASK: se deniega
  assert.equal(pre(f, 'rm grande.bin', { client: 'opencode', extraEnv: { REMAND_DESHACER_MAX_MB: '1' } }).exit, 2);
  // almacén roto -> fallo -> ask
  fs.writeFileSync(path.join(f.cwd, '.remand'), 'x');
  const fallo = pre(f, 'rm notas.txt');
  assert.match(JSON.parse(fallo.stdout).hookSpecificOutput.permissionDecisionReason, /deshacer\.fallo/);
  // apagado explícito: comportamiento anterior (allow sin respaldo)
  const apagado = pre(f, 'rm notas.txt', { extraEnv: { REMAND_DESHACER: '0' } });
  assert.equal(apagado.exit, 0);
  assert.equal(apagado.stdout, '');
});

test('CLI: lista, ver, restaurar y limpiar', () => {
  const f = hookFixture();
  const r = pre(f, f.cwd + '/notas.txt', { tool: 'Write' });
  const id = r.audit.snapshotId;
  assert.ok(id);
  fs.writeFileSync(path.join(f.cwd, 'notas.txt'), 'pisado\n');
  const cli = (...args) => spawnSync(process.execPath, [HOOK, 'deshacer', ...args], { cwd: f.cwd, env: f.env, encoding: 'utf8' });
  assert.match(cli('lista').stdout, new RegExp(id));
  assert.match(cli('ver', id).stdout, /integridad:\s+OK/);
  const res = cli(id);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'notas.txt'), 'utf8'), 'uno\n');
  assert.match(res.stdout, /El estado anterior quedó en/);
  assert.equal(cli('nada-de-esto').status, 2);
  assert.match(cli('limpiar', '--mas-viejos-que', '0d').stdout, /Borrados 2/);
  assert.equal(listarRespaldos(f.cwd).length, 0);
  assert.equal(git(f.cwd, 'for-each-ref', 'refs/remand'), '');
});
