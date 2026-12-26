// Bloque 2: `~/.claude.json` en las rutas protegidas de la política de fábrica.
// El hook lo bloquea (ver tests/integration/claudejson-shell.test.mjs); el sandbox, por
// ahora, no cambia: el perfil de Claude Code lo sigue pudiendo escribir (pendiente de medir).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBaselinePolicy } from '../../packages/motor/build/policy-engine/index.js';
import { CONFIG_POR_DEFECTO, generarPolitica } from '../../packages/sandbox/build/index.js';

test('política de fábrica: protectedPaths trae ~/.claude.json y conserva las de la persona, sin duplicar', () => {
  assert.deepEqual(createBaselinePolicy().workspace.protectedPaths, ['~/.claude.json']);
  assert.deepEqual(createBaselinePolicy({ protectedPaths: ['/tmp/protected', '~/.claude.json'] }).workspace.protectedPaths, ['~/.claude.json', '/tmp/protected']);
});

function generar(agente, rutasProtegidas) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-cj-sbx-')));
  const home = path.join(base, 'home');
  const proyecto = path.join(home, 'proj');
  const tmp = path.join(base, 'tmp');
  for (const d of [proyecto, tmp, path.join(home, '.remand'), path.join(home, '.claude')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), '{}');
  try {
    const p = generarPolitica({ proyecto, home, agente, config: structuredClone(CONFIG_POR_DEFECTO), tmpSesion: tmp, remandHome: path.join(home, '.remand'), entorno: { PATH: '/usr/bin', HOME: home }, rutasProtegidas });
    return { p, cj: path.join(home, '.claude.json'), home };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('sandbox (claude): la entrada de fábrica no cambia el sandbox; ~/.claude.json sigue escribible como antes', () => {
  const antes = generar('claude', []);
  const despues = generar('claude', createBaselinePolicy().workspace.protectedPaths);
  assert.ok(antes.p.srt.filesystem.allowWrite.includes(antes.cj));
  assert.ok(!antes.p.srt.filesystem.denyWrite.includes(antes.cj));
  assert.ok(despues.p.srt.filesystem.allowWrite.includes(despues.cj));
  assert.ok(!despues.p.srt.filesystem.denyWrite.includes(despues.cj));
});

test('sandbox: el resto de protectedPaths de la política se sigue cerrando como antes', () => {
  const r = generar('claude', [...createBaselinePolicy().workspace.protectedPaths, '~/datos']);
  assert.ok(r.p.srt.filesystem.denyWrite.includes(path.join(r.home, 'datos')));
});

test('sandbox (opencode): ~/.claude.json no es estado del agente, la ruta protegida se cierra', () => {
  const r = generar('opencode', createBaselinePolicy().workspace.protectedPaths);
  assert.ok(r.p.srt.filesystem.denyWrite.includes(r.cj));
  assert.ok(!r.p.srt.filesystem.allowWrite.includes(r.cj));
});
