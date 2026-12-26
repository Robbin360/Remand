// remand init / doctor en una máquina sin ningún agente (ni Claude Code, ni Codex, ni
// Cursor, ni OpenCode): ninguno de los dos puede mandar al otro, en bucle. Sin agentes,
// el paso real es instalar uno o usar 'remand install claude'.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(raiz, 'packages', 'cli', 'build', 'bin', 'remand-hook.js');
const AGENTES = ['claude', 'codex', 'cursor', 'cursor-agent', 'opencode'];

/** Directorio de Git en Windows: init instala hooks de git y necesita git y sh en PATH. */
const GIT_DIRS = (() => {
  if (process.platform !== 'win32') return [];
  const found = spawnSync('where', ['git'], { encoding: 'utf8' });
  const first = (found.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!first) return [];
  const dir = path.dirname(first);
  return [dir, path.resolve(dir, '..', 'bin'), path.resolve(dir, '..', 'usr', 'bin')];
})();

const SYSTEM_DIRS = process.platform === 'win32'
  ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'Wbem'), ...GIT_DIRS]
  : ['/usr/local/bin', '/usr/bin', '/bin'];

/** Agentes que el PATH del fixture dejaría ver (igual que el detector: binario en un dir del PATH). */
function agentesEnPath(dirs) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const vistos = [];
  for (const dir of dirs) for (const a of AGENTES) for (const ext of exts) {
    try {
      if (fs.statSync(path.join(dir, a + ext)).isFile()) vistos.push(path.join(dir, a + ext));
    } catch {
      /* no está */
    }
  }
  return vistos;
}

function fixture(t, { agentes = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sin-agentes-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const proyecto = path.join(base, 'proyecto');
  for (const d of [home, bin, proyecto]) fs.mkdirSync(d, { recursive: true });
  for (const a of agentes) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${a}.cmd`), '@exit /b 0\r\n');
    else fs.writeFileSync(path.join(bin, a), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const dirs = [bin, path.dirname(process.execPath), ...SYSTEM_DIRS];
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: dirs.join(path.delimiter),
    TMPDIR: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Prueba', GIT_AUTHOR_EMAIL: 'p@example.com', GIT_COMMITTER_NAME: 'Prueba', GIT_COMMITTER_EMAIL: 'p@example.com',
  };
  if (process.platform === 'win32') {
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows',
      ComSpec: process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    });
  }
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: proyecto, env });
  fs.writeFileSync(path.join(proyecto, 'README.md'), 'hola\n');
  spawnSync('git', ['add', '.'], { cwd: proyecto, env });
  spawnSync('git', ['commit', '-qm', 'inicio'], { cwd: proyecto, env });
  const remand = (args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: proyecto, env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { base, home, proyecto, env, remand, ajenos: agentesEnPath(dirs.slice(1)) };
}

/** Salta (con aviso visible en CI) si el sistema tiene un agente en el PATH: el caso "sin agentes" no se puede armar. */
function sinAgentesOSaltar(t, f) {
  if (!f.ajenos.length) return true;
  const motivo = `hay un agente en el PATH del sistema (${f.ajenos.join(', ')}): no se puede probar "sin agentes"`;
  avisoSkipEnCI(motivo);
  t.skip(motivo);
  return false;
}

const PASO = "instala un agente o usa 'remand install claude'";
const ultimaLinea = (texto) => texto.trimEnd().split(/\r?\n/).at(-1);

test('init sin agentes: no termina con "Siguiente: remand doctor" sino con el paso real (también la segunda vez)', (t) => {
  const f = fixture(t);
  if (!sinAgentesOSaltar(t, f)) return;
  for (const vuelta of [1, 2]) {
    const r = f.remand(['init']);
    assert.equal(r.code, 0, `vuelta ${vuelta}: ${r.out}${r.err}`);
    assert.match(r.out, /No detecté agentes \(Claude Code, OpenCode, Cursor, Codex\)\. Instala uno a mano con: remand install claude/);
    assert.doesNotMatch(r.out, /Siguiente: remand doctor/, `vuelta ${vuelta}`);
    assert.equal(ultimaLinea(r.out), `Siguiente: ${PASO}`, `vuelta ${vuelta}`);
  }
});

test('init con un agente detectado: sigue terminando con "Siguiente: remand doctor"', (t) => {
  const f = fixture(t, { agentes: ['claude'] });
  const r = f.remand(['init']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(ultimaLinea(r.out), 'Siguiente: remand doctor');
});

test('doctor sin agentes: dice que no hay agente y el paso real; ni el chequeo ni el pie mandan a remand init', (t) => {
  const f = fixture(t);
  if (!sinAgentesOSaltar(t, f)) return;
  assert.equal(f.remand(['init']).code, 0);
  const d = f.remand(['doctor', '--sin-ejecutar']);
  assert.equal(d.code, 1, d.out + d.err);
  assert.match(d.out, /✗ algún agente protegido: no hay ningún agente instalado \(no detecté Claude Code, OpenCode, Cursor, Codex\): instala un agente o usa 'remand install claude'/);
  assert.doesNotMatch(d.out, /remand init/);
  assert.match(ultimaLinea(d.out), /^1 problema\(s\).*\. Arreglo: instala un agente o usa 'remand install claude'\.$/);
  const json = JSON.parse(f.remand(['doctor', '--json', '--sin-ejecutar']).out);
  const agregado = json.chequeos.find((c) => c.capa === 'hook' && c.nombre === 'algún agente protegido');
  assert.equal(agregado.estado, 'fallo');
  assert.match(agregado.detalle, /^no hay ningún agente instalado/);

  // Seguir el paso que da doctor saca del bucle: con el hook de Claude Code, doctor queda sin problemas.
  const i = f.remand(['install', 'claude']);
  assert.equal(i.code, 0, i.out + i.err);
  const despues = f.remand(['doctor', '--sin-ejecutar']);
  assert.equal(despues.code, 0, despues.out + despues.err);
  assert.doesNotMatch(despues.out, /algún agente protegido/);
});

test('doctor sin agentes y sin init: el pie separa el hook (instalar agente) de lo demás (remand init)', (t) => {
  const f = fixture(t);
  if (!sinAgentesOSaltar(t, f)) return;
  const d = f.remand(['doctor', '--sin-ejecutar']);
  assert.equal(d.code, 1, d.out + d.err);
  assert.match(d.out, /✗ algún agente protegido: no hay ningún agente instalado/);
  assert.match(ultimaLinea(d.out), /^[2-9]\d* problema\(s\).*\. Para el hook: instala un agente o usa 'remand install claude'; para lo demás, 'remand init'\.$/);
});

test('doctor con un agente presente pero sin hook: se mantiene "corre remand init" (ahí es verdad)', (t) => {
  const f = fixture(t, { agentes: ['claude'] });
  const d = f.remand(['doctor', '--sin-ejecutar']);
  assert.equal(d.code, 1, d.out + d.err);
  assert.match(d.out, /✗ algún agente protegido: ningún agente tiene el hook de Remand: corre 'remand init'/);
  assert.doesNotMatch(d.out, /no hay ningún agente instalado/);
  assert.match(ultimaLinea(d.out), / Arreglo habitual: 'remand init'\.$/);
});
