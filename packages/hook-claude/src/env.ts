import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TrustStore } from '@remand/motor/policy-engine';

export interface HookEnvironment {
  homeDir: string;
  remandHome: string;
  policyPath: string;
  policyStatePath: string;
  auditPath: string;
  cursorPath: string;
  auditAnchorPath: string;
  localHeadPath: string;
  workerLockPath: string;
  auditConflictPath: string;
  hookFallbackLogPath: string;
  installationTokenPath: string;
  installationToken?: string;
  installationIdPath: string;
  protectedStatePaths: string[];
  platform: NodeJS.Platform;
  strict: boolean;
  strictAllowlist: boolean;
  client: string;
  deadlineMs: number;
  maxInputBytes: number;
  flushTimeoutMs: number;
  flushAttempts: number;
  flushBackoffMs: number;
  auditMaxEntries: number;
  auditMaxBytes: number;
  eagerFlush: boolean;
  asyncFlush: boolean;
  compliance: boolean;
  apiUrl?: string;
  apiKey?: string;
  cwd: string;
  /**
   * Raíces de confianza inyectadas en proceso (tests/embebedores). `hookEnvironment()`
   * nunca las llena: no hay variable de entorno ni opción de CLI que las active.
   */
  trustStores?: Partial<Record<'policy' | 'audit', TrustStore>>;
}

export const REMAND_HOME_DIR_NAME = '.remand';

export function hookEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv
): HookEnvironment {
  // Git Bash can set HOME to a POSIX-style path on Windows; USERPROFILE is the
  // path Windows APIs understand.
  const homeDir =
    process.platform === 'win32'
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir();
  const remandHome = env.REMAND_HOME
    ? path.resolve(env.REMAND_HOME)
    : path.join(homeDir, REMAND_HOME_DIR_NAME);
  const policyPath = env.REMAND_POLICY_PATH
    ? path.resolve(env.REMAND_POLICY_PATH)
    : path.join(remandHome, 'policies.json');
  const auditPath = env.REMAND_AUDIT_PATH
    ? path.resolve(env.REMAND_AUDIT_PATH)
    : path.join(remandHome, 'audit', 'wal.jsonl');
  const cursorPath = env.REMAND_FLUSH_CURSOR
    ? path.resolve(env.REMAND_FLUSH_CURSOR)
    : path.join(remandHome, 'audit', 'flush-cursor.json');
  const policyStatePath = path.join(remandHome, 'policy-state.json');
  const auditAnchorPath = path.join(remandHome, 'audit', 'server-anchor.json');
  const localHeadPath = path.join(remandHome, 'audit', 'local-head.json');
  const workerLockPath = path.join(remandHome, 'audit', 'flush-worker.lock');
  const auditConflictPath = path.join(remandHome, 'audit', 'delivery-conflict.json');
  const installationIdPath = path.join(remandHome, 'installation-id');
  const installationTokenPath = path.join(remandHome, 'installation-token');
  const hookFallbackLogPath = env.REMAND_HOOK_FALLBACK_LOG
    ? path.resolve(env.REMAND_HOOK_FALLBACK_LOG)
    : path.join(remandHome, 'hook-fallback.log');
  const strict =
    env.REMAND_ENV === 'production' ||
    env.REMAND_ENV === 'sensitive' ||
    env.REMAND_REQUIRE_POLICY === '1' ||
    env.REMAND_SENSITIVITY === 'confidential' ||
    env.REMAND_SENSITIVITY === 'restricted';
  const clientFlag = argv.indexOf('--client');
  const client = (clientFlag >= 0 ? argv[clientFlag + 1] : undefined) ?? env.REMAND_CLIENT ?? 'generic';
  const apiUrl = env.REMAND_API_URL;
  const compliance = env.REMAND_COMPLIANCE === '1' || env.REMAND_MODE === 'compliance';
  const eagerFlush = Boolean(apiUrl) && (compliance || env.REMAND_EAGER_FLUSH === '1');

  return {
    homeDir,
    remandHome,
    policyPath,
    policyStatePath,
    auditPath,
    cursorPath,
    auditAnchorPath,
    localHeadPath,
    workerLockPath,
    auditConflictPath,
    hookFallbackLogPath,
    installationTokenPath,
    installationToken: env.REMAND_INSTALLATION_TOKEN ?? readTrimmedFile(installationTokenPath),
    installationIdPath,
    protectedStatePaths: [
      remandHome,
      policyPath,
      // Hosts aprendidos (remand red aprobar): junto a la política; el agente no los escribe.
      path.join(path.dirname(policyPath), 'red-aprobados.json'),
      policyStatePath,
      auditPath,
      cursorPath,
      auditAnchorPath,
      localHeadPath,
      workerLockPath,
      auditConflictPath,
      installationTokenPath,
      installationIdPath,
    ],
    platform: process.platform,
    strict,
    strictAllowlist: strict || env.REMAND_STRICT_ALLOWLIST === '1',
    client,
    deadlineMs: parsePositiveInt(env.REMAND_HOOK_DEADLINE_MS, 1500),
    maxInputBytes: parsePositiveInt(env.REMAND_HOOK_MAX_INPUT_BYTES, 1024 * 1024),
    flushTimeoutMs: parsePositiveInt(env.REMAND_FLUSH_TIMEOUT_MS, 1500),
    flushAttempts: parsePositiveInt(env.REMAND_FLUSH_ATTEMPTS, 3),
    flushBackoffMs: parseNonNegativeInt(env.REMAND_FLUSH_BACKOFF_MS, 250),
    auditMaxEntries: parseNonNegativeInt(env.REMAND_AUDIT_MAX_ENTRIES, 50_000),
    auditMaxBytes: parseNonNegativeInt(env.REMAND_AUDIT_MAX_BYTES, 64 * 1024 * 1024),
    eagerFlush,
    asyncFlush: Boolean(apiUrl) && !eagerFlush && env.REMAND_ASYNC_FLUSH !== '0',
    compliance,
    apiUrl,
    apiKey: env.REMAND_API_KEY,
    cwd: process.cwd(),
  };
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function readTrimmedFile(filePath: string): string | undefined {
  try {
    const value = fs.readFileSync(filePath, 'utf8').trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Synchronous sleep; used only by the fault-injection harness. */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
