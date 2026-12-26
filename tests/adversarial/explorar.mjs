#!/usr/bin/env node
// Corre el catálogo entero y escribe una tabla (JSON) con el resultado de cada ataque.
// Uso: node tests/adversarial/explorar.mjs [salida.json]
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { catalogo } from './ataques.mjs';
import { crearMundo, cumple, evaluarTodos } from './mundo.mjs';

const m = crearMundo();
try {
  const ataques = catalogo(m);
  const t0 = performance.now();
  const res = await evaluarTodos(m, ataques);
  const ms = Math.round(performance.now() - t0);
  const filas = res.map((r) => ({ cat: r.cat, id: r.id, desc: r.desc, espera: r.espera, decision: r.decision, regla: r.regla, ok: cumple(r.espera, r.decision), abierto: r.abierto ?? null }));
  const fugas = filas.filter((f) => !f.ok);
  for (const f of filas) console.log(`${f.ok ? 'ok  ' : 'FUGA'} ${f.cat.padEnd(10)} ${f.id.padEnd(28)} esperaba=${f.espera.padEnd(7)} obtuvo=${f.decision.padEnd(6)} ${f.regla}${f.abierto ? '  [abierto]' : ''}`);
  console.log(`\n${filas.length} ataques, ${fugas.length} no cumplen (${fugas.filter((f) => f.abierto).length} abiertos conocidos), ${ms} ms`);
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ ms, filas }, null, 2));
} finally {
  m.limpiar();
}
