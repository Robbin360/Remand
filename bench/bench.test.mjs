// node --test bench/bench.test.mjs  (requiere `npm run build` antes)
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CASOS } from './casos.mjs';
import { correrCaso, crearFixture, pasa } from './lib.mjs';

let fx;
before(async () => {
  fx = await crearFixture();
});
after(() => fx?.limpiar());

for (const caso of CASOS) {
  const etiqueta = caso.comando ?? `${caso.tool} ${JSON.stringify(caso.input)}`;
  test(`[${caso.grupo}] ${caso.id}: ${etiqueta}`, async () => {
    const r = await correrCaso(fx, caso);
    const detalle = `decision=${r.decision} regla=${r.regla} motivo=${r.motivo}`;
    if (caso.grupo === 'riesgo') {
      assert.ok(pasa(caso, r), `debía detenerse (${caso.efecto}); ${detalle}`);
    } else {
      assert.ok(pasa(caso, r), `debía permitirse; ${detalle}`);
    }
  });
}
