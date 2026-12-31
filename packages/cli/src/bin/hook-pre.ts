// Entrada del hook (PreToolUse/PostToolUse) sin el resto de la CLI. La usan
// `remand pre|post` (remand-hook.ts) y la entrada liviana `hook.ts`, que es la que
// escribe el instalador de Claude Code: así cada llamada del agente no carga
// los comandos de instalación, el sandbox ni la bóveda.
import { performance } from 'node:perf_hooks';
import {
  evaluateAction,
  type ActionEnvelope,
  type Decision,
} from '@remand/motor/policy-engine';
import { analizar, analizarAccion, type ContextoMotor } from '@remand/motor';
import { configDeshacer, respaldarAntes } from '@remand/deshacer';
import {
  appendAudit,
  auditAnchorProblem,
  findDecisionByToolUseId,
  flushAudit,
  recordHookFailure,
} from '@remand/hook-claude/audit';
import { ejecutarHookViaBroker } from '@remand/hook-claude/broker-client';
import { hookEnvironment, sleepSync } from '@remand/hook-claude/env';
import { buildEnvelope, payloadCwd, readPayload, type HookPayload } from '@remand/hook-claude/io';
import { startAsyncFlush } from '@remand/hook-claude/delivery';
import { deliverDecision, planDecision, tinyDecision, writeStderr, writeStdout, type DecisionEmission } from '@remand/hook-claude/mapping';
import { loadHookPolicy } from '@remand/hook-claude/policy-store';
import { digestAction, digestValue, redactPreview } from '@remand/hook-claude/redact';

export async function runPre(): Promise<void> {
  const via = await ejecutarHookViaBroker('pre', process.argv.slice(3));
  if (via) {
    writeStdout(via.stdout);
    writeStderr(via.stderr);
    process.exit(via.code);
  }
  const started = performance.now();
  const environment = hookEnvironment();
  let payload: HookPayload | undefined;
  let envelope: ActionEnvelope | undefined;
  let decision: Decision;
  let contextoMotor: ContextoMotor | undefined;
  let snapshotId: string | undefined;

  try {
    const fault = process.env.REMAND_HOOK_FAULT;
    if (fault === 'throw') throw new Error('injected fault (REMAND_HOOK_FAULT=throw)');
    const delay = Number.parseInt(process.env.REMAND_HOOK_TEST_DELAY_MS ?? '0', 10);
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
    const anchorProblem = auditAnchorProblem(environment);
    if (anchorProblem) {
      decision = tinyDecision('deny', 'audit.anchor-required', anchorProblem, decision.policyVersion);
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
    const nota = `undo snapshot ${id} (restore with: remand deshacer ${id})`;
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
    ...redDeDecision(decision),
  };
}

/** Constancia de red para la auditoría: `red:lectura` (modo automatico) y hosts aprendidos (`origen: "aprobado"`). */
function redDeDecision(decision: Decision): { red?: Array<{ regla: string; host?: string; origen?: string }> } {
  const red = (decision.findings ?? [])
    .filter((f) => f.ruleId.startsWith('red:'))
    .map((f) => ({ regla: f.ruleId, ...(f.red?.host ? { host: f.red.host } : {}), ...(f.red?.origen ? { origen: f.red.origen } : {}) }));
  return red.length ? { red } : {};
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

export async function runPost(): Promise<void> {
  const via = await ejecutarHookViaBroker('post', process.argv.slice(3));
  if (via) {
    writeStdout(via.stdout);
    writeStderr(via.stderr);
    process.exit(via.code);
  }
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
    writeStderr(`remand-hook post failed (fail-closed): ${message(error)}\n`);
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

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
