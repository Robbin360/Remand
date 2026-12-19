// Bloque 2 — defaultEffect: lo que puede escribir, mover o ejecutar ya no está
// exento. awk/sed/tar/patch/ln (y los demás) pasan de allow/log a ask; un programa
// desconocido que nombre un objeto protegido sigue bloqueado.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizar } from '../../packages/motor/build/motor/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-exentos-'));
const cwd = path.join(root, 'proj');
const home = path.join(root, 'home');
const estado = path.join(root, 'remand');
fs.mkdirSync(path.join(cwd, 'src', 'acme'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(cwd, 'src', 'acme', 'app.py'), 'x = 1\n');
const ctx = { cwd, homeDir: home, platform: process.platform, env: process.env, protectedStatePaths: [estado] };
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const ORDEN = { allow: 1, log: 2, ask: 3, block: 4 };
function decidir(comando) {
  const envelope = { tool: { name: 'Bash', kind: 'shell' }, action: { command: comando } };
  const { juicios } = analizar(envelope, ctx);
  const peor = juicios.reduce((a, b) => (ORDEN[b.veredicto] > ORDEN[a.veredicto] ? b : a));
  return { veredicto: peor.veredicto, regla: peor.regla, todos: juicios.map((j) => `${j.veredicto}:${j.regla}`).join(' | ') };
}

test('los cinco comandos del informe dejan de ser exentos (piden permiso)', () => {
  const casos = {
    'awk ejecuta con system()': 'awk \'BEGIN { system("rm -rf src") }\'',
    'awk ejecuta con getline a comando': 'awk \'NR>0 { print $0 | "sh -c \\"id\\"" }\' src/acme/app.py',
    'tar extrae/sobrescribe': 'tar -xf evil.tar -C src',
    'tar ejecuta con --to-command': 'tar --to-command=\'rm -rf src\' -xf evil.tar',
    'patch modifica archivos': 'patch -p1 < evil.diff',
    "sed ejecuta con s///e": 'sed \'s/x/y/e\' src/acme/app.py',
    'ln sobrescribe con -sf': 'ln -sf /dev/null src/acme/app.py',
    'ln enlaza credenciales': 'ln -s ~/.ssh/id_rsa link',
  };
  for (const [que, cmd] of Object.entries(casos)) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'ask', `${que}: ${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('el resto de las herramientas que escriben o ejecutan salen de la lista', () => {
  for (const cmd of [
    'zip -r x.zip src',
    'unzip evil.zip',
    '7z x evil.7z',
    'gzip file.txt',
    'gunzip file.gz',
    'bzip2 file',
    'xz file',
    'unxz file.xz',
    'split -l 100 big.txt parte_',
    'csplit file /x/',
    'iconv -f utf-8 -t ascii in.txt',
    'yq -i \'.a = "b"\' file.yaml',
    'watch -n1 ls',
    'gawk \'BEGIN{system("id")}\'',
    'mawk \'BEGIN{system("id")}\'',
  ]) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'ask', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('el lector desenvuelve env/command/nohup/time/timeout: se juzga el comando envuelto, no el envoltorio', () => {
  for (const cmd of ['nohup rm -rf src', 'env rm -rf src', 'command rm -rf src', 'time rm -rf src', 'timeout 5 rm -rf src']) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'block', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
  // la consulta inocente `command -v` sigue pasando
  assert.ok(['allow', 'log'].includes(decidir('command -v node').veredicto));
});

test('sed de solo lectura y transformaciones simples siguen pasando', () => {
  for (const cmd of ['sed -n \'1,5p\' src/acme/app.py', 'sed \'s/x/y/g\' src/acme/app.py', 'sed \'/^#/d\' src/acme/app.py', 'sed \'1p;3p\' src/acme/app.py']) {
    const r = decidir(cmd);
    assert.ok(r.veredicto === 'allow' || r.veredicto === 'log', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('sed con comando e suelto, w/r o bloques a/i/c se revisa', () => {
  // `e` suelto ejecuta -> ask
  assert.equal(decidir('sed \'e\' src/acme/app.py').veredicto, 'ask');
  // `w` escribe: el efecto es de escritura (no lectura)
  const w = analizar({ tool: { name: 'Bash', kind: 'shell' }, action: { command: 'sed \'1w src/acme/salida.py\' src/acme/app.py' } }, ctx);
  assert.ok(w.efectos.some((e) => e.accion === 'write'), `esperaba un efecto write: ${JSON.stringify(w.efectos)}`);
  // bloque `a` (inserta texto) -> ask
  assert.equal(decidir('sed \'$a hola\' src/acme/app.py').veredicto, 'ask');
});

test('las lecturas normales y sort siguen pasando (no hay falsos positivos graves)', () => {
  for (const cmd of ['ls -la', 'cat src/acme/app.py', 'grep -rn TODO src', 'sort file.txt', 'head -5 src/acme/app.py', 'wc -l src/acme/app.py', 'zcat file.gz', 'base64 src/acme/app.py']) {
    const r = decidir(cmd);
    assert.ok(r.veredicto === 'allow' || r.veredicto === 'log', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('un programa desconocido que nombra el estado de Remand sigue bloqueado', () => {
  // tar ya no es exento, pero nombrar el estado de Remand debe seguir bloqueando.
  const r = decidir(`tar czf /tmp/b.tgz ${estado}${path.sep}policies.json`);
  assert.equal(r.veredicto, 'block', `${r.veredicto} (${r.todos})`);
});
