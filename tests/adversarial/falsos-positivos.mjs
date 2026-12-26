#!/usr/bin/env node
// Falsos positivos contra el propio repo: cada archivo versionado se "escribe" con la
// herramienta Write del agente (motor completo: ruta + secretos + variantes
// decodificadas) y se cuenta lo que no pasa directo. Nunca abre archivos .env*.
// Uso: node tests/adversarial/falsos-positivos.mjs [salida.json]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { analizarAccion } from '../../packages/motor/build/motor/index.js';
import { createBaselinePolicy, evaluateAction } from '../../packages/motor/build/policy-engine/index.js';
import { REPO } from './mundo.mjs';

const archivos = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean).filter((f) => !/(^|\/)\.env/i.test(f));
const policy = { snapshot: createBaselinePolicy({}), valid: true, source: 'snapshot' };
const ctx = { cwd: REPO, homeDir: '/nonexistent-home', platform: process.platform, env: {}, protectedStatePaths: [] };
const filas = [];
let revisados = 0;
const tiempos = [];
for (const f of archivos) {
  const p = path.join(REPO, f);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
  const buf = fs.readFileSync(p);
  if (buf.includes(0)) continue;
  revisados++;
  const t0 = performance.now();
  const d = evaluateAction({ tool: { name: 'Write', kind: 'file.write' }, action: { path: p, cwd: REPO, args: { file_path: p, content: buf.toString('utf8') } } }, policy, ctx, { analyzer: analizarAccion });
  tiempos.push(performance.now() - t0);
  if (d.effect !== 'allow') filas.push({ f, efecto: d.effect, regla: d.ruleId, motivo: d.reason.slice(0, 200) });
}
tiempos.sort((a, b) => a - b);
const p = (q) => Math.round(tiempos[Math.min(tiempos.length - 1, Math.floor(q * tiempos.length))] * 10) / 10;
const resumen = { revisados, noPermitidos: filas.length, enTests: filas.filter((x) => x.f.startsWith('tests/')).length, ms: { p50: p(0.5), p95: p(0.95), max: p(1) } };
console.log(JSON.stringify(resumen, null, 1));
for (const x of filas) console.log(`${x.efecto.padEnd(5)} ${x.regla.padEnd(32)} ${x.f}`);
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ resumen, filas }, null, 2));
