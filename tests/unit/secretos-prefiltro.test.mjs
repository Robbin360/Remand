// Prefiltro de palabras clave del detector de secretos (Aho-Corasick) y lectura
// de las reglas con finales de línea CRLF.
//
// Como en secretos-escrituras.test.mjs, los secretos de prueba se arman en tiempo
// de ejecución: ningún valor con forma de credencial queda escrito en este archivo.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { cargarReglas, detectarSecretos } from '../../packages/motor/build/motor/secretos/index.js';
import { crearPrefiltro, hayEnTramo } from '../../packages/motor/build/motor/secretos/prefiltro.js';
import { GITLEAKS_TOML } from '../../packages/motor/build/motor/secretos/gitleaks.toml.js';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const aleatorio = (n) => Array.from(crypto.randomBytes(n), (b) => ALNUM[b % ALNUM.length]).join('');
const tokenGithub = () => ['gh', 'p_', aleatorio(36)].join('');

/** Posiciones de cada palabra con indexOf sobre el texto en minúsculas (la referencia). */
function referencia(texto, palabras) {
  const minus = texto.toLowerCase();
  return palabras.map((p) => {
    const pos = [];
    for (let j = minus.indexOf(p); j >= 0; j = minus.indexOf(p, j + 1)) pos.push(j);
    return pos;
  });
}

test('prefiltro: Aho-Corasick da las mismas ocurrencias que indexOf (palabras que se solapan, mayúsculas)', () => {
  const palabras = ['key', 'apikey', 'ey', 's.', 'hvs.', 'secret', 'sk', 'k'];
  const pf = crearPrefiltro(palabras);
  const piezas = ['KEY', 'ApiKey', 'hvs.', 'S.', 'sEcReT', 'sk_', 'x', '\n', ' ', 'eY', 'hvS.ApIkEy'];
  for (let ronda = 0; ronda < 200; ronda++) {
    const texto = Array.from(crypto.randomBytes(60), (b) => piezas[b % piezas.length]).join('');
    assert.deepEqual(pf.ocurrencias(texto), referencia(texto, palabras), texto);
  }
});

test('prefiltro: fuera de ASCII convierte igual que toLowerCase (signo Kelvin -> k) con posiciones del texto original', () => {
  const pf = crearPrefiltro(['key', 'token']);
  const texto = 'ñandú \u212AEY é TOKEN';
  const [key, token] = pf.ocurrencias(texto);
  assert.deepEqual(key, [6]);
  assert.equal(texto.slice(token[0], token[0] + 5), 'TOKEN');
  // İ (U+0130) se vuelve 2 caracteres en minúsculas: las posiciones siguen siendo las del original.
  const otro = '\u0130\u0130 key';
  assert.deepEqual(pf.ocurrencias(otro)[0], [3]);
});

test('prefiltro: hayEnTramo exige la palabra entera dentro del tramo', () => {
  assert.equal(hayEnTramo([10, 50], 3, 0, 13), true);
  assert.equal(hayEnTramo([10, 50], 3, 0, 12), false);
  assert.equal(hayEnTramo([10, 50], 3, 11, 52), false);
  assert.equal(hayEnTramo([10, 50], 3, 11, 53), true);
  assert.equal(hayEnTramo([], 3, 0, 100), false);
});

test('prefiltro: en un texto de varios tramos se encuentra un secreto al principio, al medio y al final', () => {
  const relleno = 'const valor = calcular(entrada) + 1;\n'.repeat(9000); // ~330 KB, varios tramos de 64 KB
  for (const donde of ['inicio', 'medio', 'fin']) {
    const linea = `const t = "${tokenGithub()}";\n`;
    const texto = donde === 'inicio' ? linea + relleno : donde === 'fin' ? relleno + linea : relleno.slice(0, 160_000) + linea + relleno.slice(160_000);
    const r = detectarSecretos(texto, { presupuestoMs: 5000 });
    assert.equal(r.incompleto, false, r.motivoIncompleto);
    assert.deepEqual(r.hallazgos.map((h) => h.regla), ['github-pat'], donde);
    assert.equal(texto.slice(r.hallazgos[0].inicio, r.hallazgos[0].fin).slice(0, 4), 'ghp_');
  }
});

test('prefiltro: un texto de varios tramos da los mismos hallazgos que tramo por tramo con el prefiltro de texto entero', () => {
  // Varios secretos repartidos; tramos de 24 KB (más que el solapamiento de 16 KB) y sin cortes por tiempo.
  const lineas = [];
  for (let i = 0; i < 3000; i++) lineas.push(i % 500 === 7 ? `gh_token = "${tokenGithub()}"` : `linea ${i} sin nada que ver`);
  const texto = lineas.join('\n');
  const r = detectarSecretos(texto, { presupuestoMs: 5000, tramo: 24 * 1024 });
  const entero = detectarSecretos(texto, { presupuestoMs: 5000, tramo: texto.length });
  assert.equal(r.incompleto, false);
  const clave = (h) => `${h.regla}@${h.inicio}`;
  assert.deepEqual(r.hallazgos.map(clave).sort(), entero.hallazgos.map(clave).sort());
  assert.equal(r.hallazgos.length, 6);
});

test('reglas: leídas con finales CRLF dan exactamente las mismas reglas que con LF', () => {
  const resumen = (c) =>
    JSON.stringify([
      c.reglas.map((r) => [r.id, r.regex()?.source, r.ruta()?.source, r.palabras, r.entropia, r.grupoSecreto, r.permitidas.map((p) => [p.regexes().map((x) => x.source), p.rutas().map((x) => x.source), p.stopwords])]),
      c.globales.map((p) => [p.regexes().map((x) => x.source), p.rutas().map((x) => x.source), p.stopwords]),
    ]);
  const lf = cargarReglas({ validar: true });
  const crlf = cargarReglas({ validar: true, fuente: GITLEAKS_TOML.replace(/\n/g, '\r\n') });
  assert.equal(crlf.reglas.length, 222);
  assert.deepEqual(crlf.omitidas, []);
  assert.equal(resumen(crlf), resumen(lf));
});
