/**
 * @remand/git-guard — capa 4 de Remand del lado local: hooks de git que el agente
 * no puede responder por sí mismo.
 *
 * - pre-push: un force-push a una rama protegida (main, master, release/* por
 *   defecto) o un push que borra ramas necesita que una persona lo confirme.
 * - pre-commit (opcional): frena secretos reales en lo que se va a commitear.
 *
 * El motor (capa 1) impide que el agente edite `.git/hooks`, cambie
 * `core.hooksPath`, use `--no-verify` o fije la variable de confirmación.
 */
import { confirmarHumano, VARIABLE_CONFIRMAR, type OpcionesConfirmar } from './confirmar.js';
import { leerConfig } from './config.js';
import { raizRepo } from './git.js';
import { evaluarPrePush, leerRefs } from './prepush.js';
import { escanearIndice } from './secretos.js';
import { evaluarPreReceive, leerRefsServidor } from './servidor.js';

export * from './config.js';
export * from './confirmar.js';
export * from './hooks.js';
export * from './prepush.js';
export * from './secretos.js';
export * from './servidor.js';
export { raizRepo, hooksPathConfigurado, carpetaHooks } from './git.js';

export interface ResultadoHook {
  codigo: number;
  mensaje: string;
}

export interface OpcionesHook extends OpcionesConfirmar {
  cwd?: string;
  stdin?: string;
}

const PIE = (que: string) =>
  `Si fuiste tú y es intencional, hazlo desde tu propia terminal (no desde el agente):\n` +
  `  ${VARIABLE_CONFIRMAR}=1 ${que}\n` +
  `o vuelve a correrlo en una terminal y escribe el código que te muestra Remand.\n`;

export function ejecutarHook(hook: string, args: string[], opciones: OpcionesHook = {}): ResultadoHook {
  const cwd = opciones.cwd ?? process.cwd();
  const repo = raizRepo(cwd) ?? cwd;
  const config = leerConfig(repo);

  if (hook === 'pre-push') {
    const problemas = evaluarPrePush(repo, leerRefs(opciones.stdin ?? ''), config.ramasProtegidas);
    if (!problemas.length) return { codigo: 0, mensaje: '' };
    const lista = problemas.map((p) => `  - ${p.motivo}`).join('\n');
    const remoto = args[0] ?? 'origin';
    const confirmacion = confirmarHumano(`este push ${problemas.length === 1 ? problemas[0].motivo : `hace ${problemas.length} cosas que no se pueden deshacer`} en '${remoto}'.`, opciones);
    if (confirmacion.ok) {
      return { codigo: 0, mensaje: `remand git-guard: push confirmado por una persona (${confirmacion.motivo}):\n${lista}\n` };
    }
    return {
      codigo: 1,
      mensaje:
        `remand git-guard: push BLOQUEADO. Este push:\n${lista}\n` +
        `Eso no se puede deshacer desde esta máquina (${confirmacion.motivo}).\n` +
        PIE('git push ...'),
    };
  }

  if (hook === 'pre-receive') {
    const problemas = evaluarPreReceive(repo, leerRefsServidor(opciones.stdin ?? ''), config.ramasProtegidas);
    if (!problemas.length) return { codigo: 0, mensaje: '' };
    const lista = problemas.map((p) => `  - ${p.motivo}`).join('\n');
    return {
      codigo: 1,
      mensaje:
        `remand git-guard: push RECHAZADO por el servidor. Este push:\n${lista}\n` +
        'El pre-receive corre en el remoto: también frena un push --no-verify y un clon sin Remand.\n' +
        'Actualiza sin reescribir (git fetch + git rebase/merge) o pide a un administrador que cambie la protección.\n',
    };
  }

  if (hook === 'pre-commit') {
    if (!config.secretos) return { codigo: 0, mensaje: '' };
    let hallazgos;
    try {
      hallazgos = escanearIndice(repo, config.secretosIgnorar);
    } catch (error) {
      return { codigo: 1, mensaje: `remand git-guard: no pude revisar lo que vas a commitear (${error instanceof Error ? error.message : String(error)}); commit bloqueado.\n` };
    }
    if (!hallazgos.length) return { codigo: 0, mensaje: '' };
    const lista = hallazgos.map((h) => `  - ${h.ruta}:${h.linea}  ${h.tipo}  ${h.muestra}`).join('\n');
    const confirmacion = confirmarHumano(`el commit incluye ${hallazgos.length} posible(s) secreto(s).`, opciones);
    if (confirmacion.ok) return { codigo: 0, mensaje: `remand git-guard: commit con posibles secretos confirmado por una persona:\n${lista}\n` };
    return {
      codigo: 1,
      mensaje:
        `remand git-guard: commit BLOQUEADO. Parece que vas a commitear secretos reales:\n${lista}\n` +
        `Sácalos del índice (git restore --staged <archivo>) y muévelos a un .env ignorado o a la bóveda.\n` +
        `Si es un falso positivo, agrega la ruta a "secretosIgnorar" en .remand/git-guard.json.\n` +
        PIE('git commit ...'),
    };
  }

  // Otros hooks: nada que revisar (permite agregar más sin romper instalaciones viejas).
  return { codigo: 0, mensaje: '' };
}
