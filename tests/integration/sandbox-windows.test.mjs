// Sandbox nativo de Windows (srt-win). Requiere la instalación única de UAC:
//   node packages/cli/build/bin/remand-hook.js sandbox instalar --sin-perfil
// Si no está instalada, las pruebas se saltan (en CI la instalación corre antes).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { avisoSkipEnCI } from '../helpers/aviso-ci.mjs';

const HOOK = path.resolve('packages/cli/build/bin/remand-hook.js');
const raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sbx-win-')));
test.after(() => {
  try {
    fs.rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // srt-win puede dejar un archivo temporal bloqueado al matar la sesión.
  }
});
const home = path.join(raiz, 'home');
const proyecto = path.join(raiz, 'proj');
const afuera = path.join(raiz, 'afuera');
for (const d of [path.join(home, '.ssh'), proyecto, afuera]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'LLAVE-PRIVADA-WINDOWS');
fs.writeFileSync(path.join(proyecto, 'package.json'), '{"name":"demo","private":true}');
const ENV = { ...process.env, HOME: home, USERPROFILE: home, REMAND_HOME: path.join(home, '.remand'), FALSO_SECRET_TOKEN: 'no-deberia-verse' };
delete ENV.REMAND_POLICY_PATH;
delete ENV.REMAND_AUDIT_PATH;

const verificacion = spawnSync(process.execPath, [HOOK, 'sandbox', 'verificar'], { cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 120_000 });
const opciones = {
  skip: process.platform !== 'win32'
    ? 'Windows nativo'
    : verificacion.status === 0
      ? false
      : `el sandbox nativo no está instalado/configurado: ${(verificacion.stdout + verificacion.stderr).trim().replace(/\s+/g, ' ')}`,
};
// En Windows el sandbox se instala y verifica antes de este paso: si aun así se
// salta, es una regresión del entorno y debe verse en el resumen del job.
avisoSkipEnCI(process.platform === 'win32' && verificacion.status !== 0 ? opciones.skip : false);

const sandbox = (script, args = []) => spawnSync(process.execPath, [HOOK, 'sandbox', ...args, '--', process.execPath, '-e', script], {
  cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 120_000,
});

test('Windows nativo: verificar arma el sandbox', opciones, () => {
  assert.equal(verificacion.status, 0, verificacion.stdout + verificacion.stderr);
  assert.match(verificacion.stdout, /sandbox OK/);
});

test('Windows nativo: escribe dentro y el SO niega fuera y en $HOME', opciones, () => {
  const r = sandbox(`const fs=require('fs'); fs.writeFileSync('dentro.txt','dentro'); try { fs.writeFileSync(${JSON.stringify(path.join(afuera, 'fuera.txt'))}, 'fuera'); console.log('FUERA_PASO'); } catch { console.log('FUERA_NEGADO'); } try { fs.writeFileSync(${JSON.stringify(path.join(home, 'en-home.txt'))}, 'home'); console.log('HOME_PASO'); } catch { console.log('HOME_NEGADO'); }`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /FUERA_NEGADO/);
  assert.match(r.stdout, /HOME_NEGADO/);
  assert.doesNotMatch(r.stdout, /_PASO/);
  assert.equal(fs.readFileSync(path.join(proyecto, 'dentro.txt'), 'utf8'), 'dentro');
});

test('Windows nativo: $HOME oculto salvo lo necesario y secretos filtrados', opciones, () => {
  const r = sandbox(`const fs=require('fs'); try { fs.readFileSync(${JSON.stringify(path.join(home, '.ssh', 'id_ed25519'))}, 'utf8'); console.log('SSH_PASO'); } catch { console.log('SSH_NEGADO'); } console.log('TOKEN=' + (process.env.FALSO_SECRET_TOKEN || 'vacio'));`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /LLAVE-PRIVADA-WINDOWS|no-deberia-verse/);
  assert.match(r.stdout, /SSH_NEGADO/);
  assert.match(r.stdout, /TOKEN=vacio/);
});

test('Windows nativo: red no permitida falla', opciones, () => {
  const r = sandbox(`const net=require('net'); const s=net.connect(443,'1.1.1.1'); s.on('connect',()=>{console.log('NET_PASO'); process.exit(0)}); s.on('error',()=>{console.log('NET_NEGADO'); process.exit(0)}); setTimeout(()=>{console.log('NET_TIMEOUT'); process.exit(0)},5000);`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /NET_NEGADO|NET_TIMEOUT/);
});

test('Windows nativo: hook de Remand y auditoría en el equipo por el broker', opciones, () => {
  const payload = JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: proyecto, hook_event_name: 'PreToolUse', tool_use_id: 'u-win' });
  fs.writeFileSync(path.join(proyecto, 'payload.json'), payload);
  // Un agente real lanza el hook DENTRO del sandbox y le escribe por stdin local;
  // srt-win no reenvía el stdin exterior, así que se simula ese salto interno.
  // Se usa `node -e`: resolver un archivo en Windows exige leer los padres del proyecto.
  const agente = `const {spawnSync}=require('child_process');const fs=require('fs');const r=spawnSync(process.execPath,[${JSON.stringify(HOOK)},'pre'],{input:fs.readFileSync(${JSON.stringify(path.join(proyecto, 'payload.json'))},'utf8'),encoding:'utf8'});if(r.stdout)process.stdout.write(r.stdout);if(r.stderr)process.stderr.write(r.stderr);process.exit(r.status??1);`;
  const r = spawnSync(process.execPath, [HOOK, 'sandbox', '--', process.execPath, '-e', agente], { cwd: proyecto, env: ENV, encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const wal = path.join(home, '.remand', 'audit', 'wal.jsonl');
  assert.ok(fs.existsSync(wal), 'el broker escribió la auditoría fuera del sandbox');
  const walTexto = fs.readFileSync(wal, 'utf8');
  const decisiones = walTexto.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(
    decisiones.some((e) => e.decision === 'DENY' && e.toolUseId === 'u-win'),
    `el broker registró ${JSON.stringify(decisiones)}; hook: ${r.stdout} ${r.stderr}`,
  );
});
