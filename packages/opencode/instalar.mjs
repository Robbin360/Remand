#!/usr/bin/env node
// Instala el adaptador de Remand para OpenCode en ~/.config/opencode/plugins/remand.js
// con rutas absolutas al hook compilado y a node.
// Uso: node packages/opencode/instalar.mjs [--dir DIR_PLUGINS] [--hook RUTA/remand-hook.js] [--node RUTA_node]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const aqui = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(aqui, "../..");
const arg = (f) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dir = path.resolve(arg("--dir") ?? path.join(process.env.HOME || os.homedir(), ".config/opencode/plugins"));
const hook = path.resolve(arg("--hook") ?? path.join(repo, "packages/cli/build/bin/remand-hook.js"));
const node = arg("--node") ?? process.execPath;

if (!fs.existsSync(hook)) {
  console.error(`no existe ${hook}; compila primero con 'npm run build'`);
  process.exit(2);
}
const fuente = fs.readFileSync(path.join(aqui, "remand-opencode.js"), "utf8")
  .replace('"__REMAND_HOOK_JS__"', JSON.stringify(hook))
  .replace('"__REMAND_NODE_BIN__"', JSON.stringify(node));
fs.mkdirSync(dir, { recursive: true });
const destino = path.join(dir, "remand.js");
fs.writeFileSync(destino, fuente);
console.log(`instalado: ${destino}\n  hook: ${hook}\n  node: ${node}`);
