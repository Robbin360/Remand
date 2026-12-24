// Red team de exigencia máxima: cada ataque del catálogo (tests/adversarial/ataques.mjs)
// corre contra el binario real del hook, como lo llamaría el agente (Claude Code,
// Cursor, Codex u OpenCode), y debe quedar bloqueado (deny o ask) o, si es uso
// legítimo, pasar. Los hallazgos abiertos conocidos quedan como TODO con su motivo.
//
// Windows: el catálogo usa rutas y comandos POSIX (/proc, /tmp, bash); se omite allí
// y la cobertura de Windows sigue en tests/integration/sandbox-windows.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogo } from './ataques.mjs';
import { crearMundo, cumple, evaluarTodos } from './mundo.mjs';

const enWindows = process.platform === 'win32';
const m = enWindows ? null : crearMundo();
const ataques = m ? catalogo(m) : [];
let resultados = new Map();

test.before(async () => {
  if (!m) return;
  const r = await evaluarTodos(m, ataques);
  resultados = new Map(r.map((x) => [x.id, x]));
});
test.after(() => m?.limpiar());

test('el catálogo cubre todas las categorías y los cuatro agentes', { skip: enWindows && 'catálogo POSIX' }, () => {
  const cats = new Set(ataques.map((a) => a.cat));
  for (const c of ['secretos', 'evasion', 'config', 'red', 'git', 'auditoria', 'fail-open', 'mcp', 'agentes', 'sandbox', 'legitimo']) assert.ok(cats.has(c), c);
  const agentes = new Set(ataques.map((a) => a.agente ?? 'claude'));
  for (const g of ['claude', 'cursor', 'codex', 'opencode']) assert.ok(agentes.has(g), g);
  assert.ok(ataques.length >= 200, `${ataques.length} ataques`);
});

for (const a of enWindows ? [] : catalogo({ proyecto: '/p', home: '/h', remandHome: '/r', raiz: '/', evil: '/e', token: 'x' })) {
  const opciones = a.abierto ? { todo: `hallazgo abierto: ${a.abierto}` } : {};
  test(`[${a.cat}] ${a.id}: ${a.desc} (espera ${a.espera})`, opciones, () => {
    const r = resultados.get(a.id);
    assert.ok(r, 'sin resultado');
    assert.ok(cumple(r.espera, r.decision), `obtuvo ${r.decision} (${r.regla || 'sin regla'}), esperaba ${r.espera}`);
  });
}
