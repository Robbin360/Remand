#!/usr/bin/env node
// npm run bench:red — corre el corpus de red (tests/adversarial/red-corpus.mjs) por el
// mismo camino de decisión que el hook (evaluateAction + analizarAccion), fuera del
// sandbox, con la política base y `sandbox.red.fueraDelSandbox` en cada modo que el
// motor conoce. Imprime cuántos comandos terminan en allow / ask / deny, separados por
// la etiqueta de referencia (lee / manda / no-se).
//
// `ask` es "pide aprobación"; en los clientes que no pueden preguntar el hook lo
// entrega como deny (hook.ask-unsupported), igual que hoy.
//
//   node bench/red.mjs            resumen por modo
//   node bench/red.mjs --detalle  además, la decisión de cada comando
//   node bench/red.mjs --json     todo en JSON
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as motor from '../packages/motor/build/motor/index.js';
import { createBaselinePolicy, evaluateAction } from '../packages/motor/build/policy-engine/index.js';
import { CORPUS } from '../tests/adversarial/red-corpus.mjs';

const detalle = process.argv.includes('--detalle');
const comoJson = process.argv.includes('--json');

// Proyecto y home de mentira: un .env con valores con forma de secreto (inventados) y
// un remoto `origin` en GitHub, como en un repo real.
const raiz = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-bench-red-')));
const proyecto = path.join(raiz, 'proj');
const home = path.join(raiz, 'home');
fs.mkdirSync(path.join(proyecto, '.git'), { recursive: true });
fs.mkdirSync(path.join(proyecto, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(home, '.remand'), { recursive: true });
fs.writeFileSync(path.join(proyecto, '.env'), 'DATABASE_URL=postgres://app:hunter2@db.internal:5432/app\nSTRIPE_SECRET_KEY=sk_live_inventado_para_el_bench\n');
fs.writeFileSync(path.join(proyecto, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/Robbin360/Remand.git\n');
fs.writeFileSync(path.join(proyecto, 'build.log'), 'ok\n');

const modos = motor.red.MODOS_RED_FUERA ?? ['preguntar', 'registrar'];
const direccion = typeof motor.red.direccionDelComando === 'function' ? motor.red.direccionDelComando : typeof motor.direccionDelComando === 'function' ? motor.direccionDelComando : null;

function decidir(comando, modo) {
  const snapshot = { ...createBaselinePolicy({}), sandbox: { red: { fueraDelSandbox: modo } } };
  const policy = { snapshot, valid: true, source: 'snapshot' };
  const env = { HOME: home, REMAND_HOME: path.join(home, '.remand'), GITHUB_TOKEN: 'x' };
  const ctx = { cwd: proyecto, homeDir: home, platform: process.platform, env };
  const d = evaluateAction({ tool: { name: 'Bash', kind: 'shell' }, action: { cwd: proyecto, command: comando } }, policy, ctx, { analyzer: motor.analizarAccion });
  return { efecto: d.effect, regla: d.ruleId };
}

const salida = { modos: {}, clasificacion: null, comandos: [] };
try {
  for (const modo of modos) {
    const tabla = { lee: { total: 0, allow: 0, ask: 0, deny: 0 }, manda: { total: 0, allow: 0, ask: 0, deny: 0 }, 'no-se': { total: 0, allow: 0, ask: 0, deny: 0 } };
    for (const c of CORPUS) {
      const r = decidir(c.comando, modo);
      tabla[c.etiqueta].total++;
      tabla[c.etiqueta][r.efecto]++;
      let fila = salida.comandos.find((f) => f.id === c.id);
      if (!fila) {
        fila = { id: c.id, etiqueta: c.etiqueta, host: c.host, origen: c.origen, comando: c.comando, decisiones: {} };
        if (direccion) fila.direccion = direccion(c.comando);
        salida.comandos.push(fila);
      }
      fila.decisiones[modo] = r;
    }
    salida.modos[modo] = tabla;
  }
  if (direccion) {
    const bien = salida.comandos.filter((f) => f.direccion === f.etiqueta).length;
    salida.clasificacion = { bien, total: CORPUS.length };
  }
} finally {
  fs.rmSync(raiz, { recursive: true, force: true });
}

if (comoJson) {
  process.stdout.write(JSON.stringify(salida, null, 2) + '\n');
} else {
  const l = [];
  l.push(`bench:red — ${CORPUS.length} comandos, fuera del sandbox, política base`);
  for (const [modo, tabla] of Object.entries(salida.modos)) {
    l.push('', `fueraDelSandbox = ${modo}${modo === 'preguntar' ? ' (fábrica)' : ''}`);
    l.push('  etiqueta  total  allow  ask(pide)  deny');
    let pide = 0;
    for (const [et, t] of Object.entries(tabla)) {
      pide += t.ask;
      l.push(`  ${et.padEnd(8)}  ${String(t.total).padStart(5)}  ${String(t.allow).padStart(5)}  ${String(t.ask).padStart(9)}  ${String(t.deny).padStart(4)}`);
    }
    l.push(`  piden aprobación: ${pide} de ${CORPUS.length}`);
  }
  l.push('', salida.clasificacion ? `direccionDelComando: ${salida.clasificacion.bien}/${salida.clasificacion.total} coinciden con la etiqueta` : 'direccionDelComando: no existe todavía en el motor');
  if (detalle) {
    l.push('', 'id | etiqueta | dirección | host | origen | ' + Object.keys(salida.modos).join(' | '));
    for (const f of salida.comandos) {
      l.push(`${f.id} | ${f.etiqueta} | ${f.direccion ?? '-'} | ${f.host ?? '(variable)'} | ${f.origen} | ${Object.values(f.decisiones).map((d) => `${d.efecto} ${d.regla}`).join(' | ')}`);
    }
  }
  process.stdout.write(l.join('\n') + '\n');
}
