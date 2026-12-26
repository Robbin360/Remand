#!/usr/bin/env node
// Regenera packages/motor/src/motor/secretos/gitleaks.toml.ts a partir de la copia
// textual third_party/gitleaks/gitleaks.toml.
//
//   node scripts/vendorizar-gitleaks.mjs            -> regenera el módulo
//   node scripts/vendorizar-gitleaks.mjs --verificar -> sale con 1 si el módulo no coincide
//
// Por qué un módulo y no leer el .toml del disco: el CLI se empaqueta en un solo
// archivo con esbuild (scripts/empaquetar-cli.mjs) y el motor no tiene dependencias;
// el texto viaja embebido tal cual (JSON.stringify del archivo completo). Antes de
// escribir se verifica el sha256 contra third_party/gitleaks/SOURCE.json, así que
// un .toml editado a mano no llega al motor.
//
// El módulo se llama `gitleaks.toml.ts` a propósito: la allowlist global de gitleaks
// excluye las rutas que contienen `gitleaks.toml`, igual que gitleaks se excluye a
// sí mismo. Con otro nombre, los ejemplos y el sha del commit dentro del texto
// disparan reglas al revisar el repo.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const carpeta = path.join(raiz, 'third_party', 'gitleaks');
const fuente = JSON.parse(fs.readFileSync(path.join(carpeta, 'SOURCE.json'), 'utf8'));
const texto = fs.readFileSync(path.join(carpeta, 'gitleaks.toml'), 'utf8');
const sha = crypto.createHash('sha256').update(texto, 'utf8').digest('hex');
if (sha !== fuente.sha256) {
  console.error(`gitleaks.toml no coincide con SOURCE.json (sha256 ${sha} != ${fuente.sha256}): no se edita a mano`);
  process.exit(1);
}

const salida = path.join(raiz, 'packages', 'motor', 'src', 'motor', 'secretos', 'gitleaks.toml.ts');
const modulo = `// GENERADO por scripts/vendorizar-gitleaks.mjs: no editar a mano.
// Copia textual de third_party/gitleaks/gitleaks.toml (gitleaks ${fuente.tag},
// commit ${fuente.commit}, licencia ${fuente.licencia}, ${fuente.copyright}).
// Fuente: ${fuente.url}
// Atribución completa en NOTICE y en third_party/gitleaks/LICENSE.

export const GITLEAKS_ORIGEN = ${JSON.stringify({ tag: fuente.tag, commit: fuente.commit, url: fuente.url, licencia: fuente.licencia, sha256: fuente.sha256 }, null, 2)} as const;

export const GITLEAKS_TOML: string = ${JSON.stringify(texto)};
`;

if (process.argv.includes('--verificar')) {
  const actual = fs.existsSync(salida) ? fs.readFileSync(salida, 'utf8') : '';
  if (actual !== modulo) {
    console.error(`${path.relative(raiz, salida)} no coincide con third_party/gitleaks/gitleaks.toml: corre node scripts/vendorizar-gitleaks.mjs`);
    process.exit(1);
  }
  console.log(`ok: ${path.relative(raiz, salida)} coincide (sha256 ${sha})`);
} else {
  fs.mkdirSync(path.dirname(salida), { recursive: true });
  fs.writeFileSync(salida, modulo);
  console.log(`escrito ${path.relative(raiz, salida)} (gitleaks ${fuente.tag}, sha256 ${sha})`);
}
