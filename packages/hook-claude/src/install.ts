import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rutaBinHook } from './bin.js';

export type InstallScope = 'project' | 'global' | 'user';

export interface InstallOptions {
  scope?: InstallScope;
  settingsPath?: string;
  print?: boolean;
}

export interface InstallResult {
  settingsPath: string;
  preCommand: string;
  postCommand: string;
  written: boolean;
}

export interface UninstallResult {
  settingsPath: string;
  written: boolean;
  removedPre: number;
  removedPost: number;
}

type Settings = Record<string, unknown>;

export interface InstallPlan {
  settingsPath: string;
  preCommand: string;
  postCommand: string;
  /** Texto actual del archivo (null si no existe). */
  before: string | null;
  /** Lo que se escribiría. */
  settings: Settings;
  /** true si escribir cambiaría el contenido (se ignora el formato). */
  changes: boolean;
}

/** Calcula la instalación sin escribir: sirve para respaldar antes y para saber si es un no-op. */
export function planInstallHook(options: InstallOptions = {}): InstallPlan {
  const settingsPath = resolveSettingsPath(options);
  const before = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : null;
  const previous = before === null ? null : JSON.stringify(readSettings(settingsPath));
  const result = buildInstalledSettings(settingsPath);
  return { ...result, before, changes: previous !== JSON.stringify(result.settings) };
}

export function installHook(options: InstallOptions = {}): InstallResult {
  const settingsPath = resolveSettingsPath(options);
  const { preCommand, postCommand, settings } = buildInstalledSettings(settingsPath);
  if (options.print) return { settingsPath, preCommand, postCommand, written: false };
  writeSettingsAtomic(settingsPath, settings);
  return { settingsPath, preCommand, postCommand, written: true };
}

function buildInstalledSettings(settingsPath: string): { settingsPath: string; preCommand: string; postCommand: string; settings: Settings } {
  const preCommand = hookCommand('pre');
  const postCommand = hookCommand('post');
  const settings = fs.existsSync(settingsPath) ? readSettings(settingsPath) : {};
  const hooks = isRecord(settings.hooks) ? { ...settings.hooks } : {};

  // PreToolUse is the guard: if it cannot start or times out, block the tool
  // call instead of letting it run (Claude Code >= 2.1.295, `onFailure`).
  // https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails
  hooks.PreToolUse = mergeHookEvent(hooks.PreToolUse, preCommand, 'block');
  hooks.PostToolUse = mergeHookEvent(hooks.PostToolUse, postCommand);
  settings.hooks = hooks;
  return { settingsPath, preCommand, postCommand, settings };
}

/** Entradas de Remand en un settings.json ya leído (para `remand doctor`). */
export function remandHookCommands(settings: Settings): { pre: Array<{ command: string; onFailure?: string }>; post: string[] } {
  const hooks = isRecord(settings.hooks) ? settings.hooks : {};
  const commands = (event: unknown) =>
    (Array.isArray(event) ? event : [])
      .filter(isReinsEntry)
      .flatMap((entry) => (Array.isArray((entry as Record<string, unknown>).hooks) ? ((entry as Record<string, unknown>).hooks as unknown[]) : []))
      .filter((hook): hook is Record<string, unknown> => isRecord(hook) && typeof hook.command === 'string');
  return {
    pre: commands(hooks.PreToolUse).map((hook) => ({ command: String(hook.command), ...(typeof hook.onFailure === 'string' ? { onFailure: hook.onFailure } : {}) })),
    post: commands(hooks.PostToolUse).map((hook) => String(hook.command)),
  };
}

export function readSettingsFile(filePath: string): Settings {
  return readSettings(filePath);
}

export function uninstallHook(options: InstallOptions = {}): UninstallResult {
  const settingsPath = resolveSettingsPath(options);
  if (!fs.existsSync(settingsPath)) {
    return { settingsPath, written: false, removedPre: 0, removedPost: 0 };
  }
  const settings = readSettings(settingsPath);
  if (!isRecord(settings.hooks)) {
    return { settingsPath, written: false, removedPre: 0, removedPost: 0 };
  }
  const hooks = { ...settings.hooks };
  const pre = removeReinsEntries(hooks.PreToolUse);
  const post = removeReinsEntries(hooks.PostToolUse);
  if (pre.removed === 0 && post.removed === 0) {
    return { settingsPath, written: false, removedPre: 0, removedPost: 0 };
  }
  hooks.PreToolUse = pre.entries;
  hooks.PostToolUse = post.entries;
  settings.hooks = hooks;
  writeSettingsAtomic(settingsPath, settings);
  return { settingsPath, written: true, removedPre: pre.removed, removedPost: post.removed };
}

export function currentSettings(options: InstallOptions = {}): Settings {
  const settingsPath = resolveSettingsPath(options);
  return fs.existsSync(settingsPath) ? readSettings(settingsPath) : {};
}

export function hookCommand(event: 'pre' | 'post'): string {
  const override = process.env.REINS_HOOK_COMMAND;
  if (override) return `${override} ${event} --client claude-code`;
  const bin = rutaBinHook();
  return [quotePart(process.execPath), quotePart(bin), event, '--client', 'claude-code'].join(' ');
}

function resolveSettingsPath(options: InstallOptions): string {
  if (options.settingsPath) return path.resolve(options.settingsPath);
  return options.scope === 'global' || options.scope === 'user'
    ? path.join(os.homedir(), '.claude', 'settings.json')
    : path.join(process.cwd(), '.claude', 'settings.json');
}

function mergeHookEvent(existing: unknown, command: string, onFailure?: 'block'): unknown[] {
  const list = Array.isArray(existing) ? existing : [];
  const preserved = list.filter((entry) => !isReinsEntry(entry));
  return [{ hooks: [{ type: 'command', command, ...(onFailure ? { onFailure } : {}) }] }, ...preserved];
}

function removeReinsEntries(existing: unknown): { entries: unknown[]; removed: number } {
  const list = Array.isArray(existing) ? existing : [];
  const entries = list.filter((entry) => !isReinsEntry(entry));
  return { entries, removed: list.length - entries.length };
}

function isReinsEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry._reins) return true;
  const hooks = entry.hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((hook) => isRecord(hook) && typeof hook.command === 'string' && isRemandCommand(hook.command));
}

/** `.../reins-hook.js pre ...` (0.5.x) o `.../remand.js pre ...` / `remand pre ...` (0.6.x). */
export function isRemandCommand(command: string): boolean {
  if (command.includes('reins-hook')) return true;
  return /(?:^|[\\/'"\s])remand(?:\.m?js)?['"]?\s+(?:pre|post)(?:\s|$)/.test(command);
}

function readSettings(filePath: string): Settings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error(`cannot parse ${filePath}: refusing to overwrite an invalid settings file`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object`);
  return parsed;
}

function writeSettingsAtomic(settingsPath: string, settings: Settings): void {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(settingsPath), 0o700); } catch { /* Windows ACLs are separate. */ }
  const temporary = `${settingsPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, settingsPath);
    try {
      fs.chmodSync(settingsPath, 0o600);
    } catch {
      // Windows ACLs are hardened separately with icacls.
    }
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Preserve the original write error.
    }
    throw error;
  }
}

function quotePart(value: string): string {
  if (process.platform === 'win32') return `"${value.replace(/"/g, '\\"')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
