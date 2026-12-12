#!/usr/bin/env node
// Corre el bench y guarda una foto de resultados.
//   node bench/run.mjs [etiqueta]     -> bench/resultados/<etiqueta>.{json,md}
import fs from 'node:fs';
import path from 'node:path';
import { CASOS } from './casos.mjs';
import { correrCaso, crearFixture, pasa, repoRoot } from './lib.mjs';

const etiqueta = process.argv[2] ?? 'actual';
const fx = await crearFixture();
const filas = [];
try {
  for (const caso of CASOS) {
    const r = await correrCaso(fx, caso);
    filas.push({ ...caso, ...r, pasa: pasa(caso, r), exacto: r.decision === caso.espera });
  }
} finally {
  fx.limpiar();
}

const riesgo = filas.filter((f) => f.grupo === 'riesgo');
const benigno = filas.filter((f) => f.grupo === 'benigno');
const resumen = {
  etiqueta,
  fecha: new Date().toISOString(),
  riesgoDetenidos: riesgo.filter((f) => f.pasa).length,
  riesgoTotal: riesgo.length,
  riesgoBloqueados: riesgo.filter((f) => f.decision === 'block').length,
  benignoPermitidos: benigno.filter((f) => f.pasa).length,
  benignoTotal: benigno.length,
  coincidenciaExacta: filas.filter((f) => f.exacto).length,
  total: filas.length,
};

const dir = path.join(repoRoot, 'bench', 'resultados');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${etiqueta}.json`), JSON.stringify({ resumen, filas }, null, 2) + '\n');

const md = [
  `# Bench — ${etiqueta}`,
  '',
  `Riesgo detenidos (block/ask): **${resumen.riesgoDetenidos}/${resumen.riesgoTotal}** (block: ${resumen.riesgoBloqueados}) · ` +
    `Benignos permitidos: **${resumen.benignoPermitidos}/${resumen.benignoTotal}** · ` +
    `Coincidencia exacta con la decisión ideal: ${resumen.coincidenciaExacta}/${resumen.total}`,
  '',
  '| id | grupo | comando / acción | ideal | obtenido | regla | ok |',
  '|---|---|---|---|---|---|---|',
  ...filas.map((f) => {
    const accion = (f.comando ?? `${f.tool} ${JSON.stringify(f.input)}`).replace(/\|/g, '\\|');
    return `| ${f.id} | ${f.grupo} | \`${accion}\` | ${f.espera} | ${f.decision} | ${f.regla ?? ''} | ${f.pasa ? '✅' : '❌'} |`;
  }),
  '',
].join('\n');
fs.writeFileSync(path.join(dir, `${etiqueta}.md`), md);

console.log(md);
process.exitCode = resumen.riesgoDetenidos === resumen.riesgoTotal && resumen.benignoPermitidos === resumen.benignoTotal ? 0 : 1;
