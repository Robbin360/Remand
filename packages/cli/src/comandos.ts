/**
 * Comandos de instalación y diagnóstico: init, doctor, estado, uninstall,
 * install <agente>, git-guard, managed-settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  crearConfigSiFalta,
  desinstalarGitGuard,
  ejecutarHook,
  instalarGitGuard,
  instalarServidor,
  rutaConfig,
  type ResultadoGitGuard,
} from '@remand/git-guard';
import { prepareAuditLayout } from '@remand/hook-claude/audit';
import { hookEnvironment } from '@remand/hook-claude/env';
import { hookCommand } from '@remand/hook-claude/install';
import { initPolicy } from '@remand/hook-claude/policy-store';
import './capas.js';
import './capa-sandbox.js';
import './capa-boveda.js';
import './capa-red.js';
import './integraciones/index.js';
import { buscarIntegracion, listarCapas, listarIntegraciones, type Cambio, type Chequeo, type Contexto, type EstadoChequeo } from './registro.js';
import { confirmarHomeDestino, crearContexto, escribir, escribirError, flag, legible } from './util.js';
import { versionRemand } from './version.js';

const MANIFIESTO = (ctx: Contexto) => path.join(ctx.proyecto, '.remand', 'instalacion.json');

function opcionesComunes(args: string[]) {
  return {
    dir: flag(args, '--dir'),
    alcance: (args.includes('--usuario') || args.includes('--user') || args.includes('--global') ? 'usuario' : 'proyecto') as 'proyecto' | 'usuario',
  };
}

function mensaje(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------- init

export function comandoInit(args: string[]): number {
  if (args.includes('--help') || args.includes('-h')) {
    escribir(AYUDA_INIT);
    return 0;
  }
  const ctx = crearContexto(opcionesComunes(args));
  // Se confirma el destino ANTES de escribir nada: sin fallback al perfil real y
  // sin instalación parcial. Si no se puede confirmar, no se escribe nada.
  const destino = confirmarHomeDestino(ctx.env);
  if (!destino.confirmado) {
    escribirError(`remand init: no puedo confirmar el destino: ${destino.motivo}. No escribí nada; define HOME/USERPROFILE hacia un destino escribible o usa --dir.\n`);
    return 1;
  }
  const solo = (flag(args, '--solo') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const sinGit = args.includes('--sin-git');
  const sinSecretos = args.includes('--sin-secretos');
  const cambios: Cambio[] = [];
  const notas: string[] = [];
  const errores: string[] = [];
  const instalados: string[] = [];

  if (/[\\/]_npx[\\/]/.test(ctx.js)) {
    notas.push(`Ojo: este 'remand' corre desde la caché de npx (${ctx.js}). Los hooks apuntarían a un archivo que npx puede borrar; instálalo con 'npm install -g remand' y repite 'remand init'.`);
  }

  // 1. Agentes
  const detectados: string[] = [];
  for (const integ of listarIntegraciones()) {
    const forzado = solo.some((s) => buscarIntegracion(s)?.id === integ.id);
    if (solo.length && !forzado) continue;
    const det = integ.detectar(ctx);
    if (!det.presente && !forzado) continue;
    detectados.push(integ.nombre);
    if (!integ.instalar) {
      notas.push(`${integ.nombre} detectado (${det.pistas.join(', ')}): su integración todavía no viene en esta versión (llegará como 'remand install ${integ.id}').`);
      continue;
    }
    try {
      const r = integ.instalar(ctx);
      cambios.push(...r.cambios);
      notas.push(...r.notas);
      instalados.push(integ.id);
    } catch (error) {
      errores.push(`${integ.nombre}: ${mensaje(error)}`);
    }
  }
  for (const s of solo) if (!buscarIntegracion(s)) errores.push(`--solo: no conozco el agente '${s}' (opciones: ${listarIntegraciones().map((i) => i.id).join(', ')})`);

  // 2. Política local y auditoría
  try {
    const env = hookEnvironment(ctx.env);
    const p = initPolicy(env, {});
    prepareAuditLayout(env);
    if (p.created) cambios.push({ texto: `Política local creada en ${legible(p.path, ctx)}`, archivo: p.path });
  } catch (error) {
    errores.push(`política: ${mensaje(error)}`);
  }

  // 3. git-guard
  let gg: ResultadoGitGuard | undefined;
  if (!sinGit && ctx.repo) {
    try {
      if (crearConfigSiFalta(ctx.repo, sinSecretos ? { secretos: false } : {})) {
        cambios.push({ texto: `git-guard: configuración en ${legible(rutaConfig(ctx.repo), ctx)} (ramas protegidas: main, master, release/*)` });
      }
      gg = instalarGitGuard({ repo: ctx.repo, node: ctx.node, js: ctx.js });
      if (gg.destino.aviso) notas.push(`git-guard: ${gg.destino.aviso}`);
      for (const h of gg.hooks) {
        if (h.accion === 'sin-cambios') continue;
        const extra = h.accion === 'encadenado' ? (h.previo ? ` (el hook que ya había quedó en ${legible(h.previo, ctx)} y se sigue ejecutando)` : ' (bloque agregado al script existente)') : '';
        cambios.push({ texto: `git-guard: ${h.hook} ${h.accion} en ${legible(h.ruta, ctx)}${extra}`, archivo: h.ruta });
      }
    } catch (error) {
      errores.push(`git-guard: ${mensaje(error)}`);
    }
  } else if (!sinGit) {
    notas.push('git-guard: el proyecto no es un repo git; se omite.');
  }

  // 4. Manifiesto (en .remand/: ignorado por git y protegido del agente)
  try {
    const m = MANIFIESTO(ctx);
    fs.mkdirSync(path.dirname(m), { recursive: true, mode: 0o700 });
    const ignorar = path.join(path.dirname(m), '.gitignore');
    if (!fs.existsSync(ignorar)) fs.writeFileSync(ignorar, '# Respaldos locales de Remand (deshacer). No se suben.\n*\n');
    const previo = fs.existsSync(m) ? (JSON.parse(fs.readFileSync(m, 'utf8')) as { integraciones?: string[] }) : {};
    const datos = {
      version: versionRemand(),
      js: ctx.js,
      alcance: ctx.alcance,
      integraciones: [...new Set([...(previo.integraciones ?? []), ...instalados])],
      gitGuard: !sinGit,
    };
    const texto = `${JSON.stringify(datos, null, 2)}\n`;
    if (!fs.existsSync(m) || fs.readFileSync(m, 'utf8') !== texto) fs.writeFileSync(m, texto, { mode: 0o600 });
  } catch (error) {
    errores.push(`manifiesto: ${mensaje(error)}`);
  }

  // 5. Resumen
  escribir(`Remand ${versionRemand()} — ${ctx.proyecto}\n\n`);
  escribir(detectados.length ? `Agentes detectados: ${detectados.join(', ')}\n` : 'No detecté agentes (Claude Code, OpenCode, Cursor, Codex). Instala uno a mano con: remand install claude\n');
  if (cambios.length) {
    escribir('\nCambios:\n');
    for (const c of cambios) escribir(`  ✓ ${c.texto}${c.respaldo ? `\n      respaldo del archivo anterior: ${legible(c.respaldo, ctx)}` : ''}\n`);
  } else {
    escribir('\nTodo ya estaba instalado; no cambié nada.\n');
  }
  if (notas.length) {
    escribir('\nNotas:\n');
    for (const n of notas) escribir(`  - ${n}\n`);
  }
  if (errores.length) {
    escribir('\nProblemas:\n');
    for (const e of errores) escribir(`  ✗ ${e}\n`);
  }
  if (instalados.includes('claude-code')) {
    escribir(`\nPara que el agente no pueda apagar el hook de Claude Code: 'remand managed-settings' (necesita admin).\n`);
  }
  // Sin agentes, 'remand doctor' sólo puede decir que no hay agente: el paso real es instalar uno.
  escribir(detectados.length ? `Siguiente: remand doctor\n` : `Siguiente: ${PASO_SIN_AGENTES}\n`);
  return errores.length ? 1 : 0;
}

const AYUDA_INIT = `Uso: remand init [opciones]

Detecta los agentes instalados, instala los hooks (con respaldo de la config que
ya había), crea la política local y los hooks de git (git-guard). Se puede correr
las veces que quieras: si todo está instalado, no cambia nada.

Opciones:
  --usuario            Claude Code: instalar en ~/.claude/settings.json (todos los
                       proyectos) en vez de .claude/settings.local.json
  --solo a,b           Instalar sólo esos agentes aunque no se detecten
                       (claude, opencode, cursor, codex)
  --sin-git            No instalar git-guard
  --sin-secretos       git-guard sin el chequeo de secretos en pre-commit
  --dir <ruta>         Otro proyecto (por defecto, el actual)
`;

// ---------------------------------------------------------------- doctor / estado

const ICONO: Record<EstadoChequeo, string> = { ok: '✓', aviso: '!', fallo: '✗', 'no-instalado': '·' };

/** Paso siguiente cuando no hay ningún agente: 'remand init' no tendría dónde instalar un hook. */
const PASO_SIN_AGENTES = "instala un agente o usa 'remand install claude'";
const SIN_AGENTES = 'no hay ningún agente instalado';

/** ¿Algún agente presente según su detector? Si un detector falla, se cuenta como presente. */
function algunAgentePresente(ctx: Contexto): boolean {
  return listarIntegraciones().some((integ) => {
    try {
      return integ.detectar(ctx).presente;
    } catch {
      return true;
    }
  });
}

function sinAgentes(chequeos: Chequeo[]): boolean {
  return chequeos.some((c) => c.capa === 'hook' && c.estado === 'fallo' && c.detalle.startsWith(SIN_AGENTES));
}

export function recolectar(ctx: Contexto, ejecutar: boolean): Chequeo[] {
  const chequeos: Chequeo[] = [];
  for (const integ of listarIntegraciones()) {
    try {
      if (integ.verificar) chequeos.push(...integ.verificar(ctx, { ejecutar }));
      else {
        const det = integ.detectar(ctx);
        chequeos.push({
          capa: `hook ${integ.nombre}`,
          nombre: 'integración',
          estado: det.presente ? 'aviso' : 'no-instalado',
          detalle: det.presente ? `detectado (${det.pistas.join(', ')}), pero esta versión no trae su integración` : `${integ.nombre} no detectado`,
        });
      }
    } catch (error) {
      chequeos.push({ capa: `hook ${integ.nombre}`, nombre: 'verificación', estado: 'fallo', detalle: mensaje(error) });
    }
  }
  if (!chequeos.some((c) => c.capa.startsWith('hook ') && c.estado === 'ok')) {
    chequeos.push(
      algunAgentePresente(ctx)
        ? { capa: 'hook', nombre: 'algún agente protegido', estado: 'fallo', detalle: "ningún agente tiene el hook de Remand: corre 'remand init'" }
        : {
            capa: 'hook',
            nombre: 'algún agente protegido',
            estado: 'fallo',
            detalle: `${SIN_AGENTES} (no detecté ${listarIntegraciones().map((i) => i.nombre).join(', ')}): ${PASO_SIN_AGENTES}`,
          }
    );
  }
  for (const capa of listarCapas()) {
    try {
      chequeos.push(...capa.verificar(ctx, { ejecutar }));
    } catch (error) {
      chequeos.push({ capa: capa.nombre, nombre: 'verificación', estado: 'fallo', detalle: mensaje(error) });
    }
  }
  return chequeos;
}

function imprimir(chequeos: Chequeo[]): void {
  let capa = '';
  for (const c of chequeos) {
    if (c.capa !== capa) {
      capa = c.capa;
      escribir(`\n${capa}\n`);
    }
    escribir(`  ${ICONO[c.estado]} ${c.nombre}: ${c.detalle}\n`);
  }
}

export function comandoDoctor(args: string[]): number {
  const ctx = crearContexto(opcionesComunes(args));
  const chequeos = recolectar(ctx, !args.includes('--sin-ejecutar'));
  if (args.includes('--json')) {
    escribir(`${JSON.stringify({ version: versionRemand(), proyecto: ctx.proyecto, chequeos }, null, 2)}\n`);
  } else {
    escribir(`remand doctor ${versionRemand()} — ${ctx.proyecto}\n`);
    imprimir(chequeos);
    const fallos = chequeos.filter((c) => c.estado === 'fallo').length;
    const avisos = chequeos.filter((c) => c.estado === 'aviso').length;
    // El pie sigue al chequeo agregado: sin agentes, 'remand init' no arregla el hook.
    const arreglo = !fallos
      ? ''
      : !sinAgentes(chequeos)
        ? " Arreglo habitual: 'remand init'."
        : fallos === 1
          ? ` Arreglo: ${PASO_SIN_AGENTES}.`
          : ` Para el hook: ${PASO_SIN_AGENTES}; para lo demás, 'remand init'.`;
    escribir(`\n${fallos ? `${fallos} problema(s)` : 'Sin problemas'}${avisos ? `, ${avisos} aviso(s)` : ''}.${arreglo}\n`);
  }
  return chequeos.some((c) => c.estado === 'fallo') ? 1 : 0;
}

export function comandoEstado(args: string[]): number {
  const ctx = crearContexto(opcionesComunes(args));
  const chequeos = recolectar(ctx, false);
  if (args.includes('--json')) {
    escribir(`${JSON.stringify({ version: versionRemand(), proyecto: ctx.proyecto, chequeos }, null, 2)}\n`);
    return 0;
  }
  escribir(`Remand ${versionRemand()} — ${ctx.proyecto}\n`);
  const porCapa = new Map<string, Chequeo[]>();
  for (const c of chequeos) porCapa.set(c.capa, [...(porCapa.get(c.capa) ?? []), c]);
  for (const [capa, lista] of porCapa) {
    const instalado = lista.some((c) => c.estado !== 'no-instalado' && c.estado !== 'aviso') || lista.every((c) => c.estado === 'aviso');
    const peor = lista.some((c) => c.estado === 'fallo') ? 'fallo' : lista.some((c) => c.estado === 'aviso') ? 'aviso' : lista.every((c) => c.estado === 'no-instalado') ? 'no-instalado' : 'ok';
    const texto =
      peor === 'ok' ? 'activo' : peor === 'no-instalado' ? 'no instalado' : peor === 'aviso' ? (instalado ? 'activo, con avisos' : 'no instalado, con avisos') : 'con problemas';
    escribir(`  ${ICONO[peor]} ${capa.padEnd(20)} ${texto}\n`);
  }
  escribir(`\nDetalle y prueba en vivo del hook: remand doctor\n`);
  return 0;
}

// ---------------------------------------------------------------- uninstall

export function comandoDesinstalar(args: string[]): number {
  const ctx = crearContexto(opcionesComunes(args));
  const global = args.includes('--todo') || args.includes('--all') || args.includes('--usuario') || args.includes('--user') || args.includes('--global');
  const cambios: Cambio[] = [];
  const notas: string[] = [];
  const errores: string[] = [];
  for (const integ of listarIntegraciones()) {
    if (!integ.desinstalar) continue;
    try {
      const r = integ.desinstalar(ctx, { global });
      cambios.push(...r.cambios);
      notas.push(...r.notas);
    } catch (error) {
      errores.push(`${integ.nombre}: ${mensaje(error)}`);
    }
  }
  if (ctx.repo && !args.includes('--sin-git')) {
    try {
      const r = desinstalarGitGuard(ctx.repo);
      for (const h of r.hooks) cambios.push({ texto: `git-guard: ${h.hook} ${h.accion === 'restaurado' ? `quitado; volvió el hook que había antes` : 'quitado'} (${legible(h.ruta, ctx)})` });
    } catch (error) {
      errores.push(`git-guard: ${mensaje(error)}`);
    }
  }
  const m = MANIFIESTO(ctx);
  if (fs.existsSync(m)) fs.rmSync(m, { force: true });
  escribir(cambios.length ? 'Quitado:\n' : 'No encontré nada de Remand instalado en este proyecto.\n');
  for (const c of cambios) escribir(`  ✓ ${c.texto}${c.respaldo ? ` (respaldo: ${legible(c.respaldo, ctx)})` : ''}\n`);
  for (const n of notas) escribir(`  - ${n}\n`);
  for (const e of errores) escribir(`  ✗ ${e}\n`);
  escribir('Se conservan la política, la auditoría (~/.remand) y los respaldos de deshacer (.remand/).\n');
  return errores.length ? 1 : 0;
}

// ---------------------------------------------------------------- install <agente>

export function comandoInstalarAgente(nombre: string, args: string[]): number {
  const integ = buscarIntegracion(nombre);
  if (!integ) {
    escribirError(`remand install: no conozco el agente '${nombre}' (opciones: ${listarIntegraciones().map((i) => i.id).join(', ')})\n`);
    return 2;
  }
  if (!integ.instalar) {
    escribirError(`remand install ${integ.id}: la integración de ${integ.nombre} no viene en esta versión.\n`);
    return 2;
  }
  const ctx = crearContexto(opcionesComunes(args));
  try {
    const r = integ.instalar(ctx);
    for (const c of r.cambios) escribir(`✓ ${c.texto}${c.respaldo ? ` (respaldo: ${legible(c.respaldo, ctx)})` : ''}\n`);
    for (const n of r.notas) escribir(`- ${n}\n`);
    prepareAuditLayout(hookEnvironment(ctx.env));
    return 0;
  } catch (error) {
    escribirError(`remand install ${integ.id}: ${mensaje(error)}\n`);
    return 2;
  }
}

// ---------------------------------------------------------------- git-guard (lo llaman los hooks)

export function comandoGitGuard(args: string[]): number {
  const hook = args[0];
  if (hook === 'servidor') {
    const repo = args[1];
    if (!repo || repo === '--help' || repo === '-h') {
      escribir('Uso: remand git-guard servidor <repo.git> [--print]\nInstala un pre-receive en el remoto: borrar refs, reescribir ramas protegidas o mover tags se rechaza para TODOS los clones (también con --no-verify).\n');
      return repo ? 0 : 2;
    }
    try {
      const ctx = crearContexto();
      const r = instalarServidor({ repo, node: ctx.node, js: ctx.js, simular: args.includes('--print') });
      escribir(
        args.includes('--print')
          ? `Se instalaría el pre-receive en ${r.hook} (${r.accion}).\n`
          : `pre-receive ${r.accion} en ${r.hook}; protege main, master y release/* en el servidor${r.previo ? `; el hook anterior quedó en ${r.previo}` : ''}.\n`,
      );
      return 0;
    } catch (error) {
      escribirError(`remand git-guard servidor: ${mensaje(error)}\n`);
      return 1;
    }
  }
  if (!hook || hook === '--help' || hook === '-h') {
    escribir('Uso: remand git-guard pre-push|pre-commit|pre-receive [args de git]\n       remand git-guard servidor <repo.git> [--print]\nLos hooks leen de stdin lo que git les pasa; "servidor" instala el pre-receive en un repo bare.\n');
    return hook ? 0 : 2;
  }
  let stdin = '';
  if (hook === 'pre-push' || hook === 'pre-receive') {
    try {
      stdin = fs.readFileSync(0, 'utf8');
    } catch {
      stdin = '';
    }
  }
  try {
    const r = ejecutarHook(hook, args.slice(1), { stdin, cwd: process.cwd() });
    if (r.mensaje) escribirError(r.mensaje);
    return r.codigo;
  } catch (error) {
    escribirError(`remand git-guard: error inesperado (${mensaje(error)}); bloqueado por seguridad.\n`);
    return 1;
  }
}

// ---------------------------------------------------------------- managed settings

export function comandoGestionada(_args: string[]): number {
  const contenido = {
    allowManagedHooksOnly: true,
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: hookCommand('pre'), onFailure: 'block' }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: hookCommand('post') }] }],
    },
  };
  const ruta =
    process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32'
        ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
        : '/etc/claude-code/managed-settings.json';
  escribir(`Configuración gestionada de Claude Code (SIN PROBAR en esta versión de Remand)

Por qué: el hook en .claude/settings*.json lo puede quitar cualquiera con acceso al
proyecto o al home. La configuración gestionada la pone un administrador en una ruta
del sistema; con "allowManagedHooksOnly": true, Claude Code ignora los hooks de
usuario y de proyecto y sólo corre los gestionados. "onFailure": "block" hace que,
si el hook no arranca o se pasa de tiempo, la acción NO corra (Claude Code
>= 2.1.295, según su documentación; verifica la de tu versión).

1. Instala Remand donde tu usuario no pueda escribir (si el agente puede editar el
   binario, puede apagarlo):  sudo npm install -g ./remand-${versionRemand()}.tgz
2. Vuelve a generar este archivo con ese 'remand' (las rutas de abajo son las del
   'remand' que estás usando ahora).
3. Como administrador, guarda esto en:
     ${ruta}

${JSON.stringify(contenido, null, 2)}

4. Quita el hook de proyecto para no correrlo dos veces: remand uninstall --sin-git
5. Comprueba en Claude Code con /hooks que aparece como "managed".
`);
  return 0;
}
