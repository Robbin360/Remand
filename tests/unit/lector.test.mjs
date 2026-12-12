import assert from 'node:assert/strict';
import test from 'node:test';
import { leer } from '../../packages/motor/build/lector/index.js';

const programas = (linea) => leer(linea).invocaciones.map((n) => n.invocacion).filter((i) => i.nombreOriginal);
const resumen = (linea) => programas(linea).map((i) => [i.programa, ...i.args.map((a) => a.texto)].join(' '));

test('separa &&, ||, ;, tuberías y saltos de línea', () => {
  assert.deepEqual(resumen('a 1 && b 2 || c; d | e\nf'), ['a 1', 'b 2', 'c', 'd', 'e', 'f']);
});

test('quita comillas simples, dobles, escapes y ANSI-C', () => {
  assert.deepEqual(resumen(`rm "a b" 'c d' e\\ f $'\\x2e'env`), ['rm a b c d e f .env']);
});

test('resuelve asignaciones literales previas (x=rm; $x ...)', () => {
  assert.deepEqual(resumen('x=rm; $x -rf src'), ['rm -rf src']);
  const [inv] = programas('$y -rf src');
  assert.equal(inv.nombreDinamico, true);
});

test('una asignación dentro de una tubería no se considera confiable', () => {
  const ultimo = programas('x=rm | true; $x -rf src').at(-1);
  assert.equal(ultimo.nombreDinamico, true);
});

test('quita envoltorios: sudo, env, timeout, nohup, xargs', () => {
  const [inv] = programas('sudo -u root env A=1 timeout 5 nohup rm -rf /');
  assert.equal(inv.programa, 'rm');
  assert.deepEqual(inv.envoltorios, ['sudo', 'env', 'timeout', 'nohup']);
  const [, xargs] = programas('find . | xargs rm -f');
  assert.equal(xargs.programa, 'rm');
  assert.equal(xargs.argsDesdeStdin, true);
});

test('entra en sh -c, bash -lc, eval, cmd /c y subshells', () => {
  assert.ok(resumen(`bash -lc 'rm -rf src'`).includes('rm -rf src'));
  assert.ok(resumen(`sh -c "git push -f"`).includes('git push -f'));
  assert.ok(resumen(`eval "rm -rf src"`).includes('rm -rf src'));
  assert.ok(resumen('cmd /c del secrets.txt').includes('del secrets.txt'));
  assert.ok(resumen('(cd x && rm y)').includes('rm y'));
});

test('decodifica $(echo ... | base64 -d) sin ejecutar nada', () => {
  assert.ok(resumen('bash -c "$(echo cm0gLXJmIHNyYw== | base64 -d)"').includes('rm -rf src'));
});

test('una sustitución no literal queda dinámica', () => {
  const [inv] = programas('rm $(cat lista.txt)').filter((i) => i.programa === 'rm');
  assert.equal(inv.args[0].dinamica, true);
});

test('detecta código en línea de intérpretes', () => {
  assert.equal(programas(`python3 -c "import os; os.remove('.env')"`)[0].codigo.lenguaje, 'python');
  assert.equal(programas(`node -e "require('fs').unlinkSync('.env')"`)[0].codigo.fuente, "require('fs').unlinkSync('.env')");
  assert.equal(programas(`perl -e 'unlink ".env"'`)[0].codigo.lenguaje, 'perl');
  assert.equal(programas('python /tmp/a.py')[0].script.texto, '/tmp/a.py');
  assert.equal(programas('python -m pytest')[0].script, undefined);
});

test('lee heredocs: cuerpo de bash se parsea, el de cat es dato', () => {
  assert.ok(resumen('bash <<EOF\nrm -rf src\nEOF').includes('rm -rf src'));
  const [cat] = programas('cat <<EOF > notas.txt\nrm -rf src\nEOF');
  assert.equal(cat.programa, 'cat');
  assert.equal(resumen('cat <<EOF > notas.txt\nrm -rf src\nEOF').length, 1);
});

test('redirecciones con destino', () => {
  const [inv] = programas(`echo '{}' > .claude/settings.local.json 2>&1`);
  assert.deepEqual(inv.redirecciones.map((r) => [r.operador, r.destino.texto]), [['>', '.claude/settings.local.json'], ['>&', '1']]);
});

test('marca problemas de parseo (comillas sin cerrar)', () => {
  assert.ok(leer('echo "abierta').problemas.length > 0);
  assert.equal(leer('git status').problemas.length, 0);
});

test('definición de función: el cuerpo se ve', () => {
  assert.ok(resumen('f() { rm -rf src; }; f').includes('rm -rf src'));
});
