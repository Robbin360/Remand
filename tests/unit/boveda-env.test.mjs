// .env: lectura, importar a la bóveda (con respaldo de deshacer) y resolución para remand run.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { boveda as reglas } from '../../packages/motor/build/motor/index.js';
import { abrirBoveda, importarEnv, iniciarBoveda, resolverEntorno } from '../../packages/boveda/build/index.js';
import { configDeshacer, listarRespaldos, restaurarRespaldo } from '../../packages/deshacer/build/index.js';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-boveda-env-'));
test.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
let n = 0;

const ENV = `# configuración
PORT=3000
export DATABASE_URL="postgres://app:s3cr3t-pass@db.internal:5432/prod" # producción
STRIPE_SECRET_KEY=sk_live_51Habcdef0123456789
QUOTED='valor con espacios'
PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASC
-----END PRIVATE KEY-----"
YA_ESTABA=remand://YA_ESTABA
DEBUG=true
EMPTY=
`;

function proyecto(texto = ENV) {
  const dir = path.join(raiz, `p${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.env'), texto, { mode: 0o640 });
  const boveda = path.join(raiz, `boveda${n}`);
  iniciarBoveda('archivo', { dir: boveda, env: {} });
  return { dir, env: path.join(dir, '.env'), boveda, almacen: abrirBoveda({ dir: boveda, env: {} }) };
}

test('leerEnv: export, comillas, multilínea, comentarios', () => {
  const e = Object.fromEntries(reglas.leerEnv(ENV).map((x) => [x.clave, x.valor]));
  assert.equal(e.PORT, '3000');
  assert.equal(e.DATABASE_URL, 'postgres://app:s3cr3t-pass@db.internal:5432/prod');
  assert.equal(e.QUOTED, 'valor con espacios');
  assert.match(e.PRIVATE_KEY, /^-----BEGIN PRIVATE KEY-----\nMII.*\n-----END PRIVATE KEY-----$/s);
  assert.equal(e.EMPTY, '');
  assert.equal(reglas.leerEnv(ENV).filter((x) => x.clave === 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC').length, 0);
});

test('pareceSecreto: nombres, URLs con clave, PEM y entropía; no PORT/DEBUG ni referencias', () => {
  for (const [k, v] of [['STRIPE_SECRET_KEY', 'sk_live_x'], ['DATABASE_URL', 'postgres://u:p@h/db'], ['X', 'https://user:pass@h.com'], ['GITHUB_TOKEN', 'ghp_abc'], ['RANDOM', 'aZ8kQ2pL9xW4mN7vB3cR6tY1']]) {
    assert.equal(reglas.pareceSecreto(k, v), true, `${k}=${v}`);
  }
  for (const [k, v] of [['PORT', '3000'], ['DEBUG', 'true'], ['NODE_ENV', 'production'], ['API_KEY', 'remand://API_KEY'], ['SECRET', ''], ['API_KEY', 'changeme'], ['PUBLIC_URL', 'https://example.com/a/b/c/d']]) {
    assert.equal(reglas.pareceSecreto(k, v), false, `${k}=${v}`);
  }
});

test('importar: mueve sólo lo secreto, reescribe sólo los valores y conserva permisos', () => {
  const p = proyecto();
  const r = importarEnv(p.env, p.almacen);
  assert.deepEqual(r.movidas.map((m) => m.clave), ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'PRIVATE_KEY']);
  assert.deepEqual(r.dejadas, ['PORT', 'QUOTED', 'DEBUG']);
  const nuevo = fs.readFileSync(p.env, 'utf8');
  assert.equal(
    nuevo,
    `# configuración
PORT=3000
export DATABASE_URL=remand://DATABASE_URL # producción
STRIPE_SECRET_KEY=remand://STRIPE_SECRET_KEY
QUOTED='valor con espacios'
PRIVATE_KEY=remand://PRIVATE_KEY
YA_ESTABA=remand://YA_ESTABA
DEBUG=true
EMPTY=
`
  );
  assert.equal(p.almacen.obtener('DATABASE_URL'), 'postgres://app:s3cr3t-pass@db.internal:5432/prod');
  assert.match(p.almacen.obtener('PRIVATE_KEY'), /BEGIN PRIVATE KEY-----\nMII/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(p.env).mode & 0o777, 0o640);
  assert.equal(reglas.inspeccionarEnv(p.env).estado, 'referencias');
  // segunda vez: nada que mover
  assert.equal(importarEnv(p.env, p.almacen).movidas.length, 0);
});

test('importar: --todas, --prefijo, simular y valores repetidos', () => {
  const p = proyecto('A_TOKEN=tok_1234567890\nPORT=8080\n');
  const sim = importarEnv(p.env, p.almacen, { simular: true, todas: true, prefijo: 'APP_' });
  assert.deepEqual(sim.movidas.map((m) => m.nombre), ['APP_A_TOKEN', 'APP_PORT']);
  assert.equal(fs.readFileSync(p.env, 'utf8'), 'A_TOKEN=tok_1234567890\nPORT=8080\n');
  assert.deepEqual(p.almacen.nombres(), []);
  importarEnv(p.env, p.almacen, { todas: true, prefijo: 'APP_' });
  assert.equal(fs.readFileSync(p.env, 'utf8'), 'A_TOKEN=remand://APP_A_TOKEN\nPORT=remand://APP_PORT\n');
  // otro .env con el mismo valor reutiliza la entrada
  fs.writeFileSync(path.join(p.dir, '.env.b'), 'APP_A_TOKEN=tok_1234567890\n');
  const r = importarEnv(path.join(p.dir, '.env.b'), p.almacen);
  assert.equal(r.movidas[0].reutilizada, true);
});

test('importar: un conflicto aborta sin tocar ni el archivo ni la bóveda', () => {
  const p = proyecto('STRIPE_SECRET_KEY=sk_live_nuevo999\nGITHUB_TOKEN=ghp_nuevo\n');
  p.almacen.guardar('STRIPE_SECRET_KEY', 'sk_live_viejo');
  let respaldos = 0;
  assert.throws(() => importarEnv(p.env, p.almacen, { respaldar: () => (respaldos++, 'x') }), /ya hay entradas con otro valor.*STRIPE_SECRET_KEY.*--prefijo/s);
  assert.equal(respaldos, 0);
  assert.equal(fs.readFileSync(p.env, 'utf8'), 'STRIPE_SECRET_KEY=sk_live_nuevo999\nGITHUB_TOKEN=ghp_nuevo\n');
  assert.equal(p.almacen.obtener('GITHUB_TOKEN'), undefined);
  assert.equal(p.almacen.obtener('STRIPE_SECRET_KEY'), 'sk_live_viejo');
  importarEnv(p.env, p.almacen, { reemplazar: true });
  assert.equal(p.almacen.obtener('STRIPE_SECRET_KEY'), 'sk_live_nuevo999');
});

test('importar: si el respaldo falla no se toca nada', () => {
  const p = proyecto();
  assert.throws(() => importarEnv(p.env, p.almacen, { respaldar: () => { throw new Error('disco lleno'); } }), /disco lleno/);
  assert.equal(fs.readFileSync(p.env, 'utf8'), ENV);
  assert.deepEqual(p.almacen.nombres(), []);
});

test('CLI importar: respaldo de deshacer antes, y deshacer devuelve el .env original', () => {
  const p = proyecto();
  const env = { ...process.env, HOME: path.join(raiz, 'h'), REMAND_BOVEDA_DIR: p.boveda };
  const r = spawnSync(process.execPath, [HOOK, 'boveda', 'importar'], { cwd: p.dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Movidas 3 variable/);
  assert.doesNotMatch(r.stdout + r.stderr, /s3cr3t|sk_live|MIIEv/);
  const id = /Respaldo previo: (\S+) /.exec(r.stdout)[1];
  assert.equal(listarRespaldos(p.dir)[0].id, id);
  assert.match(fs.readFileSync(p.env, 'utf8'), /STRIPE_SECRET_KEY=remand:\/\/STRIPE_SECRET_KEY/);
  restaurarRespaldo(p.dir, id, configDeshacer({}));
  assert.equal(fs.readFileSync(p.env, 'utf8'), ENV);
  // los valores siguen en la bóveda (deshacer no los borra)
  assert.equal(abrirBoveda({ dir: p.boveda, env: {} }).obtener('STRIPE_SECRET_KEY'), 'sk_live_51Habcdef0123456789');
});

test('resolverEntorno: referencias del entorno y del .env; el entorno real gana; faltantes', () => {
  const p = proyecto('API_KEY=remand://API_KEY\nDB=remand://DB_PROD\nPORT=3000\nSHELL_GANA=remand://API_KEY\n');
  p.almacen.guardar('API_KEY', 'ak_123456');
  p.almacen.guardar('DB_PROD', 'postgres://x:y@z/w');
  p.almacen.guardar('OTRO', 'otro-valor');
  const r = resolverEntorno({ PATH: '/bin', DESDE_ENV: 'remand://OTRO', SHELL_GANA: 'valor-local' }, [p.env], p.almacen);
  assert.equal(r.env.API_KEY, 'ak_123456');
  assert.equal(r.env.DB, 'postgres://x:y@z/w');
  assert.equal(r.env.DESDE_ENV, 'otro-valor');
  assert.equal(r.env.SHELL_GANA, 'valor-local');
  assert.equal(r.env.PORT, undefined, 'lo que no es referencia lo carga la app');
  assert.deepEqual([...r.inyectadas.keys()].sort(), ['API_KEY', 'DB', 'DESDE_ENV']);
  assert.equal(r.secretos.length, 3);
  const f = resolverEntorno({ X: 'remand://NO_EXISTE' }, [], p.almacen);
  assert.deepEqual([...f.faltan], [['X', 'NO_EXISTE']]);
  // sin referencias no se abre la bóveda
  let abierta = false;
  resolverEntorno({ PATH: '/bin' }, [], () => ((abierta = true), p.almacen));
  assert.equal(abierta, false);
});
