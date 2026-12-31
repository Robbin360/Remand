#!/usr/bin/env node
// Verifica los tarballs de `npm run empaquetar -- --destino dist --publicar`
// sin publicarlos: el principal no puede llevar binarios de plataforma y cada
// paquete `remand-<os>-<cpu>` debe traer el suyo con private/provenance listos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(raiz, process.argv[2] ?? 'dist');
const version = JSON.parse(fs.readFileSync(path.join(raiz, 'packages', 'cli', 'package.json'), 'utf8')).version;

const PLATAFORMAS = [
  { nombre: 'remand-win32-x64', os: 'win32', cpu: 'x64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-win32-arm64', os: 'win32', cpu: 'arm64', archivo: 'bin/srt-win.exe' },
  { nombre: 'remand-linux-x64', os: 'linux', cpu: 'x64', archivo: 'bin/apply-seccomp' },
  { nombre: 'remand-linux-arm64', os: 'linux', cpu: 'arm64', archivo: 'bin/apply-seccomp' },
];

function tar(args) {
  const r = spawnSync('tar', args, { cwd: dir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`tar ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function listar(tgz) {
  return tar(['-tzf', path.basename(tgz)])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function leerPackageJson(tgz) {
  return JSON.parse(tar(['-xzOf', path.basename(tgz), 'package/package.json']));
}

function kb(tgz) {
  return (fs.statSync(tgz).size / 1024).toFixed(1);
}

const principal = path.join(dir, `remand-${version}.tgz`);
assert.ok(fs.existsSync(principal), `falta ${principal}`);
const listaPrincipal = listar(principal);
assert.deepEqual(
  listaPrincipal,
  [
    'package/LICENSE',
    'package/NOTICE',
    'package/README.md',
    'package/dist/remand-hook.js',
    'package/dist/remand-opencode.js',
    'package/dist/remand.js',
    'package/dist/vendor/java-proxy-agent/srt-proxy-agent.jar',
    'package/package.json',
  ],
  'el tarball principal no puede llevar binarios de otra plataforma',
);
assert.ok(
  !listaPrincipal.some((f) => /dist\/vendor\/(seccomp|srt-win)\//.test(f)),
  'el tarball principal volvió a incluir apply-seccomp o srt-win',
);

const pkg = leerPackageJson(principal);
assert.equal(pkg.name, 'remand');
assert.equal(pkg.version, version);
assert.equal(pkg.private, undefined, 'el tarball publicable no puede ser private:true');
assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
assert.deepEqual(pkg.bin, { remand: 'dist/remand.js' });
assert.equal(pkg.dependencies, undefined, 'sandbox-runtime y zod van en el bundle');
assert.deepEqual(
  pkg.optionalDependencies,
  Object.fromEntries(PLATAFORMAS.map((p) => [p.nombre, version])),
  'faltan los paquetes de plataforma como optionalDependencies',
);
console.log(`OK remand@${version} (${kb(principal)} KB): sin binarios de plataforma; opcionales declarados`);

for (const p of PLATAFORMAS) {
  const tgz = path.join(dir, `${p.nombre}-${version}.tgz`);
  assert.ok(fs.existsSync(tgz), `falta ${tgz}`);
  assert.deepEqual(
    listar(tgz),
    ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/package.json', `package/${p.archivo}`].sort(),
    `contenido inesperado en ${p.nombre}`,
  );
  const metadatos = leerPackageJson(tgz);
  assert.equal(metadatos.name, p.nombre);
  assert.equal(metadatos.version, version);
  assert.deepEqual(metadatos.os, [p.os], `os incorrecto en ${p.nombre}`);
  assert.deepEqual(metadatos.cpu, [p.cpu], `cpu incorrecto en ${p.nombre}`);
  assert.equal(metadatos.private, undefined, `${p.nombre} salió private:true`);
  assert.deepEqual(metadatos.publishConfig, { access: 'public', provenance: true });
  assert.equal(metadatos.dependencies, undefined);
  console.log(`OK ${p.nombre}@${version} (${kb(tgz)} KB): ${p.os}/${p.cpu} -> ${p.archivo}`);
}
