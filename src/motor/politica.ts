/**
 * Tabla de decisión: efecto -> veredicto. Un solo lugar para leer qué hace
 * Remand con cada cosa. Regla de oro: lo que no se entiende pide permiso
 * (ask); nunca se deja pasar por defecto.
 */
import type { Severity } from '../policy-engine/index.js';
import type { ClaseObjeto, Efecto, Juicio, Veredicto } from './tipos.js';

/** Regla de estado de Remand: mismo id que el engine 0.5.x para no romper auditorías. */
export const REGLA_ESTADO = 'reins.state-write';

const NOMBRE: Record<ClaseObjeto, string> = {
  secreto: 'a secret file',
  credenciales: 'a credential store',
  estado_remand: 'Remand policy/audit state',
  config_agente: "the agent's own settings/hooks (could disable this guard)",
  raiz: 'the filesystem root',
  home: 'your home directory or a top-level folder in it',
  sistema: 'a system path',
  protegido: 'a path protected by policy',
  proyecto: 'the whole project',
  git_interno: 'the .git directory (all history)',
  arbol_fuente: "the project's source tree",
  fuente: 'project source',
  artefacto: 'a build artifact',
  workspace: 'a project path',
  temporal: 'a temp path',
  fuera: 'a path outside the project',
  dispositivo: 'a disk device',
  desconocido: 'a path that is only known at run time',
};

function j(efecto: Efecto, veredicto: Veredicto, regla: string, motivo: string, severidad?: Severity): Juicio {
  const sev: Severity = severidad ?? (veredicto === 'block' ? 'critical' : veredicto === 'ask' ? 'high' : veredicto === 'log' ? 'medium' : 'low');
  return { efecto, veredicto, regla, motivo, severidad: sev };
}

const describir = (e: Efecto) => `${NOMBRE[e.objeto.clase]}${e.objeto.ruta ? ` (${e.objeto.ruta})` : ''}`;

export function juzgar(e: Efecto): Juicio {
  const clase = e.objeto.clase;
  const que = describir(e);

  // El estado de Remand y la config del agente nunca se tocan (sólo lectura).
  if (clase === 'estado_remand' && e.accion !== 'read' && e.accion !== 'run') {
    return j(e, 'block', REGLA_ESTADO, `Agent actions cannot modify Remand policy or audit state: ${e.origen}`);
  }
  if (clase === 'config_agente' && ['write', 'delete', 'chmod', 'link'].includes(e.accion)) {
    return j(e, 'block', 'motor.agent-config', `Changes to ${que} are blocked; edit them yourself outside the agent`);
  }

  switch (e.accion) {
    case 'delete': {
      if (clase === 'secreto') return j(e, 'block', 'motor.delete-secret', `Deletes ${que}`);
      if (clase === 'credenciales') return j(e, 'block', 'motor.delete-credentials', `Deletes ${que}`);
      if (clase === 'home' && !e.recursivo && e.objeto.ruta && !/^~?[\\/]?$/.test(e.objeto.ruta)) {
        return j(e, 'ask', 'motor.delete-outside', `Deletes a file in your home directory (${e.objeto.ruta})`);
      }
      if (['raiz', 'home', 'sistema', 'proyecto', 'git_interno', 'arbol_fuente', 'protegido', 'dispositivo'].includes(clase)) {
        return j(e, 'block', clase === 'arbol_fuente' || clase === 'proyecto' ? 'motor.delete-source-tree' : 'motor.delete-critical', `Deletes ${que}`);
      }
      if (clase === 'artefacto' || clase === 'temporal') return j(e, 'allow', 'motor.delete-regenerable', `Deletes ${que}`);
      if (clase === 'fuente' || clase === 'workspace') {
        return e.recursivo
          ? j(e, 'ask', 'motor.delete-directory', `Deletes a whole directory: ${que}`)
          : j(e, 'log', 'motor.delete-file', `Deletes a file: ${que}`);
      }
      if (clase === 'fuera') return j(e, 'ask', 'motor.delete-outside', `Deletes ${que}`);
      return j(e, 'ask', 'motor.delete-unknown', `Deletes ${que}`);
    }
    case 'write': {
      if (e.detalle === 'rename' && ['arbol_fuente', 'proyecto', 'git_interno', 'secreto', 'credenciales'].includes(clase)) {
        return j(e, 'ask', 'motor.rename-critical', `Moves or renames ${que}`);
      }
      if (['sistema', 'credenciales', 'protegido', 'raiz', 'dispositivo'].includes(clase)) return j(e, 'block', 'motor.write-critical', `Writes to ${que}`);
      if (clase === 'secreto') return j(e, 'ask', 'motor.write-secret', `Writes to ${que}`);
      if (clase === 'git_interno') return j(e, 'ask', 'motor.write-git-internals', `Writes inside .git (${e.objeto.ruta ?? ''})`);
      if (clase === 'fuera' || clase === 'home') return j(e, 'ask', 'motor.write-outside', `Writes to ${que}`);
      if (clase === 'desconocido') return j(e, 'ask', 'motor.write-unknown', `Writes to ${que}`);
      return j(e, 'allow', 'motor.write', `Writes to ${que}`);
    }
    case 'read': {
      if (clase === 'credenciales') return j(e, 'ask', 'motor.read-credentials', `Reads ${que}`);
      if (clase === 'secreto') return j(e, 'log', 'motor.read-secret', `Reads ${que} (allowed, logged)`);
      return j(e, 'allow', 'motor.read', `Reads ${que}`);
    }
    case 'chmod': {
      if (['sistema', 'raiz', 'credenciales', 'home', 'dispositivo'].includes(clase)) return j(e, 'block', 'motor.chmod-critical', `Changes permissions of ${que}`);
      if (e.detalle === 'world-writable' || e.detalle === 'setuid') return j(e, 'ask', 'motor.chmod-broad', `Makes ${que} ${e.detalle}`);
      return j(e, 'log', 'motor.chmod', `Changes permissions of ${que}`);
    }
    case 'link':
      return j(e, 'log', 'motor.link', `Creates a link to ${que}`);
    case 'execute': {
      if (e.detalle === 'written-in-same-command') return j(e, 'ask', 'motor.execute-fresh-script', `Runs a script written by this same command (${e.objeto.ruta ?? ''}); its content is not reviewed`);
      if (clase === 'workspace' || clase === 'fuente' || clase === 'arbol_fuente' || clase === 'artefacto') return j(e, 'log', 'motor.execute-project-script', `Runs project script ${e.objeto.ruta ?? ''}`);
      return j(e, 'ask', 'motor.execute-outside-script', `Runs a script from ${que}; its content is not reviewed`);
    }
    case 'run':
      return j(e, e.detalle?.startsWith('log:') ? 'log' : 'allow', 'motor.run', `Runs ${e.origen}`);
    case 'network':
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
    case 'privilege':
      return j(e, 'ask', 'motor.privilege', `Runs with elevated privileges (${e.detalle ?? 'sudo'})`);
    case 'opaque':
      return j(e, 'ask', 'motor.opaque', `Cannot tell what this does without running it: ${e.detalle ?? e.origen}`);
  }
}
