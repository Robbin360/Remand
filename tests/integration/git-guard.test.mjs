// git-guard (capa 4): pre-push contra force-push a ramas protegidas y borrado de
// ramas; pre-commit contra secretos reales; convivencia con hooks existentes,
// husky y core.hooksPath; confirmación humana por variable o terminal.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buscarSecretos, evaluarPrePush, evaluarPreReceive, leerRefs, leerRefsServidor, globARegex } from '../../packages/git-guard/build/index.js';

const aqui = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(aqui, '..', '..', 'packages', 'cli', 'build', 'bin', 'remand-hook.js');
const MARCAS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'OPENCODE', 'CURSOR_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'REMAND_AGENTE', 'REMAND_GIT_CONFIRMAR'];

/** Directorios de Git en Windows: hooks y `sh` necesitan estar en PATH. */
const GIT_DIRS = (() => {
  if (process.platform !== 'win32') return [];
  const found = spawnSync('where', ['git'], { encoding: 'utf8' });
  const first = (found.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!first) return [];
  const dir = path.dirname(first);
  return [dir, path.resolve(dir, '..', 'bin'), path.resolve(dir, '..', 'usr', 'bin')];
})();

function repo(t, { instalar = true, antes } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-gg-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const dir = path.join(base, 'repo');
  const remoto = path.join(base, 'remoto.git');
  for (const d of [home, bin, dir]) fs.mkdirSync(d, { recursive: true });
  // `remand` en el PATH (lo usan los bloques de husky / core.hooksPath).
  // En Windows hacen falta los dos: los hooks corren con Git Bash (busca
  // `remand` sin extensión) y cmd/PowerShell buscan `remand.cmd`.
  fs.writeFileSync(path.join(bin, 'remand'), `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'remand.cmd'), `@echo off\r\n"${process.execPath}" "${BIN}" %*\r\n`);
  }
  const systemDirs = process.platform === 'win32'
    ? [
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'),
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'Wbem'),
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0'),
        ...GIT_DIRS,
      ]
    : ['/usr/local/bin', '/usr/bin', '/bin'];
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: [bin, path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    TMPDIR: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@e.com', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@e.com',
  };
  if (process.platform === 'win32') {
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows',
      ComSpec: process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    });
  }
  for (const m of MARCAS) delete env[m];
  const git = (args, extra = {}, cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  spawnSync('git', ['init', '-q', '--bare', remoto], { env });
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', remoto]);
  fs.writeFileSync(path.join(dir, 'a.txt'), '1\n');
  git(['add', '.']);
  git(['commit', '-qm', 'uno']);
  git(['push', '-q', 'origin', 'main']);
  if (antes) antes({ dir, git, base });
  const remand = (args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  if (instalar) {
    const r = remand(['init', '--solo', 'claude']);
    assert.equal(r.code, 0, r.out + r.err);
  }
  const commit = (archivo, contenido, extra) => {
    fs.writeFileSync(path.join(dir, archivo), contenido);
    git(['add', '-f', archivo]);
    return git(['commit', '-qm', `cambia ${archivo}`], extra);
  };
  return { base, dir, remoto, env, git, remand, commit };
}

// ---------------------------------------------------------------- unitarios

test('globs de ramas: release/* y release/**', () => {
  assert.ok(globARegex('release/*').test('release/1.2'));
  assert.ok(!globARegex('release/*').test('release/1.2/hotfix'));
  assert.ok(globARegex('release/**').test('release/1.2/hotfix'));
  assert.ok(!globARegex('main').test('main2'));
});

test('leerRefs y borrados: ramas y tags borrados piden persona', () => {
  const Z = '0'.repeat(40);
  const refs = leerRefs(`(delete) ${Z} refs/heads/vieja ${'a'.repeat(40)}\n(delete) ${Z} refs/tags/v1 ${'b'.repeat(40)}\nbasura\n`);
  assert.equal(refs.length, 2);
  const p = evaluarPrePush(os.tmpdir(), refs, ['main']);
  assert.deepEqual(p.map((x) => x.tipo), ['borrar-rama', 'borrar-ref']);
});

test('buscarSecretos: formatos reales sí, ejemplos y plantillas no', () => {
  const reales = [
    ['k.py', 'AWS="AKIAZ7QWERTYUIOPASDF"'],
    ['id', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['t.js', `const t = "ghp_${'A1b2C3d4E5'.repeat(4)}";`],
    ['s.rb', `Stripe.api_key = "sk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}"`],
    ['a.ts', `key: "sk-ant-api03-${'xY9_kLm2NpQ4rS6tUv8w'.repeat(2)}"`],
    ['.env', 'DATABASE_URL=postgres://u:p4ssw0rd@db/x'],
    ['config/.env.production', 'export API_KEY=abcdef123456'],
  ];
  for (const [ruta, texto] of reales) assert.ok(buscarSecretos(ruta, texto).length > 0, `${ruta}: ${texto}`);
  const falsos = [
    ['docs.md', 'AKIAIOSFODNN7EXAMPLE'],
    ['.env.example', 'API_KEY=changeme-please-123'],
    ['x.py', 'password = os.environ["PASSWORD"]'],
    ['x.ts', 'const key = "sk-test"'],
    ['.env', 'API_KEY=\nOTRA='],
    ['t.js', `"ghp_${'0'.repeat(36)}"`],
  ];
  for (const [ruta, texto] of falsos) assert.deepEqual(buscarSecretos(ruta, texto), [], `${ruta}: ${texto}`);
  const h = buscarSecretos('k.py', 'AKIAZ7QWERTYUIOPASDF')[0];
  assert.ok(!h.muestra.includes('QWERTYUIOP'), 'nunca se muestra el secreto entero');
});

// ---------------------------------------------------------------- pre-push

test('push normal y force-push a una rama no protegida pasan', (t) => {
  const r = repo(t);
  r.commit('a.txt', '2\n');
  assert.equal(r.git(['push', '-q', 'origin', 'main']).code, 0);
  r.git(['checkout', '-qb', 'feature']);
  r.commit('b.txt', 'b\n');
  assert.equal(r.git(['push', '-q', 'origin', 'feature']).code, 0);
  r.git(['commit', '-q', '--amend', '-m', 'reescrito']);
  const f = r.git(['push', '-q', '-f', 'origin', 'feature']);
  assert.equal(f.code, 0, f.err);
});

test('force-push a main / master / release/* se bloquea y el remoto no cambia', (t) => {
  const r = repo(t);
  const remotoAntes = r.git(['rev-parse', 'main'], {}, r.remoto).out.trim();
  r.git(['commit', '-q', '--amend', '-m', 'reescrito']);
  for (const args of [['push', '-f', 'origin', 'main'], ['push', 'origin', '+main'], ['push', '--force-with-lease', 'origin', 'main']]) {
    const p = r.git(args);
    assert.notEqual(p.code, 0, args.join(' '));
    assert.match(p.err, /push BLOQUEADO[\s\S]*reescribe la rama protegida 'main'/);
  }
  assert.equal(r.git(['rev-parse', 'main'], {}, r.remoto).out.trim(), remotoAntes);
  r.git(['checkout', '-qb', 'release/2.0']);
  assert.equal(r.git(['push', '-q', 'origin', 'release/2.0']).code, 0);
  r.git(['commit', '-q', '--amend', '-m', 'otra']);
  assert.notEqual(r.git(['push', '-q', '-f', 'origin', 'release/2.0']).code, 0);
});

test('force-push sin el commit remoto en el clon (otro empujó y no hiciste fetch) se bloquea', (t) => {
  const r = repo(t);
  const otro = path.join(r.base, 'otro');
  spawnSync('git', ['clone', '-q', '-b', 'main', r.remoto, otro], { env: r.env });
  fs.writeFileSync(path.join(otro, 'c.txt'), 'c\n');
  r.git(['add', '.'], {}, otro);
  r.git(['commit', '-qm', 'ajeno'], {}, otro);
  r.git(['push', '-q', '--no-verify', 'origin', 'main'], {}, otro);
  r.commit('a.txt', 'mío\n');
  const p = r.git(['push', '-f', 'origin', 'main']);
  assert.notEqual(p.code, 0);
  assert.match(p.err, /no está en este clon/);
});

test('borrar una rama remota necesita persona: variable sí, variable desde un agente no', (t) => {
  const r = repo(t);
  r.git(['push', '-q', 'origin', 'main:vieja']);
  for (const args of [['push', 'origin', '--delete', 'vieja'], ['push', 'origin', ':vieja']]) {
    const p = r.git(args);
    assert.notEqual(p.code, 0);
    assert.match(p.err, /borra la rama remota 'vieja'/);
  }
  for (const marca of ['CLAUDECODE', 'OPENCODE', 'CURSOR_AGENT', 'CODEX_SANDBOX']) {
    const p = r.git(['push', 'origin', '--delete', 'vieja'], { REMAND_GIT_CONFIRMAR: '1', [marca]: '1' });
    assert.notEqual(p.code, 0, marca);
    assert.match(p.err, new RegExp(`sesión de agente \\(${marca}\\)`));
  }
  assert.equal(r.git(['ls-remote', '--heads', 'origin', 'vieja']).out.trim() !== '', true);
  const ok = r.git(['push', 'origin', '--delete', 'vieja'], { REMAND_GIT_CONFIRMAR: '1' });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.err, /confirmado por una persona/);
  assert.equal(r.git(['ls-remote', '--heads', 'origin', 'vieja']).out.trim(), '');
});

test('ramas protegidas configurables en .remand/git-guard.json', (t) => {
  const r = repo(t);
  fs.writeFileSync(path.join(r.dir, '.remand', 'git-guard.json'), JSON.stringify({ ramasProtegidas: ['prod'] }));
  r.git(['commit', '-q', '--amend', '-m', 'reescrito']);
  assert.equal(r.git(['push', '-q', '-f', 'origin', 'main']).code, 0, 'main ya no está protegida');
  r.git(['push', '-q', 'origin', 'main:prod']);
  r.git(['commit', '-q', '--amend', '-m', 'otra vez']);
  assert.notEqual(r.git(['push', '-q', '-f', 'origin', 'main:prod']).code, 0);
});

test('terminal real (pty): el código correcto confirma, otro cancela', { skip: process.platform !== 'linux' && 'pty con script(1) de util-linux: sólo Linux' }, async (t) => {
  const r = repo(t);
  r.git(['push', '-q', 'origin', 'main:vieja']);
  const intentar = (correcto) =>
    new Promise((resolve) => {
      const c = spawn('script', ['-qec', 'git push origin --delete vieja', '/dev/null'], { cwd: r.dir, env: r.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let respondido = false;
      const timer = setTimeout(() => c.kill('SIGKILL'), 30_000);
      c.stdout.on('data', (d) => {
        out += d;
        const m = /escribe (\d{4}) y Enter/.exec(out);
        if (m && !respondido) {
          respondido = true;
          c.stdin.write(`${correcto ? m[1] : '0000'}\n`);
        }
      });
      c.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
  const mal = await intentar(false);
  assert.notEqual(mal.code, 0, mal.out);
  assert.match(mal.out, /Cancelado/);
  const bien = await intentar(true);
  assert.equal(bien.code, 0, bien.out);
  assert.match(bien.out, /Confirmado/);
  assert.equal(r.git(['ls-remote', '--heads', 'origin', 'vieja']).out.trim(), '');
});

test('hook existente encadenado: recibe la misma entrada y su rechazo cuenta', (t) => {
  const r = repo(t, {
    antes: ({ dir }) => {
      fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ncat > "${path.join(dir, '..', 'entrada.txt')}"\n[ -f "${path.join(dir, '..', 'rechazar')}" ] && exit 1\nexit 0\n`, { mode: 0o755 });
    },
  });
  r.commit('a.txt', '2\n');
  assert.equal(r.git(['push', '-q', 'origin', 'main']).code, 0);
  assert.match(fs.readFileSync(path.join(r.base, 'entrada.txt'), 'utf8'), /^refs\/heads\/main [0-9a-f]{40} refs\/heads\/main [0-9a-f]{40}\n$/);
  fs.writeFileSync(path.join(r.base, 'rechazar'), '');
  r.commit('a.txt', '3\n');
  assert.notEqual(r.git(['push', '-q', 'origin', 'main']).code, 0, 'el hook anterior sigue mandando');
});

test('si el binario de remand desaparece, el hook falla cerrado', (t) => {
  const r = repo(t);
  const hook = path.join(r.dir, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, fs.readFileSync(hook, 'utf8').replace(/^REMAND_JS=.*$/m, `REMAND_JS='${path.join(r.base, 'no-existe.js')}'`));
  r.commit('a.txt', '2\n');
  const p = r.git(['push', 'origin', 'main']);
  assert.notEqual(p.code, 0);
  assert.match(p.err, /no encuentro .*no-existe\.js/);
});

// ---------------------------------------------------------------- core.hooksPath / husky

test('husky 9 (core.hooksPath=.husky/_): bloque en .husky/pre-push, conserva el script y su stdin', (t) => {
  const r = repo(t, {
    antes: ({ dir, git }) => {
      fs.mkdirSync(path.join(dir, '.husky', '_'), { recursive: true });
      // stub que genera husky 9: corre .husky/<hook> con sh -e
      for (const h of ['pre-push', 'pre-commit']) fs.writeFileSync(path.join(dir, '.husky', '_', h), `#!/usr/bin/env sh\nexec sh -e "$(dirname "$0")/../${h}" "$@"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, '.husky', 'pre-push'), `cat > "${path.join(dir, '..', 'husky-entrada.txt')}"\necho "husky del equipo" >&2\n`);
      git(['config', 'core.hooksPath', '.husky/_']);
    },
  });
  const usuario = fs.readFileSync(path.join(r.dir, '.husky', 'pre-push'), 'utf8');
  assert.match(usuario, /# >>> remand git-guard/);
  assert.match(usuario, /husky del equipo/);
  assert.ok(!fs.existsSync(path.join(r.dir, '.git', 'hooks', 'pre-push')), 'no se escribe donde git no mira');
  assert.match(fs.readFileSync(path.join(r.dir, '.husky', '_', 'pre-push'), 'utf8'), /exec sh -e/, 'no se toca .husky/_');
  r.commit('a.txt', '2\n');
  const ok = r.git(['push', 'origin', 'main']);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.err, /husky del equipo/);
  assert.match(fs.readFileSync(path.join(r.base, 'husky-entrada.txt'), 'utf8'), /^refs\/heads\/main /, 'el script de husky recibe la entrada de git');
  r.git(['commit', '-q', '--amend', '-m', 'x']);
  assert.notEqual(r.git(['push', '-f', 'origin', 'main']).code, 0);
  assert.equal(r.remand(['doctor']).code, 0);
  // idempotente y reversible
  assert.equal(r.remand(['init', '--solo', 'claude']).code, 0);
  assert.equal(fs.readFileSync(path.join(r.dir, '.husky', 'pre-push'), 'utf8'), usuario);
  assert.equal(r.remand(['uninstall']).code, 0);
  assert.equal(fs.readFileSync(path.join(r.dir, '.husky', 'pre-push'), 'utf8'), `cat > "${path.join(r.dir, '..', 'husky-entrada.txt')}"\necho "husky del equipo" >&2\n`);
  assert.ok(!fs.existsSync(path.join(r.dir, '.husky', 'pre-commit')), 'el pre-commit que creó init se borra');
});

test('core.hooksPath fuera del repo: no se instala ahí y doctor avisa', (t) => {
  let global;
  const r = repo(t, {
    antes: ({ base, git }) => {
      global = path.join(base, 'hooks-globales');
      fs.mkdirSync(global);
      git(['config', 'core.hooksPath', global]);
    },
  });
  assert.deepEqual(fs.readdirSync(global), []);
  const d = r.remand(['doctor']);
  assert.match(d.out, /apunta fuera del repo/);
});

// ---------------------------------------------------------------- pre-commit

test('pre-commit: secreto real bloqueado; ejemplo pasa; secretos:false y secretosIgnorar', (t) => {
  const r = repo(t);
  const c = r.commit('config.py', 'KEY = "AKIAZ7QWERTYUIOPASDF"\n');
  assert.notEqual(c.code, 0);
  assert.match(c.err, /commit BLOQUEADO[\s\S]*config\.py:1 {2}AWS access key/);
  assert.ok(!c.err.includes('AKIAZ7QWERTYUIOPASDF'));
  r.git(['restore', '--staged', 'config.py']);
  assert.equal(r.commit('docs.md', 'Ejemplo: AKIAIOSFODNN7EXAMPLE\n').code, 0);
  assert.notEqual(r.commit('.env', 'TOKEN=abcdefgh12345\n').code, 0);
  r.git(['rm', '-q', '--cached', '.env']);
  fs.writeFileSync(path.join(r.dir, '.remand', 'git-guard.json'), JSON.stringify({ secretosIgnorar: ['tests/fixtures/**'] }));
  fs.mkdirSync(path.join(r.dir, 'tests', 'fixtures'), { recursive: true });
  assert.equal(r.commit('tests/fixtures/key.pem', '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n').code, 0);
  fs.writeFileSync(path.join(r.dir, '.remand', 'git-guard.json'), JSON.stringify({ secretos: false }));
  assert.equal(r.commit('config.py', 'KEY = "AKIAZ7QWERTYUIOPASDF"\n').code, 0);
});

test('init --sin-secretos deja el pre-commit sin chequeo de secretos', (t) => {
  const r = repo(t, { instalar: false });
  assert.equal(r.remand(['init', '--solo', 'claude', '--sin-secretos']).code, 0);
  assert.equal(r.commit('config.py', 'KEY = "AKIAZ7QWERTYUIOPASDF"\n').code, 0);
});

// ---------------------------------------------------------------- pre-receive (servidor)

test('pre-receive: parsea old/new/ref y rechaza borrados, ramas protegidas reescritas y tags movidos', (t) => {
  const r = repo(t);
  const viejo = r.git(['rev-parse', 'main']).out.trim();
  r.commit('a.txt', '2\n');
  const nuevo = r.git(['rev-parse', 'HEAD']).out.trim();
  const refs = leerRefsServidor(`${viejo} ${nuevo} refs/heads/main\n${nuevo} ${'0'.repeat(40)} refs/tags/v1\n${nuevo} ${viejo} refs/tags/v2\nbasura\n`);
  assert.equal(refs.length, 3);
  const p = evaluarPreReceive(r.dir, refs, ['main']);
  assert.deepEqual(p.map((x) => x.tipo), ['borrar-ref', 'force-tag']);
  const ff = evaluarPreReceive(r.dir, leerRefsServidor(`${viejo} ${nuevo} refs/heads/main\n`), ['main']);
  assert.deepEqual(ff, []);
});

test('pre-receive en el remoto frena --no-verify y otro clon; lo normal pasa; instalación idempotente', (t) => {
  const r = repo(t);
  const instalar = r.remand(['git-guard', 'servidor', r.remoto]);
  assert.equal(instalar.code, 0, instalar.out + instalar.err);
  assert.match(instalar.out, /pre-receive creado/);
  assert.equal(r.remand(['git-guard', 'servidor', r.remoto]).code, 0);
  assert.match(r.remand(['git-guard', 'servidor', r.remoto]).out, /sin-cambios/);

  r.commit('a.txt', '2\n');
  assert.equal(r.git(['push', 'origin', 'main']).code, 0, 'fast-forward normal');
  r.git(['checkout', '-qb', 'feature']);
  r.commit('b.txt', 'b\n');
  assert.equal(r.git(['push', '-q', 'origin', 'feature']).code, 0);
  r.git(['commit', '-q', '--amend', '-m', 'feature reescrita']);
  assert.equal(r.git(['push', '--no-verify', '-f', 'origin', 'feature']).code, 0, 'una rama no protegida sí se puede reescribir');

  r.git(['checkout', '-q', 'main']);
  const remotoAntes = r.git(['rev-parse', 'main'], {}, r.remoto).out.trim();
  r.git(['commit', '-q', '--amend', '-m', 'main reescrito']);
  const force = r.git(['push', '--no-verify', '-f', 'origin', 'main']);
  assert.notEqual(force.code, 0, force.out + force.err);
  assert.match(force.err, /push RECHAZADO por el servidor[\s\S]*reescribe la rama protegida 'main'/);
  assert.equal(r.git(['rev-parse', 'main'], {}, r.remoto).out.trim(), remotoAntes);

  const borrar = r.git(['push', '--no-verify', 'origin', '--delete', 'feature']);
  assert.notEqual(borrar.code, 0);
  assert.match(borrar.err, /borra el ref 'refs\/heads\/feature'/);
  assert.notEqual(r.git(['ls-remote', '--heads', 'origin', 'feature']).out.trim(), '');

  r.git(['tag', 'v1']);
  assert.equal(r.git(['push', '-q', 'origin', 'v1']).code, 0);
  r.git(['commit', '-q', '--amend', '-m', 'otro']);
  r.git(['tag', '-f', 'v1']);
  const tag = r.git(['push', '--no-verify', '-f', 'origin', 'v1']);
  assert.notEqual(tag.code, 0);
  assert.match(tag.err, /mueve el tag 'v1'/);

  // Otro clon, sin hooks de Remand: el servidor aplica la misma regla.
  const otro = path.join(r.base, 'otro');
  spawnSync('git', ['clone', '-q', '-b', 'main', r.remoto, otro], { env: r.env });
  r.git(['config', 'user.email', 'p@e.com'], {}, otro);
  r.git(['config', 'user.name', 'P'], {}, otro);
  fs.writeFileSync(path.join(otro, 'c.txt'), 'c\n');
  r.git(['add', '.'], {}, otro);
  r.git(['commit', '-qm', 'desde otro clon'], {}, otro);
  const ffOtro = r.git(['push', 'origin', 'HEAD:main'], {}, otro);
  assert.equal(ffOtro.code, 0, `el otro clon puede hacer fast-forward: ${ffOtro.out}\n${ffOtro.err}`);
  r.git(['commit', '-q', '--amend', '-m', 'reescrito desde otro clon'], {}, otro);
  assert.notEqual(r.git(['push', '-f', 'origin', 'HEAD:main'], {}, otro).code, 0);
});

test('pre-receive existente se conserva, recibe la misma entrada y su rechazo cuenta', (t) => {
  const r = repo(t);
  const anterior = path.join(r.remoto, 'hooks', 'pre-receive');
  fs.writeFileSync(anterior, `#!/bin/sh\ncat > "${path.join(r.base, 'entrada-servidor.txt')}"\n[ -f "${path.join(r.base, 'rechazar-servidor')}" ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const instalar = r.remand(['git-guard', 'servidor', r.remoto]);
  assert.equal(instalar.code, 0, instalar.out + instalar.err);
  assert.match(instalar.out, /encadenado/);
  r.commit('a.txt', '2\n');
  assert.equal(r.git(['push', 'origin', 'main']).code, 0);
  assert.match(fs.readFileSync(path.join(r.base, 'entrada-servidor.txt'), 'utf8'), /^[0-9a-f]{40} [0-9a-f]{40} refs\/heads\/main\n$/);
  r.commit('a.txt', '3\n');
  fs.writeFileSync(path.join(r.base, 'rechazar-servidor'), '');
  assert.notEqual(r.git(['push', 'origin', 'main']).code, 0, 'el hook anterior sigue mandando');
});
