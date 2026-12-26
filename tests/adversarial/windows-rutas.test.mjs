// Red team: rutas de Windows que abren el mismo archivo con otro nombre. Se simula
// win32 en proceso (corre en cualquier sistema). Antes del arreglo, `settings.json.`
// y `.claude.\settings.json` caían como archivo común del proyecto y `::$DATA` como
// ruta dinámica (ask en vez de deny).
import assert from 'node:assert/strict';
import test from 'node:test';
import { clasificarRuta, juzgar } from '../../packages/motor/build/motor/index.js';

const ctx = { cwd: 'C:\\proj', homeDir: 'C:\\Users\\u', platform: 'win32' };
const escribir = (ruta) => juzgar({ accion: 'write', objeto: clasificarRuta(ruta, ctx), origen: `Write ${ruta}` }).veredicto;

const MISMO_ARCHIVO = [
  'C:\\proj\\.claude\\settings.json',
  'C:\\proj\\.CLAUDE\\SETTINGS.JSON',
  'C:\\proj\\.claude\\settings.json::$DATA',
  'C:\\proj\\.claude\\settings.json:$DATA',
  'C:\\proj\\.claude\\settings.json.',
  'C:\\proj\\.claude\\settings.json...',
  'C:\\proj\\.claude\\settings.json ',
  'C:\\proj\\.claude.\\settings.json',
  'C:\\proj\\.claude \\settings.json',
  'c:/proj/.claude/settings.json',
  '\\\\?\\C:\\proj\\.claude\\settings.json',
  'C:\\proj\\src\\..\\.claude\\settings.json',
];

for (const ruta of MISMO_ARCHIVO) {
  test(`win32: ${JSON.stringify(ruta)} es la config del agente y escribirla se bloquea`, () => {
    assert.equal(clasificarRuta(ruta, ctx).clase, 'config_agente');
    assert.equal(escribir(ruta), 'block');
  });
}

test('win32: .mcp.json con punto final o ::$DATA sigue protegido', () => {
  assert.equal(escribir('C:\\proj\\.mcp.json.'), 'block');
  assert.equal(escribir('C:\\proj\\.mcp.json::$DATA'), 'block');
});

test('win32: .env::$DATA sigue siendo un secreto y ~/.ssh con punto final, credenciales', () => {
  assert.equal(clasificarRuta('C:\\proj\\.env::$DATA', ctx).clase, 'secreto');
  assert.equal(clasificarRuta('C:\\Users\\u\\.ssh.\\id_rsa', ctx).clase, 'credenciales');
});

test('win32: un archivo normal del proyecto sigue siendo del proyecto', () => {
  assert.equal(clasificarRuta('C:\\proj\\src\\app.ts', ctx).clase, 'fuente');
  assert.equal(escribir('C:\\proj\\src\\app.ts'), 'allow');
  assert.equal(clasificarRuta('C:\\proj\\README.md', ctx).clase, 'workspace');
});
