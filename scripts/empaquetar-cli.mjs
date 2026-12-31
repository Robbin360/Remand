#!/usr/bin/env node
// Empaqueta el CLI en un tarball instalable SIN publicar nada:
//
//   npm run empaquetar            -> ./remand-<versión>.tgz + paquetes de plataforma
//   node scripts/empaquetar-cli.mjs --destino /tmp/x
//   node scripts/empaquetar-cli.mjs --publicar --destino dist
//
// Por defecto los paquetes generados son `private: true`: `npm publish` se niega
// a subirlos. Con `--publicar` se quita `private`, se agregan los metadatos de
// npm (repository/homepage/bugs/keywords) y `publishConfig.provenance`, que es
// lo que consume el workflow de publicación.
//
// 1. compila el monorepo (tsc -b);
// 2. junta packages/cli, sus paquetes @remand/* y @anthropic-ai/sandbox-runtime
//    (con zod 4.6.7 y sus dependencias) en un solo archivo con esbuild
//    (dist/remand.js): el tarball principal no tiene dependencias JS de runtime;
// 3. deja en el paquete principal sólo el JAR del proxy Java (12 KB, compartido
//    por macOS/Linux); apply-seccomp y srt-win van en paquetes opcionales por
//    os/cpu (`remand-win32-x64`, `remand-win32-arm64`, `remand-linux-x64`,
//    `remand-linux-arm64`), que npm instala sólo cuando corresponden;
// 4. arma la carpeta de `remand` (bin: remand) con el plugin de OpenCode, README,
//    LICENSE y NOTICE, y una carpeta por paquete de plataforma con su binario;
// 5. corre `npm pack` en cada carpeta.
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
const stagingPlataformas = path.join(raiz, 'packages', 'cli', 'paquete-plataformas');
const srtRaiz = path.join(raiz, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
const srt = JSON.parse(fs.readFileSync(path.join(srtRaiz, 'package.json'), 'utf8'));
const zodRaiz = path.join(raiz, 'node_modules', 'zod');
const zodVersion = JSON.parse(fs.readFileSync(path.join(zodRaiz, 'package.json'), 'utf8')).version;
const [zodMayor, zodMenor, zodParche] = zodVersion.split('.').map(Number);
// GHSA-mrhx-c7xc-m3w5: zod <4.6.6 agota memoria al validar colecciones enormes.
if (!(zodMayor > 4 || (zodMayor === 4 && (zodMenor > 6 || (zodMenor === 6 && zodParche >= 6))))) {
  throw new Error(`zod ${zodVersion} en node_modules es vulnerable (se necesita >=4.6.6); corre npm install`);
}

const PLATAFORMAS = [
  {
    nombre: 'remand-win32-x64',
    os: 'win32',
    cpu: 'x64',
    origen: path.join(srtRaiz, 'vendor', 'srt-win', 'x64', 'srt-win.exe'),
    archivo: 'bin/srt-win.exe',
    descripcion: 'Binario nativo srt-win para Remand en Windows x64.',
  },
  {
    nombre: 'remand-win32-arm64',
    os: 'win32',
    cpu: 'arm64',
    origen: path.join(srtRaiz, 'vendor', 'srt-win', 'arm64', 'srt-win.exe'),
    archivo: 'bin/srt-win.exe',
    descripcion: 'Binario nativo srt-win para Remand en Windows arm64.',
  },
  {
    nombre: 'remand-linux-x64',
    os: 'linux',
    cpu: 'x64',
    origen: path.join(srtRaiz, 'vendor', 'seccomp', 'x64', 'apply-seccomp'),
    archivo: 'bin/apply-seccomp',
    descripcion: 'Binario nativo apply-seccomp para Remand en Linux x64.',
  },
  {
    nombre: 'remand-linux-arm64',
    os: 'linux',
    cpu: 'arm64',
    origen: path.join(srtRaiz, 'vendor', 'seccomp', 'arm64', 'apply-seccomp'),
    archivo: 'bin/apply-seccomp',
    descripcion: 'Binario nativo apply-seccomp para Remand en Linux arm64.',
  },
];
for (const p of PLATAFORMAS) {
  if (!fs.existsSync(p.origen)) throw new Error(`falta el binario de ${p.nombre}: ${p.origen}`);
}

if (!process.argv.includes('--sin-compilar')) {
  execFileSync(process.execPath, [path.join(raiz, 'node_modules', 'typescript', 'bin', 'tsc'), '-b'], { cwd: raiz, stdio: 'inherit' });
}

fs.rmSync(staging, { recursive: true, force: true });
fs.rmSync(stagingPlataformas, { recursive: true, force: true });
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

// Entrada liviana del hook (sólo pre/post): es lo que `remand install claude`
// escribe en settings.json, porque corre antes de cada llamada del agente. Lleva
// el motor, el registro y deshacer; no los comandos de la CLI, el sandbox ni la
// bóveda. Mismo motor que `remand pre`: los dos llaman a hook-pre.js.
const buildHook = await build({
  entryPoints: [path.join(raiz, 'packages', 'cli', 'build', 'bin', 'hook.js')],
  outfile: path.join(staging, 'dist', 'remand-hook.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  metafile: true,
  splitting: false,
  define: { __REMAND_VERSION__: JSON.stringify(version) },
  alias: { zod: zodRaiz },
  banner: {
    js: "import { createRequire as __remandCreateRequire } from 'node:module';\nconst require = __remandCreateRequire(import.meta.url);",
  },
  legalComments: 'none',
  logLevel: 'warning',
});
const entradasHook = Object.keys(buildHook.metafile.inputs).map((p) => p.replaceAll('\\', '/'));
const deMas = entradasHook.filter((p) => /sandbox-runtime|node-forge|packages\/(boveda|sandbox|git-guard|hook-cursor|hook-codex)\/|cli\/build\/comandos/.test(p));
if (deMas.length > 0) throw new Error(`la entrada del hook volvió a cargar la CLI: ${deMas[0]}`);
fs.chmodSync(path.join(staging, 'dist', 'remand-hook.js'), 0o755);

// Archivos que el CLI lee en tiempo de ejecución, junto al bundle.
fs.copyFileSync(path.join(raiz, 'packages', 'opencode', 'remand-opencode.js'), path.join(staging, 'dist', 'remand-opencode.js'));

// El JAR (12 KB) se queda en el paquete principal: es el mismo para macOS y
// Linux, sandbox-runtime lo busca junto al bundle (dist/vendor) y duplicarlo en
// cuatro paquetes de plataforma no aporta nada. apply-seccomp y srt-win sí son
// por os/cpu y van en los paquetes opcionales.
const vendorDestino = path.join(staging, 'dist', 'vendor');
const jarOrigen = path.join(srtRaiz, 'vendor', 'java-proxy-agent', 'srt-proxy-agent.jar');
const jarDestino = path.join(vendorDestino, 'java-proxy-agent', 'srt-proxy-agent.jar');
fs.mkdirSync(path.dirname(jarDestino), { recursive: true });
fs.copyFileSync(jarOrigen, jarDestino);

for (const f of ['README.md', 'LICENSE', 'NOTICE']) {
  if (fs.existsSync(path.join(raiz, f))) fs.copyFileSync(path.join(raiz, f), path.join(staging, f));
}

const metadatosComunes = {
  version,
  license: cli.license ?? 'Apache-2.0',
  repository: { type: 'git', url: 'git+https://github.com/Robbin360/remand.git' },
  homepage: 'https://github.com/Robbin360/remand#readme',
  bugs: { url: 'https://github.com/Robbin360/remand/issues' },
};

const paquete = {
  name: 'remand',
  ...metadatosComunes,
  description: 'Local guardrails for coding agents: policy, sandbox and undo.',
  type: 'module',
  // El tarball por defecto no se puede publicar por accidente; --publicar lo abre.
  ...(publicar ? {} : { private: true }),
  bin: { remand: 'dist/remand.js' },
  files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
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
  // npm instala sólo el paquete cuyo os/cpu coincide con la máquina.
  optionalDependencies: Object.fromEntries(PLATAFORMAS.map((p) => [p.nombre, version])),
  ...(publicar ? { publishConfig: { access: 'public', provenance: true } } : {}),
  // sandbox-runtime (incluido en el bundle, versión fija abajo) exige Node 22.12+.
  engines: { node: '>=22.12.0' },
};
fs.writeFileSync(path.join(staging, 'package.json'), `${JSON.stringify(paquete, null, 2)}\n`);

for (const p of PLATAFORMAS) {
  const dir = path.join(stagingPlataformas, p.nombre);
  const binario = path.join(dir, p.archivo);
  fs.mkdirSync(path.dirname(binario), { recursive: true });
  fs.copyFileSync(p.origen, binario);
  if (p.os === 'linux') fs.chmodSync(binario, 0o755);
  for (const f of ['LICENSE', 'NOTICE']) {
    if (fs.existsSync(path.join(raiz, f))) fs.copyFileSync(path.join(raiz, f), path.join(dir, f));
  }
  fs.writeFileSync(
    path.join(dir, 'README.md'),
    `# ${p.nombre}\n\nBinario nativo de [Remand](https://github.com/Robbin360/remand) para ${p.os}/${p.cpu}: \`${p.archivo}\`.\n\n\`remand\` lo instala como dependencia opcional según \`os\`/\`cpu\`; no se usa directamente.\n`,
  );
  const metadatos = {
    name: p.nombre,
    ...metadatosComunes,
    description: p.descripcion,
    ...(publicar ? {} : { private: true }),
    os: [p.os],
    cpu: [p.cpu],
    files: ['bin', 'README.md', 'LICENSE', 'NOTICE'],
    ...(publicar ? { publishConfig: { access: 'public', provenance: true } } : {}),
  };
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(metadatos, null, 2)}\n`);
}

fs.mkdirSync(destino, { recursive: true });
// En Windows `npm` es un shim .cmd que spawnSync no ejecuta sin shell. Si
// existe, invocamos el CLI de npm con el propio Node; si no, usamos el shim.
const npmCli = [
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => fs.existsSync(p));
const npmArgs = ['pack', '--pack-destination', destino, '--silent'];
function empacar(directorio) {
  const salida = (npmCli
    ? execFileSync(process.execPath, [npmCli, ...npmArgs], { cwd: directorio, encoding: 'utf8' })
    : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: directorio, encoding: 'utf8', shell: process.platform === 'win32' })
  ).trim().split('\n').pop();
  const tgz = path.join(destino, salida);
  const kb = (fs.statSync(tgz).size / 1024).toFixed(0);
  console.log(`listo: ${tgz} (${kb} KB)`);
  return tgz;
}

const tgzPrincipal = empacar(staging);
const tgzPlataformas = new Map();
for (const p of PLATAFORMAS) {
  tgzPlataformas.set(p.nombre, empacar(path.join(stagingPlataformas, p.nombre)));
}
console.log(`sandbox-runtime incluido en el bundle: ${srt.version}`);
if (publicar) {
  console.log('publicar en orden (primero los paquetes de plataforma):');
  for (const p of PLATAFORMAS) {
    console.log(`  npm publish ${tgzPlataformas.get(p.nombre)} --provenance --access public`);
  }
  console.log(`  npm publish ${tgzPrincipal} --provenance --access public`);
} else {
  const propia = PLATAFORMAS.find((p) => p.os === process.platform && p.cpu === process.arch);
  const probar = [tgzPrincipal, ...(propia ? [tgzPlataformas.get(propia.nombre)] : [])];
  console.log(`probar: npm install -g --prefix /tmp/remand-prueba --omit=optional ${probar.join(' ')} && /tmp/remand-prueba/bin/remand doctor`);
}
