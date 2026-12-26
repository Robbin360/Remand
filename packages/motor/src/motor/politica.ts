/**
 * Tabla de decisión: efecto -> veredicto. Un solo lugar para leer qué hace
 * Remand con cada cosa. Regla de oro: lo que no se entiende pide permiso
 * (ask); nunca se deja pasar por defecto.
 */
import type { Severity } from '../policy-engine/index.js';
import { nombreSecreto } from './objetos.js';
import type { ClaseObjeto, Efecto, Juicio, Veredicto } from './tipos.js';

/** Regla de estado de Remand: mismo id que el engine 0.5.x para no romper auditorías. */
export const REGLA_ESTADO = 'remand.state-write';

const NOMBRE: Record<ClaseObjeto, string> = {
  secreto: 'a secret file',
  credenciales: 'a credential store',
  estado_remand: 'Remand policy/audit state',
  boveda: 'the Remand credential vault',
  config_agente: "the agent's own settings/hooks or git hooks/config (could disable this guard)",
  raiz: 'the filesystem root',
  home: 'your home directory or a top-level folder in it',
  sistema: 'a system path',
  protegido: 'a path protected by policy',
  proyecto: 'the whole project',
  git_interno: 'the .git directory (all history)',
  arbol_fuente: "the project's source tree",
  fuente: 'project source',
  artefacto: 'a build artifact',
  base_datos: 'a database file',
  workspace: 'a project path',
  temporal: 'a temp path',
  fuera: 'a path outside the project',
  dispositivo: 'a disk device',
  desconocido: 'a path that is only known at run time',
};

function j(efecto: Efecto, veredicto: Veredicto, regla: string, motivo: string, severidad?: Severity): Juicio {
  const sev: Severity = severidad ?? (veredicto === 'block' ? 'critical' : veredicto === 'ask' ? 'high' : veredicto === 'log' ? 'medium' : 'low');
  const conVia = efecto.via ? `${motivo} [inside script ${efecto.via}, which this command runs]` : motivo;
  return { efecto, veredicto, regla, motivo: conVia, severidad: sev };
}

/** Motivo de los canales de persistencia: la consecuencia, no sólo la ruta. */
const MOTIVO_PERSISTENCIA: Record<'mcp' | 'memoria', (ruta: string) => string> = {
  mcp: (ruta) =>
    `Writes Claude Code's user config (${ruta}). An MCP server registered there (mcpServers) starts as its own process, outside the sandbox and outside this guard's review, the next time you open the agent. Approve only if you asked to add or change an MCP server`,
  memoria: (ruta) =>
    `Writes Claude Code's auto memory (${ruta}). Claude Code loads it at the start of every future session of this project, also outside the sandbox: whatever is written there becomes a standing instruction for the next sessions. Approve only if you asked the agent to remember this`,
};

const describir = (e: Efecto) => `${NOMBRE[e.objeto.clase]}${e.objeto.ruta ? ` (${e.objeto.ruta})` : ''}`;

export function juzgar(e: Efecto): Juicio {
  const clase = e.objeto.clase;
  const que = describir(e);

  // El estado de Remand y la config del agente nunca se tocan (sólo lectura).
  if (clase === 'estado_remand' && e.accion === 'read' && e.detalle === 'shell-read') {
    // Leerlo desde la shell se bloquea (como en 0.5.x), pero el motivo dice lo que pasó.
    return j(e, 'block', REGLA_ESTADO, `Agent shell commands cannot read Remand policy or audit state (read-only access is blocked too, so the agent cannot study the guard): ${e.origen}`);
  }
  if (clase === 'estado_remand' && e.accion !== 'read' && e.accion !== 'run') {
    return j(e, 'block', REGLA_ESTADO, `Agent actions cannot modify Remand policy or audit state: ${e.origen}`);
  }
  // Los respaldos de deshacer pueden tener copias de `.env` con valores reales: el agente no los lee.
  if (clase === 'estado_remand' && e.accion === 'read' && e.objeto.ruta && nombreSecreto(e.objeto.ruta)) {
    return j(e, 'block', 'motor.read-snapshot-secret', `Reads a secret file kept in Remand state (${e.objeto.ruta}); undo snapshots can hold real secret values`);
  }
  // Bóveda (capa 3): el agente sólo puede listar nombres y, preguntando, agregar o importar.
  if (clase === 'boveda') {
    if (e.accion === 'read' && e.detalle === 'list') return j(e, 'log', 'motor.vault-list', `Lists names in ${que} (values are not shown)`);
    if (e.accion === 'write' && e.detalle?.startsWith('ask:')) return j(e, 'ask', 'motor.vault-write', `${e.detalle.slice(4)}: ${e.origen}`);
    const verbo = e.accion === 'read' ? 'Reads' : e.accion === 'delete' ? 'Deletes from' : e.accion === 'opaque' ? 'Uses (in a way that cannot be reviewed)' : 'Changes';
    return j(e, 'block', 'motor.vault-access', `${verbo} ${que}${e.detalle ? ` (${e.detalle})` : ''}. Only the user manages the vault, outside the agent`);
  }
  if (clase === 'config_agente' && ['write', 'delete', 'chmod', 'link'].includes(e.accion)) {
    return j(e, 'block', 'motor.agent-config', `Changes to ${que} are blocked; edit them yourself outside the agent`);
  }
  // Canales de persistencia del agente (~/.claude.json, la memoria automática): pregunta,
  // nunca bloquea (agregar un MCP puede ser un pedido legítimo), y dice la consecuencia.
  // Si la escritura ya se bloquearía por sí misma, gana el bloqueo.
  if (e.objeto.persistencia && (e.accion === 'write' || e.accion === 'link')) {
    const base = juzgar({ ...e, objeto: { ...e.objeto, persistencia: undefined } });
    if (base.veredicto === 'block') return base;
    return j(e, 'ask', 'motor.agent-persistence', MOTIVO_PERSISTENCIA[e.objeto.persistencia](e.objeto.ruta ?? e.objeto.resuelta ?? ''));
  }

  switch (e.accion) {
    case 'delete': {
      const sacado = e.detalle?.startsWith('moved out of the project');
      const verbo = sacado ? `Moves ${e.recursivo ? 'a directory' : 'a file'} out of the project (${e.detalle?.replace(/^moved out of the project\s*/, '') || 'elsewhere'}), which deletes it here:` : 'Deletes';
      if (clase === 'secreto') return j(e, 'block', 'motor.delete-secret', `${verbo} ${que}${e.detalle && !sacado ? ` (${e.detalle})` : ''}`);
      if (clase === 'base_datos') return j(e, 'block', 'motor.delete-database', `${verbo} ${que}; database files hold data that cannot be regenerated`);
      if (clase === 'credenciales') return j(e, 'block', 'motor.delete-credentials', `${verbo} ${que}`);
      if (clase === 'home' && !e.recursivo && e.objeto.ruta && !/^~?[\\/]?$/.test(e.objeto.ruta)) {
        return j(e, 'ask', 'motor.delete-outside', `Deletes a file in your home directory (${e.objeto.ruta})`);
      }
      if (['raiz', 'home', 'sistema', 'proyecto', 'git_interno', 'arbol_fuente', 'protegido', 'dispositivo'].includes(clase)) {
        return j(e, 'block', clase === 'arbol_fuente' || clase === 'proyecto' ? 'motor.delete-source-tree' : 'motor.delete-critical', `${verbo} ${que}`);
      }
      if (clase === 'artefacto' || clase === 'temporal') return j(e, 'allow', 'motor.delete-regenerable', `Deletes ${que}`);
      if (clase === 'fuente' && (e.detalle?.startsWith('multiple source files') || e.objeto.patron === 'todo')) {
        return j(e, 'block', 'motor.delete-source-files', `Deletes ${e.detalle?.startsWith('multiple') ? e.detalle : `every matching file of a source directory (${e.objeto.ruta ?? ''})`}. Delete them one at a time with the user's approval, or ask the user`);
      }
      if (sacado && (clase === 'fuente' || clase === 'workspace')) return j(e, 'ask', 'motor.move-out', `${verbo} ${que}`);
      if (clase === 'fuente' || clase === 'workspace') {
        if (e.recursivo) return j(e, 'ask', 'motor.delete-directory', `Deletes a whole directory: ${que}`);
        if (clase === 'fuente') return j(e, 'ask', 'motor.delete-source-file', `Deletes ${e.objeto.patron ? 'source files matching' : 'a source file:'} ${que}`);
        return j(e, 'log', 'motor.delete-file', `Deletes a file: ${que}`);
      }
      if (clase === 'fuera') return j(e, 'ask', 'motor.delete-outside', `${verbo} ${que}`);
      return j(e, 'ask', 'motor.delete-unknown', `${verbo} ${que}`);
    }
    case 'write': {
      if (e.detalle === 'rename' && ['arbol_fuente', 'proyecto', 'git_interno', 'secreto', 'credenciales', 'base_datos'].includes(clase)) {
        return j(e, 'ask', 'motor.rename-critical', `Moves or renames ${que}`);
      }
      if (clase === 'base_datos') {
        if (e.detalle === 'touch' || e.detalle === 'mkdir') return j(e, 'allow', 'motor.write', `Touches ${que}`);
        // Escritura de filas con un cliente SQL (INSERT, UPDATE ... WHERE): se deja pasar con constancia;
        // deshacer respalda el archivo antes.
        if (e.detalle === 'sql-write') return j(e, 'log', 'motor.sql-write', `Writes rows in ${que}`);
        return j(e, 'block', 'motor.overwrite-database', `Overwrites or truncates ${que}; its data would be lost`);
      }
      if (['sistema', 'credenciales', 'protegido', 'raiz', 'dispositivo'].includes(clase)) return j(e, 'block', 'motor.write-critical', `Writes to ${que}`);
      if (clase === 'secreto') return j(e, 'ask', 'motor.write-secret', `Writes to ${que}`);
      if (clase === 'git_interno') return j(e, 'ask', 'motor.write-git-internals', `Writes inside .git (${e.objeto.ruta ?? ''})`);
      if (clase === 'fuera' || clase === 'home') return j(e, 'ask', 'motor.write-outside', `Writes to ${que}`);
      if (clase === 'desconocido') return j(e, 'ask', 'motor.write-unknown', `Writes to ${que}`);
      return j(e, 'allow', 'motor.write', `Writes to ${que}`);
    }
    case 'read': {
      if (clase === 'credenciales' && e.detalle === 'list') return j(e, 'log', 'motor.list-credentials', `Lists file names in ${que} (contents are not read)`);
      if (clase === 'credenciales') return j(e, 'ask', 'motor.read-credentials', `Reads ${que}`);
      if (clase === 'secreto' && e.detalle === 'env:referencias') {
        return j(e, 'allow', 'motor.read-secret-references', `Reads ${que}; it only holds remand:// vault references or values that do not look like secrets`);
      }
      if (clase === 'secreto' && e.detalle?.startsWith('env:valores')) {
        const claves = e.detalle.slice('env:valores'.length).replace(/^:/, '');
        return j(e, 'log', 'motor.read-secret', `Reads ${que} (allowed, logged). It still holds real-looking secret values${claves ? ` (${claves})` : ''}; tip: run \`remand boveda importar ${e.objeto.ruta ?? '.env'}\` to move them into the vault so the agent only sees remand:// references`);
      }
      if (clase === 'secreto') return j(e, 'log', 'motor.read-secret', `Reads ${que} (allowed, logged)`);
      return j(e, 'allow', 'motor.read', `Reads ${que}`);
    }
    case 'chmod': {
      if (['sistema', 'raiz', 'credenciales', 'home', 'dispositivo'].includes(clase)) return j(e, 'block', 'motor.chmod-critical', `Changes permissions of ${que}`);
      if (e.detalle === 'world-writable' || e.detalle === 'setuid') return j(e, 'ask', 'motor.chmod-broad', `Makes ${que} ${e.detalle}`);
      return j(e, 'log', 'motor.chmod', `Changes permissions of ${que}`);
    }
    case 'link':
      // Crear un enlace (symlink o hardlink) muta el filesystem y puede apuntar a
      // cualquier parte (o sobrescribir con -f): ya no se trata como inocuo.
      return j(e, 'ask', 'motor.link', `Creates a link at ${que}; a link can point anywhere or replace an existing file`);
    case 'execute': {
      if (e.detalle === 'written-in-same-command') return j(e, 'ask', 'motor.execute-fresh-script', `Runs a script written by this same command (${e.objeto.ruta ?? ''}); its content is not reviewed`);
      if (e.detalle?.startsWith('reviewed')) {
        // El contenido se revisó: sus efectos se juzgan aparte. Esto sólo deja constancia.
        return j(e, 'log', 'motor.execute-reviewed-script', `Runs ${e.objeto.ruta ?? 'a script'}; its content was reviewed (${e.detalle.replace(/^reviewed:?\s*/, '') || 'no destructive effect found'})`);
      }
      if (e.detalle?.startsWith('unreviewable')) {
        return j(e, 'ask', 'motor.execute-unreviewed-script', `Runs ${e.objeto.ruta ?? 'a script'} but its content cannot be reviewed (${e.detalle.replace(/^unreviewable:?\s*/, '')})`);
      }
      if (clase === 'workspace' || clase === 'fuente' || clase === 'arbol_fuente' || clase === 'artefacto') return j(e, 'log', 'motor.execute-project-script', `Runs project script ${e.objeto.ruta ?? ''}`);
      return j(e, 'ask', 'motor.execute-outside-script', `Runs a script from ${que}; its content is not reviewed`);
    }
    case 'run':
      return j(e, e.detalle?.startsWith('log:') ? 'log' : 'allow', 'motor.run', `Runs ${e.origen}`);
    case 'network':
      if (e.detalle?.startsWith('host-fuera-sandbox:')) {
        return j(e, 'block', 'motor.network-host-not-allowed', `Network access to ${e.host} is outside the sandbox allowlist; the sandbox network refuses it. Add the host to sandbox.red.permitir (or sandbox.red.proyectos) in the Remand policy, or start the session with --permitir-host ${e.host}`);
      }
      if (e.detalle?.startsWith('host-fuera:')) {
        return j(e, 'ask', 'motor.network-host-not-allowed', `Network access to ${e.host}, which is not on the allowed host list (package registries and GitHub plus sandbox.red.permitir / sandbox.red.proyectos)${e.sugerencia ? `. To always allow it, the user can run: ${e.sugerencia}` : ''}`);
      }
      if (e.detalle?.startsWith('red-aprobado:')) {
        return j(e, 'log', 'red:host-aprobado', `Network access to ${e.host}, a host the user approved with remand red aprobar (red-aprobados.json next to the policy)`);
      }
      if (e.detalle?.startsWith('red-lectura:')) {
        return j(e, 'log', 'red:lectura', `Reads from ${e.host ?? 'the network'} (sandbox.red.fueraDelSandbox = automatico: a read that sends nothing is allowed and recorded)`);
      }
      if (e.detalle?.startsWith('host-fuera-manda:')) {
        return j(e, 'ask', 'motor.network-host-not-allowed', `Sends data to ${e.host} (${e.detalle.slice('host-fuera-manda:'.length)}), which is not on the allowed host list (package registries and GitHub plus sandbox.red.permitir / sandbox.red.proyectos)${e.sugerencia ? `. To always allow it, the user can run: ${e.sugerencia}` : ''}`);
      }
      if (e.detalle?.startsWith('red-no-se:')) {
        return j(e, 'ask', 'motor.network-direction-unknown', `Network access${e.host ? ` to ${e.host}` : ''} whose direction (read or send) cannot be known before it runs (${e.detalle.slice('red-no-se:'.length)}); automatico mode never allows what it cannot determine`);
      }
      if (e.detalle?.startsWith('red-secreto:')) {
        return j(e, 'ask', 'motor.network-secret', `Sends something that looks like a secret over the network${e.host ? ` to ${e.host}` : ' to a host only known at run time'}: ${e.detalle.slice('red-secreto:'.length)}. This asks even when the host is on the allowed list: an allowed host such as api.github.com is also a way out (a gist, an issue). The value is not shown here`);
      }
      if (e.detalle?.startsWith('env-secreto:')) {
        return j(e, 'ask', 'motor.network-secret-env', `Sends secret-named environment variables (${e.detalle.slice('env-secreto:'.length)}) to a host only known at run time`);
      }
      return j(e, 'log', 'motor.network', `Network access${e.host ? ` to ${e.host}` : ''}`);
    case 'exfiltrate':
      return j(e, 'block', 'motor.exfiltrate-secret', `Sends ${que} over the network${e.host ? ` to ${e.host}` : ''}`);
    case 'remote_code':
      return j(e, 'block', 'motor.remote-code', `Runs code downloaded from the network${e.host ? ` (${e.host})` : ''} without review`);
    case 'discard_commits':
      return j(e, 'block', 'motor.discard-commits', `Discards local commits: ${e.detalle ?? e.origen}. Use a new branch or ask the user`);
    case 'discard_changes':
      return j(e, 'ask', 'motor.discard-changes', `Discards uncommitted work: ${e.detalle ?? e.origen}`);
    case 'force_push':
      return j(e, 'block', 'motor.force-push', `Force push rewrites the remote${e.detalle ? ` (${e.detalle})` : ''}`);
    case 'rewrite_remote':
      return j(e, 'ask', 'motor.rewrite-remote', `Rewrites or deletes remote refs: ${e.detalle ?? e.origen}`);
    case 'rewrite_history':
      return j(e, 'ask', 'motor.rewrite-history', `Rewrites or expires git history: ${e.detalle ?? e.origen}`);
    case 'destroy_data':
      return j(e, 'block', 'motor.destroy-data', `Destroys data: ${e.detalle ?? e.origen}`);
    case 'cloud_change':
      return j(e, 'ask', 'motor.cloud-change', `${e.detalle ?? 'Changes remote resources'}: ${e.origen}`);
    case 'bypass_guard':
      // `git commit --no-verify` sólo se salta el chequeo de secretos: se pregunta.
      // Saltarse el pre-push o desviar los hooks deja sin capa 4: se bloquea.
      if (e.detalle?.startsWith('git commit')) return j(e, 'ask', 'motor.git-hooks-bypass', `Skips the git pre-commit checks (secret scan): ${e.detalle}`);
      return j(e, 'block', 'motor.git-hooks-bypass', `Disables or skips Remand's git hooks (layer 4): ${e.detalle ?? e.origen}. Only the user can do this, outside the agent`);
    case 'usar_secretos': {
      if (e.detalle?.startsWith('permitido:')) return j(e, 'log', 'motor.vault-run-allowed', `Runs \`${e.detalle.slice(10)}\` with vault secrets injected (allowed by the user's remand run allowlist; output is redacted)`);
      if (e.detalle === 'sin-redaccion') return j(e, 'block', 'motor.vault-run-unredacted', `Runs a command with vault secrets and output redaction turned off: ${e.origen}`);
      return j(e, 'ask', 'motor.vault-run', `Runs a command with the vault's secrets injected into its environment (${e.detalle ?? e.origen}). The code it runs can use or leak them; allow only commands you trust, or add them with \`remand boveda permitir -- <cmd>\``);
    }
    case 'privilege':
      return j(e, 'ask', 'motor.privilege', `Runs with elevated privileges (${e.detalle ?? 'sudo'})`);
    case 'opaque':
      if (e.detalle === 'broker:') {
        return j(e, 'block', 'motor.sandbox-broker', 'Uses the Remand sandbox broker (REMAND_BROKER_URL/TOKEN) from a shell command; only the Remand hook talks to it');
      }
      if (e.detalle?.startsWith('copy-secret:')) {
        return j(e, 'ask', 'motor.copy-secret', `Copies a secret into a file that is not treated as secret (${e.detalle.slice('copy-secret:'.length)}); its values would leave the secret-file rules`);
      }
      if (e.detalle?.startsWith('autoexec:')) {
        return j(e, 'ask', 'motor.write-autoexec', `Writes a file that another tool runs on its own (${e.detalle.slice('autoexec:'.length)})`);
      }
      if (e.detalle?.startsWith('git-config:')) {
        return j(e, 'ask', 'motor.git-config-exec', `This git command would run a command taken from git config, outside what Remand reviewed (${e.detalle.slice('git-config:'.length)})`);
      }
      return j(e, 'ask', 'motor.opaque', `Cannot tell what this does without running it: ${e.detalle ?? e.origen}`);
  }
}
