import path from 'node:path';
import type { HookPayload } from '@remand/hook-claude/io';
import { citarShell, payloadsDeParche, type VeredictoPuente } from '@remand/hook-claude/puente';

/**
 * Traducción entre el hook PreToolUse de OpenAI Codex CLI y el payload que
 * entiende `remand pre`. El formato de entrada de Codex ya se parece al de
 * Claude Code (`tool_name`, `tool_input.command`); lo que cambia es
 * `apply_patch` (el parche entero viaja en `tool_input.command`) y que Codex
 * no sabe preguntar desde PreToolUse.
 * Referencias (consultadas el 2026-12-11):
 *   https://developers.openai.com/codex/hooks
 *   https://github.com/openai/codex/tree/main/codex-rs/hooks/schema/generated
 */

export interface EntradaCodex {
  hook_event_name?: string;
  session_id?: string;
  turn_id?: string;
  cwd?: string;
  workspace_cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  review_only?: boolean;
  [clave: string]: unknown;
}

export interface TraduccionCodex {
  payloads: HookPayload[];
  /** true si Codex avisa que es sólo una revisión (no se ejecuta nada): no se toman respaldos. */
  soloRevision: boolean;
}

/** Nombres que Codex usa para la shell (el canónico es `Bash`; el resto, por versiones viejas). */
const SHELL = new Set(['Bash', 'bash', 'shell', 'local_shell', 'exec_command', 'unified_exec', 'container.exec']);

export function leerEntrada(raw: string): EntradaCodex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('el evento de Codex no es JSON válido');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('el evento de Codex debe ser un objeto JSON');
  return parsed as EntradaCodex;
}

function texto(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function objetoDe(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (v === undefined || v === null) return {};
  return { value: v };
}

/** `command` puede ser texto o, en la herramienta shell vieja, un argv (`["bash","-lc","..."]`). */
function comandoDe(input: Record<string, unknown>): string | undefined {
  const c = input.command ?? input.cmd;
  if (typeof c === 'string') return texto(c);
  if (Array.isArray(c) && c.length && c.every((x) => typeof x === 'string')) return (c as string[]).map(citarShell).join(' ');
  return undefined;
}

export function traducir(e: EntradaCodex): TraduccionCodex {
  if (e.hook_event_name !== undefined && e.hook_event_name !== 'PreToolUse') {
    throw new Error(`evento de Codex no soportado por Remand: ${String(e.hook_event_name)} (sólo PreToolUse)`);
  }
  const herramienta = texto(e.tool_name);
  if (!herramienta) throw new Error('PreToolUse sin tool_name');
  const cwdSesion = texto(e.cwd) ?? texto(e.workspace_cwd);
  if (!cwdSesion) throw new Error('el evento no trae cwd: no se puede saber sobre qué carpeta actúa');
  const input = objetoDe(e.tool_input);
  const workdir = texto(input.workdir) ?? texto(input.working_directory);
  const cwd = workdir ? path.resolve(cwdSesion, workdir) : path.resolve(cwdSesion);
  const base: HookPayload = {
    hook_event_name: 'PreToolUse',
    agent_id: 'codex',
    session_id: texto(e.session_id),
    tool_use_id: texto(e.tool_use_id),
    cwd,
  };
  const soloRevision = e.review_only === true;

  if (herramienta === 'apply_patch') {
    const parche = texto(input.command) ?? texto(input.patch) ?? texto(input.input);
    return { payloads: payloadsDeParche(parche ?? '', base), soloRevision };
  }
  if (SHELL.has(herramienta)) {
    const command = comandoDe(input);
    if (!command) throw new Error(`${herramienta} sin comando`);
    return { payloads: [{ ...base, tool_name: 'Bash', tool_input: { command } }], soloRevision };
  }
  // MCP (`mcp__servidor__herramienta`) y otras funciones locales (update_plan, spawn_agent, view_image...).
  return { payloads: [{ ...base, tool_name: herramienta, tool_input: input }], soloRevision };
}

export interface RespuestaCodex {
  stdout: string;
  stderr: string;
  exitCode: 0 | 2;
}

/**
 * allow → exit 0 sin salida. Todo lo demás → exit 2 con el motivo en stderr
 * (Codex lo documenta como bloqueo). `ask` no existe en PreToolUse de Codex
 * (lo marca como fallo y deja correr la herramienta), así que se entrega deny.
 */
export function respuesta(v: VeredictoPuente): RespuestaCodex {
  if (v.efecto === 'allow') return { stdout: '', stderr: '', exitCode: 0 };
  const pedido = v.efecto === 'ask' || v.pedidoAprobacion;
  const titulo = v.falloCerrado
    ? 'Remand bloqueó esta acción (fail-closed)'
    : pedido
      ? 'Remand: esta acción requiere aprobación humana y Codex no puede preguntar desde un hook'
      : 'Remand bloqueó esta acción';
  const cola = pedido
    ? 'La acción no se ejecutó. Pedile a la persona que la haga ella misma o que ajuste la política; no la reintentes por otro camino.'
    : 'La acción no se ejecutó. No la reintentes sin cambiar el pedido o la política.';
  return { stdout: '', stderr: `${titulo} (${v.regla}): ${v.motivo}\n${cola}\n`, exitCode: 2 };
}
