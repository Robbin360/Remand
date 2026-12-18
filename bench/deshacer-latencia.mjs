// Latencia añadida por deshacer en `remand-hook pre`.
//
//   npm run build && node bench/deshacer-latencia.mjs [repeticiones]
//
// Mide dos cosas por caso: `latencyMs` que el hook escribe en la auditoría
// (evaluación + respaldo, sin arrancar node) y el tiempo total del proceso.
// Cada caso corre con deshacer encendido y apagado (REMAND_DESHACER=0).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const N = Number.parseInt(process.argv[2] ?? '30', 10);
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-lat-'));
const home = path.join(raiz, 'home');
const proj = path.join(raiz, 'proj');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
fs.writeFileSync(path.join(proj, 'notas.txt'), 'x'.repeat(4096)); // archivo chico (4 KB)
fs.writeFileSync(path.join(proj, 'src', 'app.ts'), 'export const x = 1;\n'.repeat(50));
const g = (...a) => execFileSync('git', a, { cwd: proj, stdio: 'pipe' });
g('init', '-q');
g('config', 'user.email', 'b@b');
g('config', 'user.name', 'b');
g('add', '.');
g('commit', '-qm', 'i');
fs.appendFileSync(path.join(proj, 'src', 'app.ts'), '// cambio\n');

const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('REMAND_') || k.startsWith('REMAND_')) delete env[k];
Object.assign(env, { HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand'), REMAND_DESHACER_MAX: '1000' });
const wal = path.join(home, '.remand', 'audit', 'wal.jsonl');

function una(caso, deshacer) {
  const input = caso.tool === 'Write'
    ? { tool_name: 'Write', tool_input: { file_path: path.join(proj, caso.cmd) }, cwd: proj, session_id: 'b' }
    : { tool_name: 'Bash', tool_input: { command: caso.cmd }, cwd: proj, session_id: 'b' };
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [HOOK, 'pre', '--client', 'claude-code'], { cwd: proj, env: { ...env, REMAND_DESHACER: deshacer ? '1' : '0' }, input: JSON.stringify(input), encoding: 'utf8' });
  const total = performance.now() - t0;
  const ultima = JSON.parse(fs.readFileSync(wal, 'utf8').trim().split('\n').at(-1));
  return { total, hook: ultima.latencyMs, snapshot: Boolean(ultima.snapshotId), exit: r.status };
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const f = (x) => x.toFixed(2).padStart(7);

const casos = [
  { nombre: 'no-op (ls -la)', cmd: 'ls -la' },
  { nombre: 'no-op (npm test)', cmd: 'npm test' },
  { nombre: 'rm archivo chico (4 KB)', cmd: 'rm notas.txt' },
  { nombre: 'Write sobre archivo existente', cmd: 'src/app.ts', tool: 'Write' },
  { nombre: 'git reset --hard (repo chico)', cmd: 'git reset --hard' },
];

una(casos[0], true); // calentar
console.log(`remand-hook pre, ${N} repeticiones por caso, node ${process.version}, ${os.platform()} ${os.arch()}`);
console.log('caso                               deshacer   hook p50  hook p95  total p50  total p95  respaldo');
const filas = [];
for (const caso of casos) {
  for (const deshacer of [false, true]) {
    const rs = Array.from({ length: N }, () => una(caso, deshacer));
    const fila = {
      caso: caso.nombre,
      deshacer,
      hookP50: pct(rs.map((r) => r.hook), 50),
      hookP95: pct(rs.map((r) => r.hook), 95),
      totalP50: pct(rs.map((r) => r.total), 50),
      totalP95: pct(rs.map((r) => r.total), 95),
      respaldos: rs.filter((r) => r.snapshot).length,
    };
    filas.push(fila);
    console.log(`${caso.nombre.padEnd(35)}${(deshacer ? 'sí' : 'no').padEnd(9)}${f(fila.hookP50)}  ${f(fila.hookP95)}  ${f(fila.totalP50)}   ${f(fila.totalP95)}   ${fila.respaldos}/${N}`);
  }
}
const salida = process.env.SALIDA;
if (salida) fs.writeFileSync(salida, `${JSON.stringify({ n: N, node: process.version, plataforma: `${os.platform()} ${os.arch()}`, filas }, null, 2)}\n`);
fs.rmSync(raiz, { recursive: true, force: true });
