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
// 2. junta packages/cli, sus paquetes @remand/* y @anthropic-ai/sandbox-runtime
//    (con zod 4.6.7 y sus dependencias) en un solo archivo con esbuild
//    (dist/remand.js): el tarball no tiene dependencias de runtime;
// 3. copia los binarios que sandbox-runtime busca junto al bundle en
//    dist/vendor (apply-seccomp x64/arm64, agente Java del proxy y srt-win x64/arm64);
// 4. arma una carpeta de paquete `remand` (bin: remand) con el
//    plugin de OpenCode, README, LICENSE y NOTICE;
// 5. corre `npm pack` en esa carpeta.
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
const srtRaiz = path.join(raiz, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
const srt = JSON.parse(fs.readFileSync(path.join(srtRaiz, 'package.json'), 'utf8'));
const zodRaiz = path.join(raiz, 'node_modules', 'zod');
const zodVersion = JSON.parse(fs.readFileSync(path.join(zodRaiz, 'package.json'), 'utf8')).version;
const [zodMayor, zodMenor, zodParche] = zodVersion.split('.').map(Number);
// GHSA-mrhx-c7xc-m3w5: zod <4.6.6 agota memoria al validar colecciones enormes.
if (!(zodMayor > 4 || (zodMayor === 4 && (zodMenor > 6 || (zodMenor === 6 && zodParche >= 6))))) {
  throw new Error(`zod ${zodVersion} en node_modules es vulnerable (se necesita >=4.6.6); corre npm install`);
}

if (!process.argv.includes('--sin-compilar')) {
  execFileSync(process.execPath, [path.join(raiz, 'node_modules', 'typescript', 'bin', 'tsc'), '-b'], { cwd: raiz, stdio: 'inherit' });
}

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(path.join(staging, 'dist'), { recursive: true });

const buildResult = await build({
  entryPoints: [path.join(raiz, 'packages', 'cli', 'build', 'bin', 'remand-hook.js')],
  outfile: path.join(staging, 'dist', 'remand.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  metafile: true,
  // Un solo archivo: los import() dinámicos del CLI quedan dentro del bundle.
  splitting: false,
  define: { __REMAND_VERSION__: JSON.stringify(version) },
  // sandbox-runtime declara zod ^3.25, pero zod 3.x tiene una vulnerabilidad
  // alta (GHSA-mrhx-c7xc-m3w5) y su rango vulnerable es <4.6.6. El código usa
  // zod/v3, que zod 4 sigue exportando: se fuerza la copia 4.6.7 del monorepo.
  alias: { zod: zodRaiz },
  banner: {
    js: "import { createRequire as __remandCreateRequire } from 'node:module';\nconst require = __remandCreateRequire(import.meta.url);",
  },
  legalComments: 'none',
  logLevel: 'warning',
});
const entradas = Object.keys(buildResult.metafile.inputs).map((p) => p.replaceAll('\\', '/'));
const zodAnidado = entradas.filter((p) => p.includes('sandbox-runtime/node_modules/zod'));
if (zodAnidado.length > 0) throw new Error(`el bundle incluyó el zod anidado de sandbox-runtime: ${zodAnidado[0]}`);
if (!entradas.some((p) => /(^|\/)node_modules\/zod\//.test(p))) throw new Error('el bundle no incluyó zod');
fs.chmodSync(path.join(staging, 'dist', 'remand.js'), 0o755);

// Archivos que el CLI lee en tiempo de ejecución, junto al bundle.
fs.copyFileSync(path.join(raiz, 'packages', 'opencode', 'remand-opencode.js'), path.join(staging, 'dist', 'remand-opencode.js'));

// sandbox-runtime busca vendor/ junto al bundle (dist/vendor): apply-seccomp
// para Linux, el agente Java del proxy y srt-win (sandbox nativo de Windows).
const vendorDestino = path.join(staging, 'dist', 'vendor');
for (const relativa of ['seccomp', 'java-proxy-agent', 'srt-win']) {
  fs.cpSync(path.join(srtRaiz, 'vendor', relativa), path.join(vendorDestino, relativa), {
    recursive: true,
    filter: (origen) => fs.statSync(origen).isDirectory() || !origen.endsWith('.ts'),
  });
}
for (const relativa of ['seccomp/x64/apply-seccomp', 'seccomp/arm64/apply-seccomp']) {
  fs.chmodSync(path.join(vendorDestino, relativa), 0o755);
}

for (const f of ['README.md', 'LICENSE', 'NOTICE']) {
  if (fs.existsSync(path.join(raiz, f))) fs.copyFileSync(path.join(raiz, f), path.join(staging, f));
}

const paquete = {
  name: 'remand',
  version,
  description: 'Local guardrails for coding agents: policy, sandbox and undo.',
  type: 'module',
  license: cli.license ?? 'Apache-2.0',
  // El tarball por defecto no se puede publicar por accidente; --publicar lo abre.
  ...(publicar ? {} : { private: true }),
  bin: { remand: 'dist/remand.js' },
  files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
  repository: { type: 'git', url: 'git+https://github.com/Robbin360/remand.git' },
  homepage: 'https://github.com/Robbin360/remand#readme',
  bugs: { url: 'https://github.com/Robbin360/remand/issues' },
  keywords: [
    'ai-agent-security',
    'agent-guardrails',
    'agent-sandbox',
    'coding-agent',
    'claude-code',
    'codex-cli',
    'cursor',
    'opencode',
    'destructive-command-guard',
    'policy-engine',
    'audit-log',
    'undo',
    'bubblewrap',
    'seatbelt',
  ],
  ...(publicar ? { publishConfig: { access: 'public', provenance: true } } : {}),
  // sandbox-runtime (incluido en el bundle, versión fija abajo) exige Node 22.12+.
  engines: { node: '>=22.12.0' },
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
console.log(`sandbox-runtime incluido en el bundle: ${srt.version}`);
if (publicar) {
  console.log(`publicar: npm publish ${tgz} --provenance --access public`);
} else {
  console.log(`probar: npm install -g --prefix /tmp/remand-prueba ${tgz} && /tmp/remand-prueba/bin/remand doctor`);
}
