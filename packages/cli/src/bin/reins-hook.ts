#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  evaluateAction,
  type ActionEnvelope,
  type Decision,
} from '@remand/motor/policy-engine';
import { analizar, analizarAccion, type ContextoMotor } from '@remand/motor';
import {
  borrarRespaldo,
  configDeshacer,
  idValido,
  leerManifiesto,
  listarRespaldos,
  parsearDuracion,
  podar,
  raizProyecto,
  respaldarAntes,
  restaurarRespaldo,
  verificarRespaldo,
} from '@remand/deshacer';
import { appVersion } from '@remand/motor/version';
import {
  appendAudit,
  findDecisionByToolUseId,
  flushAudit,
  getInstallationId,
  recordHookFailure,
  readAuditAnchor,
  readAuditEntries,
  readLocalHead,
  prepareAuditLayout,
  verifyAuditFile,
  withFinalEffects,
} from '@remand/hook-claude/audit';
import { hookEnvironment, sleepSync } from '@remand/hook-claude/env';
import { buildEnvelope, payloadCwd, readPayload, type HookPayload } from '@remand/hook-claude/io';
import { installHook, uninstallHook } from '@remand/hook-claude/install';
import { registrarBinHook } from '@remand/hook-claude/bin';
import { hardenWindowsAcl } from '@remand/hook-claude/acl';
import { runBackgroundFlush, startAsyncFlush } from '@remand/hook-claude/delivery';
import { deliverDecision, emitInternalDeny, planDecision, tinyDecision, writeStderr, writeStdout, type DecisionEmission } from '@remand/hook-claude/mapping';
import { initPolicy, loadHookPolicy } from '@remand/hook-claude/policy-store';
import { digestAction, digestValue, redactPreview } from '@remand/hook-claude/redact';

async function main(): Promise<void> {
  // Este archivo es el binario (`remand` o su alias `reins-hook`): el instalador y el
  // flush en segundo plano deben apuntar aquí, esté donde esté instalado.
  registrarBinHook(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const command = args[0] ?? 'pre';
  switch (command) {
    case 'pre':
      await runPre();
      return;
    case 'post':
      await runPost();
      return;
    case 'policy':
      runPolicy(args.slice(1));
      return;
    case 'audit':
      await runAudit(args.slice(1));
      return;
    case 'flush':
      await runFlush(args.slice(1));
      return;
    case 'install':
      await runInstall(args.slice(1));
      return;
    case 'uninstall':
      runUninstall(args.slice(1));
      return;
    case 'deshacer':
    case 'undo':
      runDeshacer(args.slice(1));
      return;
    case 'boveda':
    case 'vault': {
      // import dinámico: el hook (`remand pre`) no carga la bóveda y su latencia no cambia
      const { cliBoveda } = await import('@remand/boveda/cli');
      process.exit(await cliBoveda(args.slice(1)));
    }
    case 'run': {
      const { cliRun } = await import('@remand/boveda/cli');
      process.exit(await cliRun(args.slice(1)));
    }
    case 'version':
    case '--version':
    case '-v':
      writeStdout(`reins-hook ${appVersion()}\n`);
      return;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return;
    default:
      writeStderr(`reins-hook: unknown command '${command}'\n\n`);
      printHelp(2);
      process.exit(2);
  }
}

async function runPre(): Promise<void> {
  const started = performance.now();
  const environment = hookEnvironment();
  let payload: HookPayload | undefined;
  let envelope: ActionEnvelope | undefined;
  let decision: Decision;
  let contextoMotor: ContextoMotor | undefined;
  let snapshotId: string | undefined;

  try {
    const fault = process.env.REINS_HOOK_FAULT;
    if (fault === 'throw') throw new Error('injected fault (REINS_HOOK_FAULT=throw)');
    const delay = Number.parseInt(process.env.REINS_HOOK_TEST_DELAY_MS ?? '0', 10);
    if (Number.isFinite(delay) && delay > 0) sleepSync(delay);

    payload = readPayload(environment);
    environment.cwd = payloadCwd(payload, environment);
    envelope = buildEnvelope(payload, environment);
    const policy = loadHookPolicy(environment);
    const evaluationContext = {
      cwd: envelope.action.cwd ?? environment.cwd,
      homeDir: environment.homeDir,
      platform: environment.platform,
      env: process.env,
      protectedStatePaths: environment.protectedStatePaths,
      strictPolicy: environment.strict,
      strictAllowlist: environment.strictAllowlist,
      now: new Date(),
    };
    contextoMotor = { ...evaluationContext, rutasProtegidas: policy.snapshot?.workspace.protectedPaths ?? [] };
    decision = evaluateAction(
      envelope,
      policy,
      evaluationContext,
      { strictPolicy: environment.strict, strictAllowlist: environment.strictAllowlist, analyzer: analizarAccion }
    );
    const elapsed = performance.now() - started;
    if (elapsed > environment.deadlineMs) {
      decision = tinyDecision(
        'deny',
        'hook.deadline-exceeded',
        `evaluation took ${Math.round(elapsed)} ms, above the ${environment.deadlineMs} ms deadline`,
        decision.policyVersion
      );
      const recorded = recordHookFailure(environment, decision.reason, {
        ruleId: 'hook.deadline-exceeded',
        failureContext: { phase: 'deadline', latencyMs: Math.round(elapsed), deadlineMs: environment.deadlineMs },
      });
      if (recorded === 'wal' && environment.asyncFlush) startAsyncFlush(environment);
    }
  } catch (error) {
    decision = tinyDecision('deny', 'hook.internal-error', message(error));
    const recorded = recordHookFailure(environment, `hook execution failed: ${message(error)}`, {
      ruleId: 'hook.internal-error',
      failureContext: { phase: 'evaluation' },
    });
    if (recorded === 'wal' && environment.asyncFlush) startAsyncFlush(environment);
  }

  if (environment.strict && decision.effect !== 'deny') {
    try {
      if (!readAuditAnchor(environment)) {
        decision = tinyDecision(
          'deny',
          'audit.anchor-required',
          'production requires a valid signed audit checkpoint before the first ALLOW or ASK',
          decision.policyVersion
        );
      }
    } catch (error) {
      decision = tinyDecision('deny', 'audit.anchor-required', message(error), decision.policyVersion);
    }
  }

  // Deshacer: si la acción va a pasar (o a preguntarle a un humano) y destruye o
  // pisa datos locales, respaldar antes. Sin respaldo no pasa sola (fail-closed).
  if (envelope && contextoMotor && planDecision(decision, environment.client).emittedEffect !== 'deny') {
    const resultado = deshacerAntes(envelope, contextoMotor, decision, payload, environment);
    snapshotId = resultado.snapshotId;
    decision = resultado.decision;
  }

  let emission = planDecision(decision, environment.client);
  const elapsed = performance.now() - started;
  try {
    appendAudit({ ...decisionAuditInput(emission, decision, envelope, payload, environment, elapsed), ...(snapshotId ? { snapshotId } : {}) }, environment);
  } catch (error) {
    const engineEffect = decision.effect;
    const auditRule = message(error).startsWith('audit.buffer-full') ? 'audit.buffer-full' : 'audit.write-failed';
    decision = tinyDecision(
      'deny',
      auditRule,
      `fail-closed: audit WAL is not writable or its signed anchor is inconsistent (${message(error)})`,
      decision.policyVersion
    );
    emission = { ...planDecision(decision, environment.client), engineEffect };
    const recorded = recordHookFailure(environment, `decision audit append failed: ${message(error)}`, {
      ruleId: auditRule,
      failureContext: { phase: 'decision-audit' },
    });
    if (recorded === 'wal' && environment.asyncFlush) startAsyncFlush(environment);
  }

  if (environment.asyncFlush) startAsyncFlush(environment);

  if (environment.eagerFlush && environment.apiUrl) {
    try {
      await flushAudit(environment, environment.apiUrl, environment.apiKey, {
        timeoutMs: environment.flushTimeoutMs,
      });
    } catch (error) {
      const engineEffect = emission.engineEffect;
      decision = tinyDecision(
        'deny',
        'audit.eager-flush-failed',
        `eager signed audit checkpoint failed (${message(error)})`,
        decision.policyVersion
      );
      emission = { ...planDecision(decision, environment.client), engineEffect };
      const recorded = recordHookFailure(environment, `eager signed audit checkpoint failed: ${message(error)}`, {
        ruleId: 'audit.eager-flush-failed',
        failureContext: { phase: 'eager-flush', deliveryError: message(error) },
      });
      if (recorded === 'wal' && environment.asyncFlush) startAsyncFlush(environment);
      try {
        appendAudit(deliveryAuditInput(emission, envelope, payload, environment, started), environment);
      } catch {
        // The deny remains fail-closed even if the follow-up audit cannot be written.
      }
    }
  }

  emission = deliverDecision(emission);
  if (emission.deliveryError) {
    const recorded = recordHookFailure(environment, `decision delivery failed: ${emission.deliveryError}`, {
      ruleId: 'hook.delivery-failed',
      failureContext: { phase: 'delivery', deliveryError: emission.deliveryError },
    });
    if (recorded === 'wal' && environment.asyncFlush) startAsyncFlush(environment);
    try {
      appendAudit(deliveryAuditInput(emission, envelope, payload, environment, started), environment);
    } catch {
      // Delivery already failed closed with exit 2.
    }
  }
  process.exit(emission.exitCode);
}

function deshacerAntes(
  envelope: ActionEnvelope,
  contexto: ContextoMotor,
  decision: Decision,
  payload: HookPayload | undefined,
  environment: ReturnType<typeof hookEnvironment>
): { decision: Decision; snapshotId?: string } {
  const config = configDeshacer();
  if (!config.activo) return { decision };
  let juicios;
  try {
    juicios = analizar(envelope, contexto)?.juicios;
  } catch (error) {
    return { decision: escalarSinRespaldo(decision, config.alFallar, 'deshacer.fallo', `could not analyze the action for the undo snapshot (${message(error)})`) };
  }
  if (!juicios) return { decision };
  const resultado = respaldarAntes(juicios, {
    comando: redactPreview(envelope.action.command ?? envelope.action.path ?? envelope.tool.name),
    herramienta: envelope.tool.name,
    agente: envelope.agent.id,
    cliente: environment.client,
    cwd: envelope.action.cwd ?? environment.cwd,
    toolUseId: payload?.tool_use_id,
    sessionId: payload?.session_id,
    regla: decision.ruleId,
    veredicto: decision.effect,
  }, config);
  if (resultado.estado === 'creado' && resultado.manifiesto) {
    const id = resultado.manifiesto.id;
    // El id viaja en el motivo para que el humano (o el agente) sepa cómo deshacer.
    const nota = `undo snapshot ${id} (restore with: reins-hook deshacer ${id})`;
    return { decision: { ...decision, reason: decision.reason ? `${decision.reason} [${nota}]` : nota }, snapshotId: id };
  }
  if (resultado.estado === 'limite') return { decision: escalarSinRespaldo(decision, config.alFallar, 'deshacer.limite', resultado.motivo ?? 'undo snapshot too large') };
  if (resultado.estado === 'fallo') return { decision: escalarSinRespaldo(decision, config.alFallar, 'deshacer.fallo', resultado.motivo ?? 'undo snapshot failed') };
  return { decision };
}

/** Sin respaldo, una acción destructiva no pasa sola: ask (o deny si así se configuró). */
function escalarSinRespaldo(decision: Decision, alFallar: 'ask' | 'deny', regla: string, motivo: string): Decision {
  const texto = `${motivo}; the action would run without a way to undo it${decision.effect === 'ask' ? ` (and: ${decision.reason})` : ''}`;
  if (alFallar === 'deny') return { ...tinyDecision('deny', regla, texto, decision.policyVersion), policySource: decision.policySource, policyHash: decision.policyHash };
  return { ...tinyDecision('ask', decision.effect === 'ask' ? decision.ruleId : regla, decision.effect === 'ask' ? `${decision.reason} [${motivo}: no undo snapshot]` : texto, decision.policyVersion), policySource: decision.policySource, policyHash: decision.policyHash };
}

function decisionAuditInput(
  emission: DecisionEmission,
  decision: Decision,
  envelope: ActionEnvelope | undefined,
  payload: HookPayload | undefined,
  environment: ReturnType<typeof hookEnvironment>,
  elapsed: number
) {
  return {
    event: 'decision' as const,
    tool: envelope?.tool.name ?? 'unknown',
    toolUseId: payload?.tool_use_id,
    sessionId: payload?.session_id,
    agent: envelope?.agent.id ?? 'generic',
    cwd: envelope?.action.cwd ?? environment.cwd,
    actionDigest: envelope ? digestAction(envelope) : digestValue({ error: decision.reason }),
    actionPreview: envelope
      ? redactPreview(envelope.action.command ?? envelope.action.path ?? envelope.tool.name)
      : '',
    decision: emission.emittedEffect.toUpperCase(),
    effect: emission.emittedEffect,
    engineEffect: emission.engineEffect,
    emittedEffect: emission.emittedEffect,
    ruleId: emission.ruleId,
    reason: emission.reason,
    policyVersion: decision.policyVersion,
    policySource: decision.policySource,
    policyHash: decision.policyHash,
    latencyMs: round(elapsed),
  };
}

function deliveryAuditInput(
  emission: DecisionEmission,
  envelope: ActionEnvelope | undefined,
  payload: HookPayload | undefined,
  environment: ReturnType<typeof hookEnvironment>,
  started: number
) {
  return {
    event: 'delivery' as const,
    tool: envelope?.tool.name ?? 'unknown',
    toolUseId: payload?.tool_use_id,
    sessionId: payload?.session_id,
    agent: envelope?.agent.id ?? 'generic',
    cwd: envelope?.action.cwd ?? environment.cwd,
    actionDigest: envelope ? digestAction(envelope) : digestValue({ error: emission.reason }),
    actionPreview: '',
    decision: 'DELIVERY_FAILED',
    effect: emission.emittedEffect,
    engineEffect: emission.engineEffect,
    emittedEffect: emission.emittedEffect,
    ruleId: emission.ruleId,
    reason: emission.reason,
    deliveryError: emission.deliveryError,
    latencyMs: round(performance.now() - started),
  };
}

async function runPost(): Promise<void> {
  const started = performance.now();
  const environment = hookEnvironment();
  try {
    const payload = readPayload(environment);
    environment.cwd = payloadCwd(payload, environment);
    const envelope = buildEnvelope(payload, environment);
    const prior = payload.tool_use_id ? findDecisionByToolUseId(environment.auditPath, payload.tool_use_id) : null;
    const actionDigest = digestAction(envelope);
    const mismatch = Boolean(
      prior &&
      (prior.tool !== envelope.tool.name ||
        prior.sessionId !== payload.session_id ||
        prior.actionDigest !== actionDigest)
    );
    const priorEffect = prior && 'finalEffect' in prior ? String(prior.finalEffect) : prior?.effect;
    const unexpected = !mismatch && priorEffect === 'deny';
    const outcome = toolOutcome(payload.tool_response);
    appendAudit(
      {
        event: 'tool.completed',
        tool: envelope.tool.name,
        toolUseId: payload.tool_use_id,
        sessionId: payload.session_id,
        agent: envelope.agent.id,
        cwd: envelope.action.cwd ?? environment.cwd,
        actionDigest,
        actionPreview: redactPreview(envelope.action.command ?? envelope.action.path ?? envelope.tool.name),
        decision: mismatch ? 'mismatch' : unexpected ? 'unexpected-after-deny' : prior ? 'observed' : 'unlinked',
        effect: mismatch || unexpected ? 'deny' : prior?.effect,
        ruleId: mismatch ? 'audit.post-mismatch' : unexpected ? 'audit.post-after-deny' : prior?.ruleId ?? 'audit.unlinked-post',
        reason: mismatch
          ? 'PostToolUse tool, session, or actionDigest does not match the PreToolUse decision'
          : unexpected
            ? 'Tool ran after a DENY decision; investigate the client or hook installation'
            : prior
              ? `PostToolUse observed after ${prior.effect?.toUpperCase() ?? 'UNKNOWN'} decision`
              : 'No matching PreToolUse decision in the local WAL',
        policyVersion: prior?.policyVersion,
        policySource: prior?.policySource,
        policyHash: prior?.policyHash,
        latencyMs: round(performance.now() - started),
        responseDigest: digestValue(payload.tool_response ?? null),
        outcome: outcome.outcome,
        outcomeDetail: outcome.detail,
        preActionDigest: prior?.actionDigest,
      },
      environment
    );
    if (environment.asyncFlush) startAsyncFlush(environment);
    if (environment.eagerFlush && environment.apiUrl) {
      await flushAudit(environment, environment.apiUrl, environment.apiKey, {
        timeoutMs: environment.flushTimeoutMs,
      });
    }
    process.exit(0);
  } catch (error) {
    writeStderr(`reins-hook post failed (fail-closed): ${message(error)}\n`);
    recordHookFailure(environment, `post hook execution failed: ${message(error)}`, {
      ruleId: 'hook.post-failed',
      failureContext: { phase: 'post' },
    });
    process.exit(2);
  }
}

function toolOutcome(response: unknown): { outcome: 'success' | 'failure' | 'unknown'; detail: string } {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { outcome: 'unknown', detail: 'No structured tool outcome' };
  }
  const record = response as Record<string, unknown>;
  const signals: Array<'success' | 'failure'> = [];
  let detail = '';
  if (record.error !== undefined && record.error !== null && record.error !== false && record.error !== '') {
    signals.push('failure');
    detail = 'tool_response.error is present';
  }
  if (typeof record.is_error === 'boolean') {
    signals.push(record.is_error ? 'failure' : 'success');
    detail ||= `is_error=${record.is_error}`;
  }
  if (typeof record.success === 'boolean') signals.push(record.success ? 'success' : 'failure');
  if (typeof record.ok === 'boolean') signals.push(record.ok ? 'success' : 'failure');
  const exitCode = record.exit_code ?? record.exitCode;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) {
    signals.push(exitCode === 0 ? 'success' : 'failure');
    detail ||= `exit_code=${exitCode}`;
  }
  if (typeof record.status === 'string') {
    if (/^(?:error|failed|failure|cancelled|canceled|timeout)$/i.test(record.status)) signals.push('failure');
    if (/^(?:ok|success|succeeded|completed|done)$/i.test(record.status)) signals.push('success');
    detail ||= `status=${record.status}`;
  }
  if (signals.length === 0 || (signals.includes('success') && signals.includes('failure'))) {
    return { outcome: 'unknown', detail: detail || 'Ambiguous tool outcome' };
  }
  return { outcome: signals[0], detail: detail || (signals[0] === 'success' ? 'Successful tool response' : 'Failed tool response') };
}

function runPolicy(args: string[]): void {
  const environment = hookEnvironment();
  const subcommand = args[0] ?? 'verify';
  if (subcommand === 'path') {
    writeStdout(`${environment.policyPath}\n`);
    return;
  }
  if (subcommand === 'init') {
    try {
      const protectedPaths = flagValues(args, '--protected');
      const forced = args.includes('--force');
      const result = initPolicy(environment, { force: forced, protectedPaths });
      const acl = hardenWindowsAcl([environment.reinsHome, result.path]);
      if (!acl.ok) throw new Error(`could not harden Windows ACLs: ${acl.errors.join('; ')}`);
      writeStdout(
        `${result.created ? 'created' : 'already valid'}: ${result.path}\n` +
          `version=${result.policy.version} hash=${result.policy.hash}\n`
      );
      process.exit(0);
    } catch (error) {
      writeStderr(`reins-hook policy init failed: ${message(error)}\n`);
      process.exit(2);
    }
  }
  if (subcommand === 'show') {
    const loaded = loadHookPolicy(environment);
    if (!loaded.snapshot) {
      writeStderr(`reins-hook policy show failed: ${loaded.reason ?? 'invalid policy'}\n`);
      process.exit(2);
    }
    writeStdout(`${JSON.stringify(loaded.snapshot, null, 2)}\n`);
    process.exit(0);
  }
  if (subcommand === 'verify') {
    const loaded = loadHookPolicy(environment);
    if (!loaded.snapshot) {
      writeStderr(
        `policy INVALID: ${loaded.reason ?? 'unknown error'}${loaded.issues.length ? `\n- ${loaded.issues.join('\n- ')}` : ''}\n` +
          `path: ${environment.policyPath}\n`
      );
      process.exit(2);
    }
    writeStdout(`policy OK: version=${loaded.snapshot.version} hash=${loaded.snapshot.hash}\npath: ${environment.policyPath}\n`);
    process.exit(0);
  }
  writeStderr(`reins-hook policy: unknown subcommand '${subcommand}'\n`);
  process.exit(2);
}

async function runAudit(args: string[]): Promise<void> {
  const environment = hookEnvironment();
  const subcommand = args[0] ?? 'verify';
  if (subcommand === 'path') {
    writeStdout(`${environment.auditPath}\n`);
    return;
  }
  if (subcommand === 'verify') {
    const explicit = flagValue(args, '--path');
    const result = verifyAuditFile(
      explicit ? path.resolve(explicit) : environment.auditPath,
      readAuditAnchor(environment),
      explicit ? undefined : readLocalHead(environment)
    );
    if (result.ok) {
      writeStdout(`audit OK: entries=${result.entries} lastSeq=${result.lastSeq} lastHash=${result.lastHash}\n`);
      process.exit(0);
    }
    writeStderr(`audit INVALID:\n- ${result.errors.join('\n- ')}\n`);
    process.exit(2);
  }
  if (subcommand === 'tail') {
    const count = Number.parseInt(flagValue(args, '-n') ?? flagValue(args, '--lines') ?? '10', 10);
    const explicit = flagValue(args, '--path');
    const entries = readAuditEntries(explicit ? path.resolve(explicit) : environment.auditPath, Number.isFinite(count) ? count : 10);
    for (const entry of withFinalEffects(entries)) writeStdout(`${JSON.stringify(entry)}\n`);
    process.exit(0);
  }
  writeStderr(`reins-hook audit: unknown subcommand '${subcommand}'\n`);
  process.exit(2);
}

async function runFlush(args: string[]): Promise<void> {
  const environment = hookEnvironment();
  const baseUrl = flagValue(args, '--url') ?? process.env.REINS_API_URL;
  const apiKey = flagValue(args, '--key') ?? process.env.REINS_API_KEY;
  if (!baseUrl) {
    writeStderr('reins-hook flush: --url or REINS_API_URL is required\n');
    process.exit(2);
  }
  try {
    const background = args.includes('--background');
    const result = background
      ? await runBackgroundFlush(environment, baseUrl, apiKey, args.includes('--worker-lock-held'))
      : await flushAudit(environment, baseUrl, apiKey);
    if (!result) {
      writeStdout('audit flush worker already active; backlog retained\n');
      process.exit(0);
    }
    writeStdout(`audit flush OK: sent=${result.sent} batches=${result.batches} lastSeq=${result.lastSeq}\n`);
    writeStdout(`WAL retained (append-only): ${environment.auditPath}\n`);
    process.exit(0);
  } catch (error) {
    writeStderr(`reins-hook flush failed: ${message(error)}\n`);
    process.exit(2);
  }
}

async function runInstall(args: string[]): Promise<void> {
  try {
    const settingsPath = flagValue(args, '--settings');
    const scope = args.includes('--global') || args.includes('--user') ? 'user' : 'project';
    const print = args.includes('--print');
    const result = installHook({ scope, settingsPath, print });
    if (print) {
      writeStdout(
        JSON.stringify(
          {
            settingsPath: result.settingsPath,
            hooks: {
              PreToolUse: [{ type: 'command', command: result.preCommand, onFailure: 'block' }],
              PostToolUse: [{ type: 'command', command: result.postCommand }],
            },
          },
          null,
          2
        ) + '\n'
      );
      process.exit(0);
    }
    const environment = hookEnvironment();
    prepareAuditLayout(environment);
    await registerInstallationToken(environment);
    const acl = hardenWindowsAcl(
      [result.settingsPath, ...environment.protectedStatePaths].filter((candidate) => fs.existsSync(candidate))
    );
    if (!acl.ok) throw new Error(`could not harden Windows ACLs: ${acl.errors.join('; ')}`);
    writeStdout(`installed Reins hooks in ${result.settingsPath}\n`);
    writeStdout(`  PreToolUse:  ${result.preCommand}\n`);
    writeStdout(`  PostToolUse: ${result.postCommand}\n`);
    writeStdout(`\nNext:\n  reins-hook policy init\n  reins-hook policy verify\n  reins-hook audit verify\n`);
    writeStdout(`Policy path: ${environment.policyPath}\n`);
    process.exit(0);
  } catch (error) {
    writeStderr(`reins-hook install failed: ${message(error)}\n`);
    process.exit(2);
  }
}

async function registerInstallationToken(environment: ReturnType<typeof hookEnvironment>): Promise<void> {
  const registrationKey = process.env.REINS_HOOK_REGISTRATION_KEY;
  if (!environment.apiUrl) {
    writeStdout('Installation token: skipped (REINS_API_URL is not configured)\n');
    return;
  }
  if (!registrationKey) {
    writeStderr('Installation token: skipped; set REINS_HOOK_REGISTRATION_KEY with an approver/admin key to obtain one\n');
    return;
  }

  const installationId = getInstallationId(environment);
  const response = await fetch(`${environment.apiUrl.replace(/\/$/, '')}/v1/hook-installations`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${registrationKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ installationId, label: 'local reins-hook installation' }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`hook installation registration failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  const payload = (await response.json()) as { installationToken?: string };
  if (typeof payload.installationToken !== 'string' || payload.installationToken.length === 0) {
    throw new Error('hook installation registration did not return an installation token');
  }

  const tokenPath = environment.installationTokenPath;
  const temporary = `${tokenPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${payload.installationToken}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, tokenPath);
  const acl = hardenWindowsAcl([tokenPath]);
  if (!acl.ok) throw new Error(`could not harden installation token ACL: ${acl.errors.join('; ')}`);
  environment.installationToken = payload.installationToken;
  writeStdout('Registered hook installation token\n');
}

function runUninstall(args: string[]): void {
  try {
    const settingsPath = flagValue(args, '--settings');
    const scope = args.includes('--global') || args.includes('--user') ? 'user' : 'project';
    const result = uninstallHook({ scope, settingsPath });
    writeStdout(
      `${result.written ? 'removed' : 'no Reins entries found'}: ${result.settingsPath}\n` +
        `PreToolUse removed=${result.removedPre} PostToolUse removed=${result.removedPost}\n`
    );
    process.exit(0);
  } catch (error) {
    writeStderr(`reins-hook uninstall failed: ${message(error)}\n`);
    process.exit(2);
  }
}

function runDeshacer(args: string[]): void {
  const dir = flagValue(args, '--dir');
  const raiz = raizProyecto(dir ? path.resolve(dir) : process.cwd());
  const resto = args.filter((a, i) => a !== '--dir' && args[i - 1] !== '--dir');
  const sub = resto[0] ?? 'lista';
  const tam = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
  try {
    if (sub === 'lista' || sub === 'list') {
      const todos = listarRespaldos(raiz);
      if (!todos.length) {
        writeStdout(`No hay respaldos en ${raiz}\n`);
        process.exit(0);
      }
      writeStdout(`Respaldos en ${raiz} (del más nuevo al más viejo):\n`);
      for (const m of [...todos].reverse()) {
        const git = m.git ? ` git:${m.git.alcance}${m.git.wip ? '+cambios' : ''}${m.git.sinSeguimiento.length ? `+${m.git.sinSeguimiento.length} sin seguimiento` : ''}` : '';
        const comando = m.meta.motivo ? `(${m.meta.motivo})` : m.meta.comando.replace(/\s+/g, ' ').slice(0, 70);
        writeStdout(`  ${m.id}  ${new Date(m.creado).toLocaleString()}  ${m.archivos.length} ruta(s), ${tam(m.bytes)}${git}  ${m.meta.herramienta}: ${comando}\n`);
      }
      writeStdout(`\nVer detalle: reins-hook deshacer ver <id>    Restaurar: reins-hook deshacer <id>\n`);
      process.exit(0);
    }
    if (sub === 'ver' || sub === 'show') {
      const id = resto[1];
      if (!id) throw new Error('falta el id: reins-hook deshacer ver <id>');
      const m = leerManifiesto(raiz, id);
      const problemas = verificarRespaldo(raiz, m);
      writeStdout(`Respaldo ${m.id}\n  creado:      ${m.creado}\n  herramienta: ${m.meta.herramienta} (${m.meta.agente}, cliente ${m.meta.cliente})\n  comando:     ${m.meta.comando}\n  cwd:         ${m.meta.cwd}\n`);
      if (m.meta.motivo) writeStdout(`  motivo:      ${m.meta.motivo}\n`);
      if (m.meta.regla) writeStdout(`  veredicto:   ${m.meta.veredicto} (${m.meta.regla})\n`);
      writeStdout(`  tamaño:      ${tam(m.bytes)}, ${m.cantidadArchivos} archivo(s)\n  integridad:  ${problemas.length ? `MAL: ${problemas.join('; ')}` : 'OK'}\n`);
      if (m.archivos.length) {
        writeStdout('  rutas:\n');
        for (const a of m.archivos) writeStdout(`    ${a.tipo.padEnd(7)} ${a.ruta}  ${tam(a.bytes)}${a.contenido ? `, ${a.contenido.length} entradas` : ''}${a.omitidas?.length ? ` (sin copiar: ${a.omitidas.join(', ')})` : ''}\n`);
      }
      if (m.git) {
        writeStdout(`  git (${m.git.alcance}): repo ${m.git.repo}\n    HEAD ${m.git.head ?? '(vacío)'}${m.git.rama ? ` en ${m.git.rama}` : ' (suelto)'}\n    cambios sin commitear: ${m.git.wip ?? 'ninguno'}\n    ramas: ${Object.keys(m.git.ramas).length}, stashes: ${m.git.stashes.length}, sin seguimiento copiados: ${m.git.sinSeguimiento.length}\n    refs: refs/remand/snapshots/${m.id}/*\n`);
      }
      if (m.sinCobertura.length) writeStdout(`  NO cubierto (objetivo desconocido antes de ejecutar):\n${m.sinCobertura.map((x) => `    - ${x}`).join('\n')}\n`);
      process.exit(0);
    }
    if (sub === 'limpiar' || sub === 'prune') {
      const todo = resto.includes('--todo') || resto.includes('--all');
      const edad = flagValue(resto, '--mas-viejos-que') ?? flagValue(resto, '--older-than');
      const max = flagValue(resto, '--dejar');
      const config = configDeshacer();
      const borrados = todo
        ? listarRespaldos(raiz).map((m) => (borrarRespaldo(raiz, m), m.id))
        : podar(raiz, { dias: edad ? parsearDuracion(edad) : config.dias, maxRespaldos: max ? Number.parseInt(max, 10) : config.maxRespaldos });
      writeStdout(borrados.length ? `Borrados ${borrados.length} respaldo(s): ${borrados.join(', ')}\n` : 'Nada que borrar.\n');
      process.exit(0);
    }
    if (sub === 'ayuda' || sub === 'help' || sub === '--help' || sub === '-h') {
      writeStdout(AYUDA_DESHACER);
      process.exit(0);
    }
    const id = sub === 'restaurar' || sub === 'restore' ? resto[1] : sub;
    if (!id || !idValido(id)) throw new Error(`subcomando o id desconocido '${id ?? sub}'\n${AYUDA_DESHACER}`);
    const r = restaurarRespaldo(raiz, id, configDeshacer());
    writeStdout(`Restaurado ${id}.\n`);
    if (r.previo) writeStdout(`  El estado anterior quedó en ${r.previo.id} (para volver: reins-hook deshacer ${r.previo.id})\n`);
    for (const ruta of r.restaurados) writeStdout(`  restaurado: ${ruta}\n`);
    for (const nota of r.notas) writeStdout(`  ${nota}\n`);
    process.exit(0);
  } catch (error) {
    writeStderr(`reins-hook deshacer: ${message(error)}\n`);
    process.exit(2);
  }
}

const AYUDA_DESHACER = `Uso:
  reins-hook deshacer lista                       Respaldos del proyecto
  reins-hook deshacer ver <id>                    Qué contiene un respaldo y si está intacto
  reins-hook deshacer <id>                        Restaurar (antes respalda el estado actual)
  reins-hook deshacer limpiar [--mas-viejos-que 7d] [--dejar N] [--todo]
Opción: --dir <ruta> para otro proyecto (por defecto, el actual).
`;

function printHelp(exitCode = 0): void {
  const text = `reins-hook ${appVersion()}

Usage:
  reins-hook [pre]                 Evaluate a PreToolUse payload from stdin
  reins-hook post                  Record a PostToolUse observation
  reins-hook install [--user]      Install PreToolUse/PostToolUse into .claude/settings.json
  reins-hook uninstall [--user]    Remove only Reins hook entries
  reins-hook policy init|verify|show|path
  reins-hook audit verify|tail|path
  reins-hook flush --url URL [--key KEY]
  reins-hook deshacer lista|ver <id>|<id>|limpiar [--mas-viejos-que 7d]
  reins-hook boveda iniciar|estado|lista|agregar|quitar|importar|exportar|permitir|permitidos
  reins-hook run [--env-file F] -- <cmd> [args]   Run <cmd> with remand:// references resolved (output redacted)
  reins-hook version

Environment:
  REINS_HOME                   Override ~/.remand
  REINS_POLICY_PATH            Override the policy snapshot path
  REINS_AUDIT_PATH             Override the WAL path
  REINS_ENV=production         Fail closed on an invalid/missing policy
  REINS_REQUIRE_POLICY=1       Fail closed on an invalid/missing policy
  REINS_HOOK_DEADLINE_MS       Evaluation deadline (default: 1500)
  REMAND_DESHACER=0            Turn off undo snapshots
  REMAND_DESHACER_MAX_MB       Max size of one snapshot (default: 200); above it the action asks
  REMAND_DESHACER_AL_FALLAR    ask (default) or deny when a snapshot cannot be taken
  REMAND_BOVEDA_DIR            Credential vault folder (default: ~/.remand/boveda)
  REMAND_BOVEDA_LLAVE          Key file of the encrypted-file vault (default: <vault>/llave)

Contract:
  allow  exit 0, no output
  ask    exit 0, hookSpecificOutput.permissionDecision="ask"
  deny   exit 2, reason on stderr

Unknown errors, malformed JSON, empty stdin, and timeouts deny (fail-closed).
`;
  if (exitCode === 0) writeStdout(text);
  else writeStderr(text);
  process.exit(exitCode);
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith('-') ? value : undefined;
}

function flagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === flag && args[index + 1]) {
      values.push(args[index + 1]);
      index++;
    }
  }
  return values;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

main().catch((error) => {
  emitInternalDeny(message(error));
  try {
    recordHookFailure(hookEnvironment(), `hook process failed: ${message(error)}`, {
      ruleId: 'hook.process-failed',
      failureContext: { phase: 'process' },
    });
  } catch {
    // The fail-closed exit is already emitted; audit is best-effort here.
  }
  process.exit(2);
});
