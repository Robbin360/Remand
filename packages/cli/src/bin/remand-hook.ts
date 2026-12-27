#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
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
import { versionRemand } from '../version.js';
import type * as Comandos from '../comandos.js';
import { buscarComando, listarComandos, listarIntegraciones } from '../registro.js';

/** Los comandos de instalación se cargan sólo cuando se usan: `remand pre` queda liviano. */
async function comandos(): Promise<typeof Comandos> {
  const m = await import('../comandos.js');
  await import('../extensiones.js');
  return m;
}
import {
  appendAudit,
  auditAnchorProblem,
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
import { brokerDisponible, consultarValorBoveda, ejecutarHookViaBroker } from '@remand/hook-claude/broker-client';
import { hookEnvironment, sleepSync } from '@remand/hook-claude/env';
import { buildEnvelope, payloadCwd, readPayload, type HookPayload } from '@remand/hook-claude/io';
import { installHook, uninstallHook } from '@remand/hook-claude/install';
import { registrarBinHook } from '@remand/hook-claude/bin';
import { hardenWindowsAcl } from '@remand/hook-claude/acl';
import { runBackgroundFlush, startAsyncFlush } from '@remand/hook-claude/delivery';
import { deliverDecision, emitInternalDeny, planDecision, tinyDecision, writeStderr, writeStdout, type DecisionEmission } from '@remand/hook-claude/mapping';
import { initPolicy, loadHookPolicy } from '@remand/hook-claude/policy-store';
import { digestAction, digestValue, redactPreview } from '@remand/hook-claude/redact';
// import dinámico: `remand pre` (Claude Code/OpenCode) no carga los adaptadores de Cursor y Codex.
const adaptadores = () => import('./adaptadores.js');

async function main(): Promise<void> {
  // Este archivo es el binario del hook: el instalador y el flush en segundo plano
  // deben apuntar aquí, esté donde esté instalado.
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
    case 'init':
      process.exit((await comandos()).comandoInit(args.slice(1)));
    case 'doctor':
      process.exit((await comandos()).comandoDoctor(args.slice(1)));
    case 'estado':
    case 'status':
      process.exit((await comandos()).comandoEstado(args.slice(1)));
    case 'git-guard':
      process.exit((await comandos()).comandoGitGuard(args.slice(1)));
    case 'managed-settings':
    case 'gestionada':
      process.exit((await comandos()).comandoGestionada(args.slice(1)));
    case 'hook':
      (await adaptadores()).ejecutarHookAdaptador(args[1]);
    case 'install':
    case 'instalar':
      // Cursor y Codex con sus opciones propias (--usuario|--sistema|--proyecto|--archivo).
      if (args[1] === 'cursor' || args[1] === 'codex') (await adaptadores()).ejecutarInstalarAdaptador(args[1], args.slice(2), false);
      // `remand install <agente>` (claude, opencode, cursor, codex...); sin agente = Claude Code (0.5.x).
      if (args[1] && !args[1].startsWith('-') && args[1] !== 'claude' && args[1] !== 'claude-code') {
        process.exit((await comandos()).comandoInstalarAgente(args[1], args.slice(2)));
      }
      await runInstall(args[1] && !args[1].startsWith('-') ? args.slice(2) : args.slice(1));
      return;
    case 'uninstall':
    case 'desinstalar':
      if (args[1] === 'cursor' || args[1] === 'codex') (await adaptadores()).ejecutarInstalarAdaptador(args[1], args.slice(2), true);
      // `--settings <ruta>`: sólo ese archivo de Claude Code, como en 0.5.x.
      if (args.includes('--settings')) {
        runUninstall(args.slice(1));
        return;
      }
      process.exit((await comandos()).comandoDesinstalar(args.slice(1)));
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
      const resolverBroker = brokerDisponible()
        ? (nombre: string, runArgs: string[], cwd: string) => consultarValorBoveda(nombre, runArgs, cwd)
        : undefined;
      process.exit(await cliRun(args.slice(1), undefined, { resolverBroker }));
    }
    case 'sandbox-env-wrapper': {
      // Sólo Windows nativo: srt-win no reenvía el entorno del proceso que lanza el
      // sandbox. Este envoltorio lee el archivo del temporal de la sesión y aplica ese
      // entorno al comando real. No hay shell ni comandos arbitrarios desde afuera.
      const { spawn } = await import('node:child_process');
      const archivo = args[1];
      const corte = args.indexOf('--', 2);
      const comando = args.slice(corte + 1);
      if (!archivo || corte < 0 || comando.length === 0) {
        writeStderr('remand sandbox: envoltorio de entorno mal formado\n');
        process.exit(2);
      }
      let entorno: Record<string, string>;
      try {
        entorno = JSON.parse(fs.readFileSync(archivo, 'utf8')) as Record<string, string>;
      } catch (error) {
        writeStderr(`remand sandbox: no se pudo leer el entorno: ${message(error)}\n`);
        process.exit(2);
      }
      const hijo = spawn(comando[0]!, comando.slice(1), {
        cwd: process.cwd(),
        env: { ...process.env, ...entorno },
        stdio: 'inherit',
        windowsHide: true,
      });
      const reenviar = (senal: NodeJS.Signals) => () => { if (!hijo.killed) hijo.kill(senal); };
      const manejadores = (['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]).map((s) => [s, reenviar(s)] as const);
      for (const [s, f] of manejadores) process.on(s, f);
      hijo.on('error', (error) => {
        writeStderr(`remand sandbox: no se pudo lanzar el comando: ${message(error)}\n`);
        process.exit(127);
      });
      hijo.on('exit', (code, signal) => {
        for (const [s, f] of manejadores) process.off(s, f);
        process.exit(signal ? 128 + (os.constants.signals[signal] ?? 1) : code ?? 1);
      });
      return;
    }
    case 'sandbox': {
      // import dinámico: `remand pre` no carga sandbox-runtime y su latencia no cambia
      let codigo: number;
      try {
        const { correrSandbox } = await import('../sandbox.js');
        codigo = await correrSandbox(args.slice(1));
      } catch (error) {
        writeStderr(`remand sandbox: ${message(error)}\n`);
        codigo = 2;
      }
      // srt deja temporizadores propios; se sale explícitamente con el código del agente.
      process.exit(codigo);
    }
    case 'red': {
      // remand red lista | aprobar <host> [--proyecto <ruta>] | olvidar <host>
      const { correrRed } = await import('../red.js');
      process.exit(correrRed(args.slice(1)));
    }
    case 'version':
    case '--version':
    case '-v':
      writeStdout(`remand ${versionRemand()}\n`);
      return;
    case 'help':
    case '--help':
    case '-h':
      await comandos();
      printHelp();
      return;
    default: {
      // Comandos que agregan otros paquetes (remand boveda, remand sandbox...).
      await comandos();
      const extra = buscarComando(command);
      if (extra) process.exit(await extra.ejecutar(args.slice(1)));
      writeStderr(`remand: comando desconocido '${command}'\n\n`);
      printHelp(2);
      process.exit(2);
    }
  }
}

async function runPre(): Promise<void> {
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

async function runPost(): Promise<void> {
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
      const acl = hardenWindowsAcl([environment.remandHome, result.path]);
      if (!acl.ok) throw new Error(`could not harden Windows ACLs: ${acl.errors.join('; ')}`);
      writeStdout(
        `${result.created ? 'created' : 'already valid'}: ${result.path}\n` +
          `version=${result.policy.version} hash=${result.policy.hash}\n`
      );
      process.exit(0);
    } catch (error) {
      writeStderr(`remand-hook policy init failed: ${message(error)}\n`);
      process.exit(2);
    }
  }
  if (subcommand === 'show') {
    const loaded = loadHookPolicy(environment);
    if (!loaded.snapshot) {
      writeStderr(`remand-hook policy show failed: ${loaded.reason ?? 'invalid policy'}\n`);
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
  writeStderr(`remand-hook policy: unknown subcommand '${subcommand}'\n`);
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
  writeStderr(`remand-hook audit: unknown subcommand '${subcommand}'\n`);
  process.exit(2);
}

async function runFlush(args: string[]): Promise<void> {
  const environment = hookEnvironment();
  const baseUrl = flagValue(args, '--url') ?? process.env.REMAND_API_URL;
  const apiKey = flagValue(args, '--key') ?? process.env.REMAND_API_KEY;
  if (!baseUrl) {
    writeStderr('remand-hook flush: --url or REMAND_API_URL is required\n');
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
    writeStderr(`remand-hook flush failed: ${message(error)}\n`);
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
    writeStdout(`installed Remand hooks in ${result.settingsPath}\n`);
    writeStdout(`  PreToolUse:  ${result.preCommand}\n`);
    writeStdout(`  PostToolUse: ${result.postCommand}\n`);
    writeStdout(`\nNext:\n  remand-hook policy init\n  remand-hook policy verify\n  remand-hook audit verify\n`);
    writeStdout(`Policy path: ${environment.policyPath}\n`);
    process.exit(0);
  } catch (error) {
    writeStderr(`remand-hook install failed: ${message(error)}\n`);
    process.exit(2);
  }
}

async function registerInstallationToken(environment: ReturnType<typeof hookEnvironment>): Promise<void> {
  const registrationKey = process.env.REMAND_HOOK_REGISTRATION_KEY;
  if (!environment.apiUrl) {
    writeStdout('Installation token: skipped (REMAND_API_URL is not configured)\n');
    return;
  }
  if (!registrationKey) {
    writeStderr('Installation token: skipped; set REMAND_HOOK_REGISTRATION_KEY with an approver/admin key to obtain one\n');
    return;
  }

  const installationId = getInstallationId(environment);
  const response = await fetch(`${environment.apiUrl.replace(/\/$/, '')}/v1/hook-installations`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${registrationKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ installationId, label: 'local remand-hook installation' }),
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
      `${result.written ? 'removed' : 'no Remand entries found'}: ${result.settingsPath}\n` +
        `PreToolUse removed=${result.removedPre} PostToolUse removed=${result.removedPost}\n`
    );
    process.exit(0);
  } catch (error) {
    writeStderr(`remand-hook uninstall failed: ${message(error)}\n`);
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
      writeStdout(`\nVer detalle: remand deshacer ver <id>    Restaurar: remand deshacer <id>\n`);
      process.exit(0);
    }
    if (sub === 'ver' || sub === 'show') {
      const id = resto[1];
      if (!id) throw new Error('falta el id: remand deshacer ver <id>');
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
    const m = leerManifiesto(raiz, id);
    if (!r.restaurados.length && !m.git) {
      // Un respaldo sin archivos ni git: lo que cubría no existía cuando se tomó (p. ej. el
      // "estado anterior" de una restauración que recreó un archivo borrado). Volver a ese
      // estado sería borrar, y la restauración sólo repone lo que el respaldo guarda.
      writeStdout(`No restauré nada de ${id}: cuando se tomó ese respaldo, lo que cubre no existía (no guarda ningún archivo).\n`);
      writeStdout(`  Volver a ese estado sería borrar, y deshacer sólo repone lo que el respaldo guarda: no cambié nada.\n`);
      for (const nota of r.notas) writeStdout(`  ${nota}\n`);
      process.exit(0);
    }
    writeStdout(`Restaurado ${id}.\n`);
    if (r.previo) {
      // Si el estado anterior no guarda archivos ni git (lo que cubría no existía, p. ej. el
      // archivo que esta restauración recreó), `remand deshacer <previo>` no vuelve a nada:
      // no borra lo restaurado. No se ofrece como camino de vuelta.
      const previo = leerManifiesto(raiz, r.previo.id);
      if (!previo.archivos.length && !previo.git) {
        writeStdout(`  El estado anterior quedó en ${previo.id} (no se puede reponer: lo que cubría no existía, así que ese respaldo no guarda archivos ni git)\n`);
      } else {
        writeStdout(`  El estado anterior quedó en ${previo.id} (para volver: remand deshacer ${previo.id})\n`);
      }
    }
    for (const ruta of r.restaurados) writeStdout(`  restaurado: ${ruta}\n`);
    for (const nota of r.notas) writeStdout(`  ${nota}\n`);
    process.exit(0);
  } catch (error) {
    writeStderr(`remand deshacer: ${message(error)}\n`);
    process.exit(2);
  }
}

const AYUDA_DESHACER = `Uso:
  remand deshacer lista                       Respaldos del proyecto
  remand deshacer ver <id>                    Qué contiene un respaldo y si está intacto
  remand deshacer <id>                        Restaurar (antes respalda el estado actual)
  remand deshacer limpiar [--mas-viejos-que 7d] [--dejar N] [--todo]
Opción: --dir <ruta> para otro proyecto (por defecto, el actual).
`;

function printHelp(exitCode = 0): void {
  const extras = listarComandos().map((c) => `  remand ${c.nombre.padEnd(30)} ${c.resumen}\n`).join('');
  const text = `remand ${versionRemand()} — capa de seguridad para agentes de código

Instalar y revisar:
  remand init [--usuario] [--solo a,b] [--sin-git]   Detecta agentes, instala hooks, política y git-guard
  remand doctor [--json]           Verifica cada capa (prueba el hook en vivo); exit 1 si hay problemas
  remand estado [--json]           Resumen rápido de qué está activo (alias: status)
  remand uninstall [--todo]        Quita lo que instaló init (--todo: también lo global)
  remand install <agente>          Instala un agente: claude (por defecto), opencode${listarIntegracionesTexto()}
  remand install cursor [--usuario|--sistema|--archivo F]   Hooks de Cursor (.cursor/hooks.json)
  remand install codex  [--proyecto|--sistema|--archivo F]  Hooks de Codex (~/.codex/hooks.json)
  remand uninstall cursor|codex [mismas opciones]           Quitar sólo las entradas de Remand
  remand managed-settings          Guía para la configuración gestionada de Claude Code
  remand git-guard pre-push|pre-commit   Lo llaman los hooks de git
  remand hook cursor|codex         Adaptador: evento del agente por stdin (lo llama el agente)

Deshacer:
  remand deshacer lista|ver <id>|<id>|limpiar [--mas-viejos-que 7d]

Bóveda de credenciales (capa 3):
  remand boveda iniciar|estado|lista|agregar|quitar|importar|exportar|permitir|permitidos
  remand run [--env-file F] -- <cmd> [args]   Corre <cmd> con las referencias remand:// resueltas (salida redactada)

Sandbox (capa 2):
  remand sandbox [--agente A] [--permitir-host H] -- <comando>   Corre el agente dentro del sandbox del sistema
  remand sandbox verificar|mostrar [-- <comando>]                ¿Se puede armar? / qué permitiría (no ejecuta)
  remand sandbox config <archivo.json>                           Guarda la sección "sandbox" en la política local
  remand red lista|aprobar <host> [--proyecto R]|olvidar <host>  Hosts aprendidos para la red fuera del sandbox

Hook y auditoría:
  remand [pre]                     Evalúa un payload PreToolUse por stdin
  remand post                      Registra un PostToolUse
  remand policy init|verify|show|path
  remand audit verify|tail|path
  remand flush --url URL [--key KEY]
  remand install --settings <ruta> | remand uninstall --settings <ruta>   (Claude Code, como en 0.5.x)
  remand version
${extras ? `\nOtros:\n${extras}` : ''}
Variables:
  REMAND_HOME                   Carpeta de estado (por defecto ~/.remand)
  REMAND_POLICY_PATH            Ruta de la política
  REMAND_AUDIT_PATH             Ruta del WAL de auditoría
  REMAND_ENV=production         Falla cerrado sin política válida
  REMAND_HOOK_DEADLINE_MS       Límite de evaluación (por defecto 1500)
  REMAND_DESHACER=0            Apaga los respaldos de deshacer
  REMAND_DESHACER_MAX_MB       Tamaño máximo de un respaldo (200); por encima, pregunta
  REMAND_DESHACER_AL_FALLAR    ask (por defecto) o deny si no se puede respaldar
  REMAND_GIT_CONFIRMAR=1       Confirmación humana para git-guard (nunca desde el agente)
  REMAND_BOVEDA_DIR            Carpeta de la bóveda (por defecto ~/.remand/boveda)
  REMAND_BOVEDA_LLAVE          Llave de la bóveda en archivo cifrado (por defecto <bóveda>/llave)

Contrato del hook: allow = exit 0; ask = exit 0 con permissionDecision "ask";
deny = exit 2 con el motivo en stderr. Errores, JSON roto o timeouts: deny.
`;
  if (exitCode === 0) writeStdout(text);
  else writeStderr(text);
  process.exit(exitCode);
}

function listarIntegracionesTexto(): string {
  const otros = listarIntegraciones().filter((i) => i.instalar && i.id !== 'claude' && i.id !== 'claude-code' && i.id !== 'opencode');
  return otros.length ? `, ${otros.map((i) => i.id).join(', ')}` : '';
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
