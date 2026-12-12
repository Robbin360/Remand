import path from 'node:path';
import type { HookPayload } from '@remand/hook-claude/io';
import { citarShell, payloadsDeParche, type VeredictoPuente } from '@remand/hook-claude/puente';

/**
 * Traducción entre los hooks de Cursor (hooks.json, eventos camelCase) y el
 * payload PreToolUse que entiende `remand pre`.
 * Referencia (consultada el 2026-12-11, "Last updated December 9, 2026"):
 * https://cursor.com/docs/agent/hooks
 */

export type EventoCursor =
  | 'beforeShellExecution'
  | 'beforeMCPExecution'
  | 'beforeReadFile'
  | 'preToolUse';

export const EVENTOS_CURSOR: readonly EventoCursor[] = ['beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile', 'preToolUse'];

/** Eventos donde Cursor hace cumplir `permission: "ask"`. En el resto, ask se entrega como deny. */
export const EVENTOS_CON_ASK: ReadonlySet<string> = new Set(['beforeShellExecution', 'beforeMCPExecution']);

/** Herramientas de preToolUse que ya cubre un hook más específico (con ask o con la ruta exacta). */
const CUBIERTAS_POR_OTRO_HOOK: Record<string, string> = {
  Shell: 'beforeShellExecution',
  Read: 'beforeReadFile',
};

const HERRAMIENTAS_ESCRITURA = new Set(['Write', 'Edit', 'StrReplace', 'MultiEdit', 'ApplyPatch', 'EditNotebook', 'Create']);
const CAMPOS_RUTA = ['file_path', 'path', 'target_file', 'targetFile', 'filePath', 'relative_workspace_path', 'target_notebook'];

export interface EntradaCursor {
  hook_event_name?: string;
  conversation_id?: string;
  generation_id?: string;
  cursor_version?: string;
  workspace_roots?: unknown;
  cwd?: string;
  command?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  mcp_server_name?: string;
  file_path?: string;
  [clave: string]: unknown;
}

export interface Traduccion {
  evento: EventoCursor;
  /** `cursor` si el evento puede preguntar; `cursor-sin-ask` si no. */
  cliente: 'cursor' | 'cursor-sin-ask';
  payloads: HookPayload[];
  /** Si no hay que evaluar (otra parte del hook lo cubre), por qué. */
  omitido?: string;
  /** `terminal` si el evento vino del Terminal UI (formato camelCase: hookEventName/toolName/toolInput). */
  superficie?: 'agentes' | 'terminal';
}

export function leerEntrada(raw: string): EntradaCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('el evento de Cursor no es JSON válido');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('el evento de Cursor debe ser un objeto JSON');
  return parsed as EntradaCursor;
}

function texto(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** Directorio de trabajo: el del evento, si no la primera raíz del workspace, si no CURSOR_PROJECT_DIR. */
export function cwdDe(e: EntradaCursor, env: NodeJS.ProcessEnv = process.env, extra?: unknown): string {
  const raices = Array.isArray(e.workspace_roots) ? e.workspace_roots.filter((r): r is string => typeof r === 'string' && r.trim() !== '') : [];
  const elegido = texto(extra) ?? texto(e.cwd) ?? raices[0] ?? texto(env.CURSOR_PROJECT_DIR) ?? texto(env.CLAUDE_PROJECT_DIR);
  if (!elegido) throw new Error('el evento no trae cwd ni workspace_roots: no se puede saber sobre qué carpeta actúa');
  const base = raices[0] ?? texto(e.cwd) ?? elegido;
  return path.resolve(base, elegido);
}

function objetoDe(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim() !== '') {
    try {
      const j = JSON.parse(v) as unknown;
      if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>;
    } catch {
      /* se manda crudo */
    }
    return { raw: v };
  }
  return {};
}

function rutaDe(input: Record<string, unknown>): string | undefined {
  for (const k of CAMPOS_RUTA) {
    const v = texto(input[k]);
    if (v) return v;
  }
  return undefined;
}

/** Nombre MCP con la forma de Claude (`mcp__servidor__herramienta`), sin caracteres raros. */
function nombreMcp(servidor: string, herramienta: string): string {
  const limpiar = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, '_') || 'desconocido';
  return `mcp__${limpiar(servidor)}__${limpiar(herramienta)}`;
}

/**
 * Terminal UI de Cursor: también lee `.cursor/hooks.json`, pero manda su propio
 * formato (`hookEventName`, `toolName`, `toolInput`, `cwd`, `workspaceRoot`) y
 * sólo PreToolUse puede bloquear (exit 2 / `{"decision":"deny"}`); no hay ask.
 * https://docs.grok.com/build/features/hooks.md — no publica los nombres de sus
 * herramientas ni sus argumentos, así que la traducción es por mejor esfuerzo y,
 * ante la duda, el motor pide aprobación (→ deny).
 */
function traducirTerminal(e: EntradaCursor, env: NodeJS.ProcessEnv): Traduccion {
  const evento = String(e.hookEventName);
  if (evento !== 'PreToolUse' && evento !== 'preToolUse') throw new Error(`evento del Terminal UI no soportado por Remand: ${evento}`);
  const herramienta = texto(e.toolName);
  if (!herramienta) throw new Error('PreToolUse sin toolName');
  const input = objetoDe(e.toolInput);
  const cwd = cwdDe({ cwd: texto(e.cwd) ?? texto(e.workspaceRoot) }, env, input.working_directory ?? input.workdir ?? input.cwd);
  const base: HookPayload = { hook_event_name: 'PreToolUse', agent_id: 'cursor-terminal', session_id: texto(e.sessionId), cwd };
  const t = (payloads: HookPayload[]): Traduccion => ({ evento: 'preToolUse', cliente: 'cursor-sin-ask', payloads, superficie: 'terminal' });
  const comando = texto(input.command) ?? texto(input.cmd);
  const ruta = rutaDe(input);
  if (comando && /bash|shell|terminal|exec|command/i.test(herramienta)) return t([{ ...base, tool_name: 'Bash', tool_input: { command: comando } }]);
  if (/^mcp/i.test(herramienta)) return t([{ ...base, tool_name: herramienta.startsWith('mcp__') ? herramienta : `mcp__cursor__${herramienta.replace(/^mcp[:_]*/i, '')}`, tool_input: input }]);
  if (/delete|remove/i.test(herramienta)) {
    if (!ruta) throw new Error(`${herramienta} sin ruta reconocible: no se sabe qué se borra`);
    return t([{ ...base, tool_name: 'Bash', tool_input: { command: `rm -- ${citarShell(ruta)}` } }]);
  }
  if (/patch/i.test(herramienta) && (texto(input.patch) ?? texto(input.input) ?? comando)) {
    return t(payloadsDeParche(texto(input.patch) ?? texto(input.input) ?? comando, base));
  }
  if (/edit|write|create|replace/i.test(herramienta)) return t([{ ...base, tool_name: 'Write', tool_input: ruta ? { file_path: ruta } : {} }]);
  if (/^(read|view|cat)/i.test(herramienta) && ruta) return t([{ ...base, tool_name: 'Read', tool_input: { file_path: ruta } }]);
  if (comando) return t([{ ...base, tool_name: 'Bash', tool_input: { command: comando } }]);
  return t([{ ...base, tool_name: herramienta, tool_input: input }]);
}

export function traducir(e: EntradaCursor, env: NodeJS.ProcessEnv = process.env): Traduccion {
  if (e.hook_event_name === undefined && typeof e.hookEventName === 'string') return traducirTerminal(e, env);
  const evento = e.hook_event_name;
  if (!evento || !(EVENTOS_CURSOR as readonly string[]).includes(evento)) {
    throw new Error(`evento de Cursor no soportado por Remand: ${String(evento ?? '(sin hook_event_name)')}`);
  }
  const ev = evento as EventoCursor;
  const cliente = EVENTOS_CON_ASK.has(ev) ? 'cursor' : 'cursor-sin-ask';
  const base = (cwd: string): HookPayload => ({
    hook_event_name: 'PreToolUse',
    agent_id: 'cursor',
    session_id: texto(e.conversation_id),
    tool_use_id: texto(e.tool_use_id) ?? texto(e.generation_id),
    cwd,
  });

  if (ev === 'beforeShellExecution') {
    const command = texto(e.command);
    if (!command) throw new Error('beforeShellExecution sin comando');
    return { evento: ev, cliente, payloads: [{ ...base(cwdDe(e, env)), tool_name: 'Bash', tool_input: { command } }] };
  }

  if (ev === 'beforeMCPExecution') {
    const herramienta = texto(e.tool_name);
    if (!herramienta) throw new Error('beforeMCPExecution sin tool_name');
    // Sin nombre de servidor no se sabe a quién se llama: se manda como "desconocido" (no se deja pasar a ciegas).
    const servidor = texto(e.mcp_server_name) ?? 'desconocido';
    return {
      evento: ev,
      cliente,
      payloads: [{ ...base(cwdDe(e, env)), tool_name: nombreMcp(servidor, herramienta), tool_input: objetoDe(e.tool_input) }],
    };
  }

  if (ev === 'beforeReadFile') {
    const ruta = texto(e.file_path);
    if (!ruta) throw new Error('beforeReadFile sin file_path');
    // `content` (el archivo entero) no se manda: el motor decide por la ruta.
    return { evento: ev, cliente, payloads: [{ ...base(cwdDe(e, env)), tool_name: 'Read', tool_input: { file_path: ruta } }] };
  }

  // preToolUse: herramienta genérica.
  const herramienta = texto(e.tool_name);
  if (!herramienta) throw new Error('preToolUse sin tool_name');
  const input = objetoDe(e.tool_input);
  if (CUBIERTAS_POR_OTRO_HOOK[herramienta]) {
    return { evento: ev, cliente, payloads: [], omitido: `${herramienta} se evalúa en ${CUBIERTAS_POR_OTRO_HOOK[herramienta]}` };
  }
  if (herramienta.startsWith('MCP:')) {
    return { evento: ev, cliente, payloads: [], omitido: 'las llamadas MCP se evalúan en beforeMCPExecution' };
  }
  const cwd = cwdDe(e, env, input.working_directory);
  if (herramienta === 'Delete') {
    const ruta = rutaDe(input);
    if (!ruta) throw new Error('Delete sin ruta reconocible: no se sabe qué se borra');
    return { evento: ev, cliente, payloads: [{ ...base(cwd), tool_name: 'Bash', tool_input: { command: `rm -- ${citarShell(ruta)}` } }] };
  }
  if (HERRAMIENTAS_ESCRITURA.has(herramienta)) {
    const parche = texto(input.patch) ?? texto(input.patchText);
    if (parche && !rutaDe(input)) return { evento: ev, cliente, payloads: payloadsDeParche(parche, base(cwd)) };
    const ruta = rutaDe(input);
    // Sin ruta reconocible se manda sin ruta: el motor lo trata como opaco (pide aprobación → deny aquí).
    return { evento: ev, cliente, payloads: [{ ...base(cwd), tool_name: 'Write', tool_input: ruta ? { file_path: ruta } : {} }] };
  }
  if (herramienta === 'Grep' || herramienta === 'Glob' || herramienta === 'LS') {
    return { evento: ev, cliente, payloads: [{ ...base(cwd), tool_name: herramienta, tool_input: input }] };
  }
  // Task, WebFetch y demás: el motor las registra como "otras" con su política.
  return { evento: ev, cliente, payloads: [{ ...base(cwd), tool_name: herramienta, tool_input: input }] };
}

export interface RespuestaCursor {
  stdout: string;
  stderr: string;
  exitCode: 0 | 2;
}

/** Convierte un veredicto en la respuesta de Cursor (`permission` + mensajes). */
export function respuesta(evento: string | undefined, v: VeredictoPuente, superficie: 'agentes' | 'terminal' = 'agentes'): RespuestaCursor {
  if (superficie === 'terminal') {
    // Terminal UI: exit 0 deja pasar, exit 2 deniega; no hay ask.
    if (v.efecto === 'allow') return { stdout: '', stderr: '', exitCode: 0 };
    const r = respuesta(undefined, v);
    const motivo = JSON.parse(r.stdout).agent_message as string;
    return { stdout: `${JSON.stringify({ decision: 'deny', reason: motivo })}\n`, stderr: r.stderr, exitCode: 2 };
  }
  if (v.efecto === 'allow') return { stdout: `${JSON.stringify({ permission: 'allow' })}\n`, stderr: '', exitCode: 0 };
  if (v.efecto === 'ask' && evento && EVENTOS_CON_ASK.has(evento)) {
    const msj = `Remand pide tu aprobación (${v.regla}): ${v.motivo}`;
    return {
      stdout: `${JSON.stringify({ permission: 'ask', user_message: msj, agent_message: `${msj}. Espera la decisión de la persona; no intentes rodearlo.` })}\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  // deny (o ask en un evento que no puede preguntar).
  const pedido = v.efecto === 'ask' || v.pedidoAprobacion;
  const titulo = v.falloCerrado
    ? 'Remand bloqueó esta acción (fail-closed)'
    : pedido
      ? 'Remand: esta acción requiere aprobación humana y este paso de Cursor no puede preguntar'
      : 'Remand bloqueó esta acción';
  const user = `${titulo} (${v.regla}): ${v.motivo}`;
  const agent = pedido
    ? `${user}. La acción no se ejecutó. Pedile a la persona que la haga ella misma o que ajuste la política; no reintentes por otro camino.`
    : `${user}. La acción no se ejecutó. No la reintentes sin cambiar el pedido o la política.`;
  return {
    stdout: `${JSON.stringify({ permission: 'deny', user_message: user, agent_message: agent })}\n`,
    stderr: `${user}\n`,
    exitCode: 2,
  };
}
