#!/usr/bin/env node
// Empaqueta el CLI en un tarball instalable SIN publicar nada:
//
//   npm run empaquetar            -> ./remand-<versión>.tgz
//   node scripts/empaquetar-cli.mjs --destino /tmp/x
//   node scripts/empaquetar-cli.mjs --publicar --destino dist
//
// Por defecto el paquete generado es `private: true`: `npm publish` se niega a
// subirlo. Con `--publicar` se quita `private`, se agregan los metadatos de npm
// (repository/homepage/bugs/keywords) y `publishConfig.provenance`, que es lo
// que consume el workflow de publicación.
//
// 1. compila el monorepo (tsc -b);
// 2. junta packages/cli y sus paquetes @remand/* en un solo archivo con esbuild
//    (dist/remand.js), así el tarball no depende de paquetes que no están en npm;
// 3. arma una carpeta de paquete `remand` (bin: remand y reins-hook) con el plugin
//    de OpenCode, README, LICENSE y NOTICE;
// 4. corre `npm pack` en esa carpeta.
//
// El package.json generado es `private: true` salvo con `--publicar`: `npm publish`
// se niega a subir el de por defecto.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (f) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const destino = path.resolve(arg('--destino') ?? raiz);
const publicar = process.argv.includes('--publicar');
const cli = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8'));
const version = cli.version;
const staging = path.join(raiz, 'packages', 'cli', 'paquete');
// sandbox-runtime no se mete en el bundle: busca sus binarios (seccomp) junto a su
// paquete. Queda como dependencia normal del tarball (Apache-2.0, versión fija).
const sandbox = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'sandbox', 'package.json'), 'utf8'));
const externas = { '@anthropic-ai/sandbox-runtime': sandbox.dependencies['@anthropic-ai/sandbox-runtime'] };

if (!process.argv.includes('--sin-compilar')) {
  execFileSync(process.execPath, [path.join(raiz, 'node_modules', 'typescript', 'bin', 'tsc'), '-b'], { cwd: raiz, stdio: 'inherit' });
}

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(path.join(staging, 'dist'), { recursive: true });

await build({
  entryPoints: [path.join(raiz, 'packages', 'cli', 'build', 'bin', 'reins-hook.js')],
  outfile: path.join(staging, 'dist', 'remand.js'),
  bundle: true,
  external: Object.keys(externas),
  platform: 'node',
  format: 'esm',
  target: 'node18',
  // Un solo archivo: los import() dinámicos del CLI quedan dentro del bundle.
  splitting: false,
  define: { __REMAND_VERSION__: JSON.stringify(version) },
  banner: {
    js: "import { createRequire as __remandCreateRequire } from 'node:module';\nconst require = __remandCreateRequire(import.meta.url);",
  },
  legalComments: 'none',
  logLevel: 'warning',
});
fs.chmodSync(path.join(staging, 'dist', 'remand.js'), 0o755);

// Archivos que el CLI lee en tiempo de ejecución, junto al bundle.
fs.copyFileSync(path.join(raiz, 'packages', 'opencode', 'remand-opencode.js'), path.join(staging, 'dist', 'remand-opencode.js'));
for (const f of ['README.md', 'LICENSE', 'NOTICE']) {
  if (fs.existsSync(path.join(raiz, f))) fs.copyFileSync(path.join(raiz, f), path.join(staging, f));
}

const paquete = {
  name: 'remand',
  version,
  description: 'Remand: capa de seguridad para agentes de código (Claude Code, OpenCode, Cursor, Codex). Hook, sandbox, bóveda, git-guard y deshacer.',
  type: 'module',
  license: cli.license ?? 'Apache-2.0',
  // El tarball por defecto no se puede publicar por accidente; --publicar lo abre.
  ...(publicar ? {} : { private: true }),
  bin: { remand: 'dist/remand.js', 'reins-hook': 'dist/remand.js' },
  files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
  dependencies: externas,
  repository: { type: 'git', url: 'git+https://github.com/Robbin360/Remand-mcp.git' },
  homepage: 'https://github.com/Robbin360/Remand-mcp#readme',
  bugs: { url: 'https://github.com/Robbin360/Remand-mcp/issues' },
  keywords: ['security', 'ai-agents', 'claude-code', 'codex', 'cursor', 'opencode', 'sandbox', 'guardrails', 'secrets', 'undo'],
  ...(publicar ? { publishConfig: { access: 'public', provenance: true } } : {}),
  // remand sandbox (sandbox-runtime) pide Node 22.12+; el resto anda desde Node 20.
  engines: { node: '>=20' },
};
fs.writeFileSync(path.join(staging, 'package.json'), `${JSON.stringify(paquete, null, 2)}\n`);

fs.mkdirSync(destino, { recursive: true });
// En Windows `npm` es un shim .cmd que spawnSync no ejecuta sin shell. Si
// existe, invocamos el CLI de npm con el propio Node; si no, usamos el shim.
const npmCli = [
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => fs.existsSync(p));
const npmArgs = ['pack', '--pack-destination', destino, '--silent'];
const salida = (npmCli
  ? execFileSync(process.execPath, [npmCli, ...npmArgs], { cwd: staging, encoding: 'utf8' })
  : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: staging, encoding: 'utf8', shell: process.platform === 'win32' })
).trim().split('\n').pop();
const tgz = path.join(destino, salida);
const kb = (fs.statSync(tgz).size / 1024).toFixed(0);
console.log(`listo: ${tgz} (${kb} KB)`);
if (publicar) {
  console.log(`publicar: npm publish ${tgz} --provenance --access public`);
} else {
  console.log(`probar: npm install -g --prefix /tmp/remand-prueba ${tgz} && /tmp/remand-prueba/bin/remand doctor`);
}
