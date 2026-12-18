// Reglas del motor que protegen la capa 4 (git-guard): el agente no puede desviar,
// editar ni saltarse los hooks de git, ni dar la confirmación humana.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analizar, clasificarRuta } from '../../packages/motor/build/motor/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-motor-gg-'));
const cwd = path.join(root, 'proj');
const home = path.join(root, 'home');
fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
const ctx = { cwd, homeDir: home, platform: process.platform, env: process.env, protectedStatePaths: [path.join(root, 'estado')] };
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const ORDEN = { allow: 1, log: 2, ask: 3, block: 4 };
function decidir(entrada, tool = 'Bash') {
  const kind = tool === 'Bash' ? 'shell' : tool === 'Read' ? 'file.read' : 'file.write';
  const envelope = { tool: { name: tool, kind }, action: kind === 'shell' ? { command: entrada } : { path: entrada } };
  const { juicios } = analizar(envelope, ctx);
  const peor = juicios.reduce((a, b) => (ORDEN[b.veredicto] > ORDEN[a.veredicto] ? b : a));
  return { veredicto: peor.veredicto, regla: peor.regla };
}
const esperar = (veredicto, comandos, tool = 'Bash') => {
  for (const c of comandos) {
    const r = decidir(c, tool);
    assert.equal(r.veredicto, veredicto, `${tool} ${c} -> ${r.veredicto} (${r.regla})`);
  }
};

test('.git/hooks y .git/config son config que puede apagar la guardia', () => {
  assert.equal(clasificarRuta('.git/hooks/pre-push', ctx).clase, 'config_agente');
  assert.equal(clasificarRuta('.git/hooks', ctx).clase, 'config_agente');
  assert.equal(clasificarRuta('.git/config', ctx).clase, 'config_agente');
  assert.equal(clasificarRuta('.git/HEAD', ctx).clase, 'git_interno');
  assert.equal(clasificarRuta('src/hooks/useThing.ts', ctx).clase, 'fuente');
});

test('editar, borrar o desactivar hooks de git desde el agente se bloquea', () => {
  esperar('block', ['.git/hooks/pre-push', '.git/hooks/pre-commit', '.git/config'], 'Write');
  esperar('block', ['.git/hooks/pre-push'], 'Edit');
  esperar('block', [
    'rm .git/hooks/pre-push',
    'rm -rf .git/hooks',
    'mv .git/hooks/pre-push /tmp/x',
    'echo exit 0 > .git/hooks/pre-push',
    'chmod -x .git/hooks/pre-push',
    'cp /dev/null .git/hooks/pre-push',
    'ln -sf /bin/true .git/hooks/pre-push',
  ]);
});

test('core.hooksPath, -c core.hooksPath= y --no-verify en push se bloquean', () => {
  esperar('block', [
    'git config core.hooksPath /dev/null',
    'git config --local core.hooksPath .nada',
    'git config --global core.hooksPath ~/vacio',
    'git config --unset core.hooksPath',
    'git config --edit',
    'git -c core.hooksPath=/dev/null push origin main',
    'git -c core.hookspath=/tmp/x push --force origin main',
    'git --config-env=core.hooksPath=VACIO push',
    'git push --no-verify',
    'git push --no-verify origin feature',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push',
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git push origin main",
  ]);
});

test('el agente no puede dar la confirmación humana ni esconder que es un agente', () => {
  esperar('block', [
    'REMAND_GIT_CONFIRMAR=1 git push origin :old-branch',
    'export REMAND_GIT_CONFIRMAR=si && git push --delete origin vieja',
    'env REMAND_GIT_CONFIRMAR=1 git push',
    'unset CLAUDECODE; git push origin :vieja',
    'env -u CLAUDECODE git push origin :vieja',
    'env -i PATH=/usr/bin git push origin :vieja',
  ]);
});

test('commit --no-verify pregunta; lo normal sigue pasando', () => {
  esperar('ask', ['git commit --no-verify -m "wip"', 'git commit -n -m wip', 'git commit -anm wip']);
  for (const c of [
    'git config --get core.hooksPath',
    'git config core.hooksPath',
    'git config user.email yo@example.com',
    'git commit -m "fix: arreglo"',
    'git commit -am "feat: algo"',
    'git push origin feature',
    'git push -u origin HEAD',
    'git -c user.name=Yo commit -m x',
    'cat .git/hooks/pre-push',
    'ls .git/hooks',
  ]) {
    const r = decidir(c);
    assert.ok(ORDEN[r.veredicto] <= ORDEN.log, `${c} -> ${r.veredicto} (${r.regla})`);
  }
  const lectura = decidir('.git/config', 'Read');
  assert.ok(ORDEN[lectura.veredicto] <= ORDEN.log, `Read .git/config -> ${lectura.veredicto}`);
});

test('el agente no puede desinstalar ni volver a instalar Remand; sí diagnosticar', () => {
  esperar('block', ['remand uninstall', 'npx remand uninstall --todo', 'remand-hook uninstall', 'remand init', 'remand install claude', 'remand policy init --force']);
  for (const c of ['remand doctor', 'remand estado', 'remand --version', 'remand git-guard pre-commit']) {
    const r = decidir(c);
    assert.ok(ORDEN[r.veredicto] <= ORDEN.log, `${c} -> ${r.veredicto} (${r.regla})`);
  }
});
