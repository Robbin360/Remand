// remand-opencode: adaptador delgado de Remand para OpenCode.
//
// Intercepta cada llamada a herramienta ANTES de ejecutarse (hook
// `tool.execute.before`) y le pide el veredicto al hook de Remand
// (`remand-hook pre`), que es el mismo camino de decisión que usa Claude Code:
// lector -> motor de efectos -> policy-engine -> auditoría local.
//
//   block           -> se deniega con el motivo de Remand
//   ask             -> se deniega con "requiere aprobación humana"
//                      (OpenCode no tiene un estado "preguntar al humano")
//   allow / log     -> pasa
//   cualquier error -> se deniega (fail-closed)
//
// Herramientas cubiertas: bash/shell, write, edit, multiedit, patch/apply_patch,
// read, grep, glob, list, webfetch (como WebFetch), websearch/codesearch (como
// WebSearch) y toda herramienta que no sea propia de OpenCode: OpenCode nombra las de
// un servidor MCP `<servidor>_<herramienta>`, y se evalúan como
// `mcp__<servidor>__<herramienta>` con sus argumentos (el motor busca secretos y
// aplica las reglas MCP de la política). Cualquier otra herramienta que traiga un
// `command` se trata como shell. Las propias sin efectos fuera (todowrite, todoread,
// task, lsp, skill, question...) no se interceptan.
//
// Sin política instalada, una herramienta MCP o webfetch pide aprobación (ask); como
// OpenCode no puede preguntar desde un plugin, se deniega con un aviso que dice qué
// hacer (`remand init`).
// grep/glob/list se evalúan como Grep/Glob/LS: quedan en la auditoría, y un grep
// sobre `.env*` cuenta como lectura de secreto (log), igual que `read`.
//
// Este archivo no se compila: es JavaScript ESM que OpenCode carga tal cual
// desde ~/.config/opencode/plugins/. Usa `node:child_process` para funcionar
// igual bajo Bun (OpenCode v1) y Node (OpenCode v2 / tests).
import { spawnSync } from "node:child_process";
import path from "node:path";

// `instalar.mjs` reemplaza estos marcadores por rutas absolutas al instalar.
// Variables de entorno con el mismo propósito tienen prioridad.
const HOOK_JS = "__REMAND_HOOK_JS__";
const NODE_BIN = "__REMAND_NODE_BIN__";

export const MOTIVO_ASK = "requiere aprobación humana";

export const AVISO_SIN_POLITICA =
  "Remand no encontró una política instalada: sin política, las herramientas MCP y webfetch piden aprobación, y OpenCode no puede preguntar desde un plugin, así que no se ejecutan. Corre `remand init` (instala la política de fábrica) o agrega una regla para este servidor/host.";

const SHELL = new Set(["bash", "shell"]);

/** Herramientas propias de OpenCode que no salen de la máquina ni escriben: no se interceptan. */
const PROPIAS_SIN_EFECTO = new Set(["todowrite", "todoread", "task", "lsp", "skill", "question", "batch", "invalid", "plan_enter", "plan_exit"]);

/** Nombre MCP con la forma de Claude: `github_create_issue` -> `mcp__github__create_issue`. */
function nombreMcp(nombre) {
  const limpiar = (t) => String(t).replace(/[^A-Za-z0-9_.-]+/g, "_") || "desconocido";
  const i = nombre.indexOf("_");
  if (i <= 0 || i === nombre.length - 1) return `mcp__desconocido__${limpiar(nombre)}`;
  return `mcp__${limpiar(nombre.slice(0, i))}__${limpiar(nombre.slice(i + 1))}`;
}

function hookJs() {
  return process.env.REMAND_HOOK_JS || HOOK_JS;
}
function nodeBin() {
  return process.env.REMAND_NODE_BIN || (NODE_BIN.startsWith("__") ? "node" : NODE_BIN);
}

/** Rutas tocadas por un parche estilo apply_patch ("*** Update File: x"). */
function rutasDeParche(texto) {
  const rutas = [];
  for (const linea of String(texto ?? "").split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(linea.trim());
    if (m) rutas.push({ ruta: m[1].trim(), borrar: linea.includes("Delete File") });
    const mv = /^\*\*\* Move to: (.+)$/.exec(linea.trim());
    if (mv) rutas.push({ ruta: mv[1].trim(), borrar: false });
  }
  return rutas;
}

/**
 * Traduce una llamada de OpenCode a uno o más payloads PreToolUse (formato
 * Claude Code, que es el que entiende `remand-hook pre`). Devuelve [] si la
 * herramienta no se intercepta.
 */
export function payloadsDe(tool, args, directorio) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const base = { hook_event_name: "PreToolUse", agent_id: "opencode", cwd: directorio };
  const nombre = typeof tool === "string" ? tool : "";

  if (SHELL.has(nombre) || (nombre && typeof a.command === "string")) {
    const cwd = typeof a.workdir === "string" && a.workdir.trim() ? path.resolve(directorio, a.workdir) : directorio;
    return [{ ...base, cwd, tool_name: "Bash", tool_input: { command: a.command } }];
  }
  if (nombre === "read") return [{ ...base, tool_name: "Read", tool_input: { file_path: a.filePath } }];
  if (nombre === "grep") {
    return [{ ...base, tool_name: "Grep", tool_input: limpio({ pattern: a.pattern, path: a.path, include: a.include }) }];
  }
  if (nombre === "glob") return [{ ...base, tool_name: "Glob", tool_input: limpio({ pattern: a.pattern, path: a.path }) }];
  if (nombre === "list") return [{ ...base, tool_name: "LS", tool_input: limpio({ path: a.path }) }];
  // El contenido nuevo viaja para que el motor busque secretos (lo que se reemplaza, no).
  if (nombre === "write") return [{ ...base, tool_name: "Write", tool_input: conTexto({ file_path: a.filePath }, "content", a.content) }];
  if (nombre === "edit") return [{ ...base, tool_name: "Edit", tool_input: conTexto({ file_path: a.filePath }, "new_string", a.newString) }];
  if (nombre === "multiedit") {
    const edits = Array.isArray(a.edits)
      ? a.edits.filter((e) => e && typeof e.newString === "string" && e.newString !== "").map((e) => ({ new_string: e.newString }))
      : [];
    return [{ ...base, tool_name: "MultiEdit", tool_input: edits.length ? { file_path: a.filePath, edits } : { file_path: a.filePath } }];
  }
  if (nombre === "webfetch") return [{ ...base, tool_name: "WebFetch", tool_input: { ...a, url: a.url } }];
  if (nombre === "websearch" || nombre === "codesearch") return [{ ...base, tool_name: "WebSearch", tool_input: { ...a } }];
  if (nombre === "patch" || nombre === "apply_patch") {
    const rutas = rutasDeParche(a.patchText ?? a.patch ?? a.input);
    // Sin rutas reconocibles: se manda sin ruta y el motor lo trata como opaco (ask).
    if (!rutas.length) return [{ ...base, tool_name: "apply_patch", tool_input: {} }];
    // Los borrados del parche van juntos en un solo `rm`, para que el motor vea
    // "varios archivos de código a la vez" igual que en la shell.
    const borrados = rutas.filter((r) => r.borrar).map((r) => r.ruta);
    const agregado = agregadoDeParche(a.patchText ?? a.patch ?? a.input);
    const salida = rutas
      .filter((r) => !r.borrar)
      .map(({ ruta }) => ({ ...base, tool_name: "Write", tool_input: conTexto({ file_path: ruta }, "content", agregado.get(ruta)) }));
    if (borrados.length) {
      salida.unshift({ ...base, tool_name: "Bash", tool_input: { command: `rm -- ${borrados.map((r) => citarShell(r)).join(" ")}` } });
    }
    return salida;
  }
  if (!nombre || PROPIAS_SIN_EFECTO.has(nombre)) return [];
  // Herramienta que OpenCode no trae: de un servidor MCP (o de un plugin). Se evalúa como MCP.
  return [{ ...base, tool_name: nombreMcp(nombre), tool_input: a }];
}

/** Agrega `clave: valor` sólo si el valor es un texto no vacío. */
function conTexto(o, clave, valor) {
  return typeof valor === "string" && valor !== "" ? { ...o, [clave]: valor } : o;
}

/** Texto que agrega un parche a cada archivo (líneas "+"; tras "Move to" cuenta para el destino). */
function agregadoDeParche(texto) {
  const agregado = new Map();
  let actual;
  for (const linea of String(texto ?? "").split(/\r?\n/)) {
    const t = linea.trim();
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(t);
    if (m) {
      actual = m[1] === "Delete" ? undefined : m[2].trim();
      continue;
    }
    const mv = /^\*\*\* Move to: (.+)$/.exec(t);
    if (mv) {
      actual = mv[1].trim();
      continue;
    }
    if (/^\*\*\* (?:Begin|End) Patch/.test(t)) {
      actual = undefined;
      continue;
    }
    if (actual && linea.startsWith("+")) agregado.set(actual, (agregado.has(actual) ? agregado.get(actual) + "\n" : "") + linea.slice(1));
  }
  return agregado;
}

/** Quita claves sin valor (string vacío / undefined). */
function limpio(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string" && v !== ""));
}

/** Cita una ruta para la shell sin dejar expansiones ($, `, comillas dobles). */
function citarShell(t) {
  return `'${String(t).replace(/'/g, `'\\''`)}'`;
}

function campo(texto, nombre) {
  const m = new RegExp(`^\\s*${nombre}:\\s*(.+)$`, "m").exec(texto);
  return m ? m[1].trim() : "";
}

/**
 * Pide el veredicto a `remand-hook pre`. Devuelve null (pasa) o el texto del
 * error con que se deniega. Cualquier cosa que no sea un veredicto explícito
 * deniega.
 */
export function veredicto(payload) {
  let r;
  try {
    r = spawnSync(nodeBin(), [hookJs(), "pre"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, REMAND_CLIENT: "opencode" },
      timeout: Number.parseInt(process.env.REMAND_TIMEOUT_MS || "", 10) || 10000,
    });
  } catch (e) {
    return `[Remand] BLOQUEADO (fail-closed): no se pudo ejecutar el hook: ${e?.message ?? e}`;
  }
  const out = (r?.stdout || "").trim();
  const err = (r?.stderr || "").trim();
  if (!r || r.error || r.signal || r.status === null) {
    const det = r?.error?.code === "ETIMEDOUT" ? "timeout" : r?.error?.message || r?.signal || "sin resultado";
    return `[Remand] BLOQUEADO (fail-closed): el hook no dio veredicto (${det})`;
  }
  if (r.status === 2) {
    const regla = campo(err, "Rule");
    const motivo = campo(err, "Reason") || err.slice(-400) || "sin motivo";
    if (regla === "hook.ask-unsupported") {
      const m = /\(engine rule ([^:]+): (.*)\)$/s.exec(motivo);
      const reglaMotor = m ? m[1] : regla;
      const detalle = m ? m[2] : motivo;
      const aviso = reglaMotor === "policy.unavailable" ? ` ${AVISO_SIN_POLITICA}` : "";
      return `[Remand] ${MOTIVO_ASK.toUpperCase()} (${reglaMotor}): ${detalle}. No hay humano en el bucle; la acción no se ejecutó.${aviso}`;
    }
    return `[Remand] BLOQUEADO (${regla || "sin regla"}): ${motivo}. La acción no se ejecutó.`;
  }
  if (r.status === 0) {
    if (!out) return null; // allow / log
    try {
      const j = JSON.parse(out);
      const d = j?.hookSpecificOutput?.permissionDecision;
      if (d === "ask") {
        return `[Remand] ${MOTIVO_ASK.toUpperCase()}: ${j.hookSpecificOutput.permissionDecisionReason ?? ""}. No hay humano en el bucle; la acción no se ejecutó.`;
      }
      if (d === "allow") return null;
      if (d === "deny") return `[Remand] BLOQUEADO: ${j.hookSpecificOutput.permissionDecisionReason ?? ""}`;
    } catch {
      /* cae al fail-closed */
    }
    return `[Remand] BLOQUEADO (fail-closed): salida del hook no reconocida: ${out.slice(0, 200)}`;
  }
  return `[Remand] BLOQUEADO (fail-closed): el hook salió con código ${r.status}${err ? `: ${err.slice(-300)}` : ""}`;
}

/** Lanza (deniega) si Remand no deja pasar la llamada. */
export function revisar(tool, args, directorio) {
  if (process.env.REMAND_OPENCODE_DISABLE === "1") return; // apagado explícito del operador
  let payloads;
  try {
    payloads = payloadsDe(tool, args, directorio || process.cwd());
  } catch (e) {
    throw new Error(`[Remand] BLOQUEADO (fail-closed): entrada no reconocida (${e?.message ?? e})`);
  }
  for (const p of payloads) {
    if (p.tool_name === "Bash" && (typeof p.tool_input.command !== "string" || !p.tool_input.command.trim())) {
      throw new Error("[Remand] BLOQUEADO (fail-closed): llamada de shell sin comando");
    }
    const motivo = veredicto(p);
    if (motivo) throw new Error(motivo);
  }
}

function hooks(directorio) {
  return {
    "tool.execute.before": async (input, output) => {
      revisar(input?.tool, output?.args, directorio);
    },
  };
}

// OpenCode v1 <= 1.3.3 llama cada export como función de plugin.
export const RemandGuard = async (ctx) => hooks(ctx?.directory);

export default {
  id: "remand",
  // OpenCode v1 >= 1.3.4: server(input) devuelve el mapa de hooks.
  server: async (ctx) => hooks(ctx?.directory),
  // OpenCode v2: setup(ctx) registra el hook; el evento trae tool e input.
  async setup(ctx) {
    if (typeof ctx?.tool?.hook !== "function") {
      throw new Error("[Remand] API de hooks de OpenCode v2 incompatible; la guardia no se pudo activar.");
    }
    const dir = ctx?.location?.directory ?? ctx?.directory;
    await ctx.tool.hook("execute.before", async (event) => {
      revisar(event?.tool, event?.input, dir);
    });
  },
};
