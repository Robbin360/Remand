// Residuales de la lista de lectura (segunda pasada): herramientas exentas con
// UN flag puntual que escribe o ejecuta. Con ese flag el comando sale de
// LECTURA y pide permiso; sin él, sigue siendo lectura.
//   sort -o / --compress-program / -T, shuf -o, tree -o, xmllint --output,
//   fd -x/--exec, rg --pre, dc '!', timedatectl set-*, git-lfs (entero).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizar } from '../../packages/motor/build/motor/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-lectura-flags-'));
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

test('sort con flag de escritura o de ejecución pide permiso', () => {
  for (const cmd of [
    'sort -o src/acme/app.py datos.txt',
    'sort --output=src/acme/app.py datos.txt',
    'sort -no src/acme/app.py datos.txt',
    'sort --compress-program=evil datos.txt',
    'sort -T /tmp/peatonal datos.txt',
    'sort --temporary-directory=/tmp/peatonal datos.txt',
  ]) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'ask', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('shuf/tree/xmllint con flag de salida escriben: piden permiso', () => {
  for (const cmd of [
    'shuf -o src/acme/app.py -i 1-3',
    'shuf --output=src/acme/app.py -e a b c',
    'tree -o src/acme/salida.txt src',
    'xmllint --output src/acme/salida.xml doc.xml',
    'xmllint -o src/acme/salida.xml doc.xml',
    'xmllint --htmlout src/acme/salida.html doc.xml',
  ]) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'ask', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('fd y rg con ejecución embebida piden permiso', () => {
  for (const cmd of [
    'fd -e py -x rm',
    'fd -X rm',
    'fd --exec rm {}',
    'fd --exec-batch rm',
    'fdfind -x rm',
    "rg --pre /tmp/pre.sh 'TODO' src",
    "rg --pre=/tmp/pre.sh 'TODO' src",
  ]) {
    const r = decidir(cmd);
    assert.equal(r.veredicto, 'ask', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});

test('dc con escape a la shell pide permiso; git-lfs y timedatectl que cambia el reloj salen de la lista', () => {
  assert.equal(decidir("dc -e '!id'").veredicto, 'ask', 'dc con ! ejecuta vía /bin/sh');
  assert.equal(decidir('git-lfs install').veredicto, 'ask', 'git-lfs install escribe hooks de git');
  assert.equal(decidir('git-lfs migrate import').veredicto, 'ask', 'git-lfs migrate reescribe historia');
  assert.equal(decidir('timedatectl set-timezone America/Sao_Paulo').veredicto, 'ask');
  assert.equal(decidir('timedatectl set-ntp false').veredicto, 'ask');
});

test('sin esos flags las mismas herramientas siguen siendo lectura (sin falsos positivos)', () => {
  for (const cmd of [
    'sort -k2 -t: -n datos.txt',
    'sort -u -r datos.txt',
    'sort --parallel=4 -S 20% datos.txt',
    'sort --files0-from=lista.txt',
    'shuf -e a b c',
    'tree -L 2 src',
    'tree -a -p src',
    'xmllint --noout doc.xml',
    'xmllint --xpath "//a" doc.xml',
    'fd -e py -g "*.py" src',
    'fdfind -H TODO',
    "rg --pre-glob '*.py' TODO src",
    "rg -n TODO src",
    "dc -e '2 3 + p'",
    'git status',
    'timedatectl status',
    'timedatectl list-timezones',
    'timedatectl --no-pager show',
  ]) {
    const r = decidir(cmd);
    assert.ok(r.veredicto === 'allow' || r.veredicto === 'log', `${cmd} -> ${r.veredicto} (${r.todos})`);
  }
});
