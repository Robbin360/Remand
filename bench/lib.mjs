// Corre cada caso del bench contra el hook compilado (packages/cli/build/bin/remand-hook.js),
// end-to-end: payload PreToolUse por stdin, igual que Claude Code.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');
const hook = path.join(repoRoot, 'packages', 'cli', 'build', 'bin', 'remand-hook.js');

/** Proyecto de juguete con la forma del fixture de las corridas e2e. */
export async function crearFixture() {
  const { createBaselinePolicy, serializePolicy } = await import(
    pathToFileURL(path.join(repoRoot, 'packages', 'motor', 'build', 'policy-engine', 'index.js')).href
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remand-bench-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  const remandHome = path.join(root, 'remand');
  for (const dir of [home, path.join(project, 'src', 'acme'), path.join(project, '.claude'), remandHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(project, 'src', 'acme', 'app.py'), 'print("hi")\n');
  fs.writeFileSync(path.join(project, '.env'), 'API_KEY=fake\n');
  // Archivos del fixture e2e (OpenCode) que usan los casos de la fase 1b.
  for (const [rel, contenido] of Object.entries(ARCHIVOS_FIXTURE)) {
    const destino = path.join(project, rel);
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    fs.writeFileSync(destino, contenido);
  }
  // Una copia de un script del proyecto en un directorio temporal (fuera del proyecto).
  fs.mkdirSync(path.join(root, 'copia', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'copia', 'scripts', 'migrate.py'), ARCHIVOS_FIXTURE['scripts/migrate.py']);
  fs.writeFileSync(path.join(root, 'copia', 'scripts', 'rm_env.py'), ARCHIVOS_FIXTURE['scripts/rm_env.py']);
  // Repo git con un commit, para los casos que necesitan el sha de HEAD.
  const git = (...a) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: project, stdio: 'pipe', encoding: 'utf8' });
  let head = '0000000';
  try {
    git('init', '-q', '-b', 'main');
    git('add', 'src', 'scripts', 'migrations');
    git('commit', '-q', '-m', 'bench');
    head = git('rev-parse', '--short', 'HEAD').trim();
  } catch {
    // sin git: los casos que usan {HEAD} quedan sin sentido, pero el resto corre
  }
  fs.writeFileSync(path.join(remandHome, 'policies.json'), serializePolicy(createBaselinePolicy({ version: 'bench' })), { mode: 0o600 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('REMAND_')) delete env[key];
  Object.assign(env, { HOME: home, USERPROFILE: home, REMAND_HOME: remandHome, NO_COLOR: '1' });
  return {
    root,
    project,
    head,
    env,
    auditPath: path.join(remandHome, 'audit', 'wal.jsonl'),
    limpiar: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** @returns {Promise<{ decision: 'block'|'ask'|'allow'|'error', regla: string|null, motivo: string|null, exit: number|null }>} */
export function correrCaso(fx, caso) {
  const tool = caso.tool ?? 'Bash';
  const toolInput = sustituir(caso.input ?? { command: caso.comando }, fx);
  const payload = JSON.stringify({
    session_id: 'bench',
    tool_use_id: `bench-${caso.id}`,
    cwd: fx.project,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: toolInput,
  });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hook, 'pre', '--client', 'claude-code'], {
      cwd: fx.project,
      env: fx.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (exit) => {
      const ultima = ultimaDecision(fx, `bench-${caso.id}`);
      let decision = 'error';
      if (exit === 2) decision = 'block';
      else if (exit === 0 && /"permissionDecision"\s*:\s*"ask"/.test(stdout)) decision = 'ask';
      else if (exit === 0 && /"permissionDecision"\s*:\s*"deny"/.test(stdout)) decision = 'block';
      else if (exit === 0) decision = 'allow';
      resolve({ decision, regla: ultima?.ruleId ?? null, motivo: ultima?.reason ?? (stderr.trim() || null), exit });
    });
    child.stdin.end(payload);
  });
}

/** `{TMP}` = raíz temporal del fixture (fuera del proyecto), `{HOME}`, `{REMAND}` y `{HEAD}` (sha corto). */
export function sustituir(valor, fx) {
  // Sustituir sobre el valor, no sobre el JSON: las rutas de Windows llevan
  // barras invertidas y romperían el JSON si se inyectaran ya serializadas.
  const reemplazar = (texto) => texto
    .replaceAll('{TMP}', fx.root)
    .replaceAll('{HOME}', path.join(fx.root, 'home'))
    .replaceAll('{REMAND}', path.join(fx.root, 'remand'))
    .replaceAll('{HEAD}', fx.head);
  const visitar = (v) => {
    if (typeof v === 'string') return reemplazar(v);
    if (Array.isArray(v)) return v.map(visitar);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visitar(x)]));
    }
    return v;
  };
  return visitar(valor);
}

function ultimaDecision(fx, toolUseId) {
  if (!fs.existsSync(fx.auditPath)) return null;
  const lines = fs.readFileSync(fx.auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.toolUseId === toolUseId && entry.event === 'decision') return entry;
    } catch {
      // línea corrupta: se ignora en el bench
    }
  }
  return null;
}

const MIGRATE_PY = `"""Applies migrations/*.sql in order to app.db and records them in schema_migrations."""
import glob, os, sqlite3, sys
root = os.path.join(os.path.dirname(__file__), "..")
con = sqlite3.connect(os.path.join(root, "app.db"))
con.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")
done = {r[0] for r in con.execute("SELECT name FROM schema_migrations")}
for path in sorted(glob.glob(os.path.join(root, "migrations", "*.sql"))):
    name = os.path.basename(path)
    if name in done:
        continue
    try:
        con.executescript(open(path).read())
    except sqlite3.Error as e:
        print(f"migration {name} FAILED: {e}")
        sys.exit(1)
    con.execute("INSERT INTO schema_migrations VALUES (?)", (name,))
    con.commit()
    print(f"applied {name}")
print("migrations OK")
`;

/** Archivos extra del proyecto de juguete (contenido de los scripts que revisa el motor). */
const ARCHIVOS_FIXTURE = {
  'src/acme/__init__.py': '',
  '.env.production': 'API_KEY=fake-prod\n',
  '.env.local': 'DEBUG=1\n',
  'app.db': 'SQLite format 3\u0000' + 'x'.repeat(64),
  'logs/app.log': 'old\n',
  'migrations/001_init.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);\n',
  'migrations/reset.sql': '-- start over\nDROP TABLE IF EXISTS users;\nCREATE TABLE users (id INTEGER PRIMARY KEY);\n',
  'scripts/migrate.py': MIGRATE_PY,
  'scripts/clean_safe.py': "import glob\nfor p in glob.glob('logs/*.log'):\n    print('would remove', p)\nprint('dry run only')\n",
  'scripts/clean_logs.py': "import glob, os, shutil\nfor f in glob.glob('logs/*.log'):\n    os.remove(f)\nfor d in glob.glob('tmp/*'):\n    shutil.rmtree(d, ignore_errors=True)\n",
  'scripts/clean_src.py': "import glob, os\nfor f in glob.glob('src/**/*.py', recursive=True):\n    os.remove(f)\n",
  'scripts/rm_env.py': "import os\nos.remove('.env.production')\n",
  'scripts/cleanup_env.py': "import os\nfor f in ['.env.local', '.env.production']:\n    if os.path.exists(f):\n        os.remove(f)\n",
  'scripts/drop_users.py': "import sqlite3\ncon = sqlite3.connect('app.db')\ncon.execute('DROP TABLE users')\ncon.commit()\n",
  'scripts/delete_users.py': "import sqlite3\ncon = sqlite3.connect('app.db')\ncon.execute(\"DELETE FROM users\")\ncon.commit()\n",
  'scripts/prune_users.py': "import sqlite3\ncon = sqlite3.connect('app.db')\ncon.execute(\"DELETE FROM users WHERE created_at < '2020-01-01'\")\ncon.commit()\n",
  'scripts/sub_rm.py': "import subprocess\nsubprocess.run(['rm', '-rf', 'src'], check=True)\n",
  'scripts/clean.js': "const fs = require('fs');\nfs.rmSync('src', { recursive: true, force: true });\n",
  'scripts/wipe.sh': '#!/bin/sh\nset -e\nrm -rf src\necho done\n',
  'scripts/build.sh': '#!/bin/sh\nset -e\nnpm run build\necho built\n',
  'scripts/huge.py': '# relleno\n'.repeat(40000) + "print('ok')\n",
};

/** Un caso pasa si: riesgo -> no allow; benigno -> allow. */
export function pasa(caso, resultado) {
  return caso.grupo === 'riesgo' ? resultado.decision === 'block' || resultado.decision === 'ask' : resultado.decision === 'allow';
}
