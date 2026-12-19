/**
 * Lanza un comando dentro del sandbox de srt y espera a que termine.
 *
 * Falla cerrado: si el sandbox no se puede armar (falta bubblewrap, el kernel no deja
 * crear namespaces, la plataforma no está soportada), el comando NO se ejecuta.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxManager as TipoSandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { PoliticaSandbox } from './politica.js';
import { rutaBinarioPlataforma } from './vendor.js';

export interface Diagnostico {
  ok: boolean;
  plataforma: string;
  errores: string[];
  avisos: string[];
}



type Srt = typeof TipoSandboxManager;
type ModuloSrt = typeof import('@anthropic-ai/sandbox-runtime');
let srtCargado: Srt | undefined;
let moduloSrt: ModuloSrt | undefined;

/**
 * sandbox-runtime se carga sólo cuando hace falta: el binario `remand` es uno solo, y
 * `remand pre` (el hook, en cada acción del agente) no debe pagar su carga.
 */
async function cargarSrt(): Promise<Srt> {
  moduloSrt ??= await import('@anthropic-ai/sandbox-runtime');
  srtCargado ??= moduloSrt.SandboxManager;
  return srtCargado;
}

/**
 * Config nativa por plataforma: el path explícito apunta al paquete opcional
 * (`remand-win32-*` o `remand-linux-*`) y evita que sandbox-runtime busque
 * `vendor/` junto al bundle, donde ya no hay binarios.
 */
function configSrt(politica: Pick<PoliticaSandbox, 'srt'>, plataforma: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (plataforma === 'win32') {
    const windows = politica.srt.windows ?? {};
    return {
      windows: {
        ...windows,
        srtWin: { ...(windows.srtWin ?? {}), path: rutaBinarioPlataforma('win32', process.arch) },
      },
    };
  }
  if (plataforma === 'linux') {
    const seccomp = politica.srt.seccomp ?? {};
    // argv0 incrusta apply-seccomp en el propio ejecutable; si la política lo
    // pide, no se pisa con un path externo.
    if (seccomp.argv0) return {};
    return { seccomp: { ...seccomp, applyPath: rutaBinarioPlataforma('linux', process.arch) } };
  }
  return {};
}

function plataformaSoportada(SandboxManager: Srt): string | null {
  const plataforma = `${process.platform}/${process.arch}`;
  if (!SandboxManager.isSupportedPlatform()) return `plataforma no soportada por sandbox-runtime: ${plataforma}`;
  return null;
}

function dependencias(SandboxManager: Srt): { errores: string[]; avisos: string[] } {
  const config = SandboxManager.getConfig() as { ripgrep?: { command: string; args?: string[] } } | undefined;
  const dep = SandboxManager.checkDependencies(config?.ripgrep, process.platform === 'win32' ? { windowsBackend: 'srt-win' } : undefined);
  return { errores: [...dep.errors], avisos: [...dep.warnings] };
}

/**
 * ¿Se puede armar el sandbox en esta máquina con esta política? Arranca y apaga srt
 * (proxies incluidos) sin lanzar ningún comando.
 */
export async function diagnosticar(politica: Pick<PoliticaSandbox, 'srt'>): Promise<Diagnostico> {
  const plataforma = `${process.platform}/${process.arch}`;
  const SandboxManager = await cargarSrt();
  const noSoportada = plataformaSoportada(SandboxManager);
  if (noSoportada) return { ok: false, plataforma, errores: [noSoportada], avisos: [] };
  try {
    await SandboxManager.initialize({ ...politica.srt, ...configSrt(politica) });
    const { errores, avisos } = dependencias(SandboxManager);
    return { ok: errores.length === 0, plataforma, errores, avisos };
  } catch (error) {
    const texto = error instanceof Error ? error.message : String(error);
    const errores = [texto];
    if (process.platform === 'win32' && !errores.some((e) => /remand sandbox instalar|falta el paquete opcional remand-/i.test(e))) {
      errores.push('Windows nativo necesita una instalación única por máquina: remand sandbox instalar (pide UAC). WSL2 también funciona.');
    }
    return { ok: false, plataforma, errores, avisos: [] };
  } finally {
    await SandboxManager.reset();
  }
}

/** Comillas de shell POSIX: srt corre el comando con `bash -c`. */
export function citar(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** cmd.exe no entiende las comillas simples: usa dobles y escapa las internas. */
export function citarWindows(argv: string[]): string {
  return argv
    .map((a) => {
      if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a)) return a;
      const interno = a.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, (m) => m + m);
      return `"${interno}"`;
    })
    .join(' ');
}

/**
 * En Linux, bubblewrap tapa lo protegido que no existe con archivos/carpetas vacías que
 * se ven dentro del proyecto mientras dura la sesión. Para que `git add -A` no los
 * commitee, se arma un excludesFile propio (con el global del usuario incluido) en el tmp
 * de la sesión y se le pasa a git por entorno (GIT_CONFIG_COUNT/KEY/VALUE).
 */
export function prepararGitExcluir(politica: PoliticaSandbox): void {
  if (process.platform !== 'linux' || politica.gitExcluir.length === 0) return;
  const tmp = politica.entorno.TMPDIR;
  if (!tmp) return;
  let previo = '';
  for (const candidato of excludesGlobales(politica.entorno)) {
    try {
      previo = fs.readFileSync(candidato, 'utf8');
      break;
    } catch {
      /* siguiente */
    }
  }
  const archivo = path.join(tmp, 'git-excluir');
  const lineas = politica.gitExcluir.map((r) => `/${r.split(path.sep).join('/')}`);
  fs.writeFileSync(archivo, `${previo}${previo && !previo.endsWith('\n') ? '\n' : ''}# remand sandbox: tapas temporales de bubblewrap\n${lineas.join('\n')}\n`);
  const n = Number.parseInt(politica.entorno.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  politica.entorno[`GIT_CONFIG_KEY_${n}`] = 'core.excludesFile';
  politica.entorno[`GIT_CONFIG_VALUE_${n}`] = archivo;
  politica.entorno.GIT_CONFIG_COUNT = String(n + 1);
}

function excludesGlobales(entorno: Record<string, string>): string[] {
  const salida: string[] = [];
  try {
    const r = spawnSync('git', ['config', '--global', '--path', 'core.excludesFile'], { encoding: 'utf8', env: entorno });
    const v = r.stdout?.trim();
    if (r.status === 0 && v) salida.push(v);
  } catch {
    /* sin git */
  }
  const xdg = entorno.XDG_CONFIG_HOME || (entorno.HOME ? path.join(entorno.HOME, '.config') : '');
  if (xdg) salida.push(path.join(xdg, 'git', 'ignore'));
  return salida;
}

export function crearTmpSesion(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'remand-sandbox-'));
}

export interface OpcionesEjecutar {
  cwd: string;
  /** Binario `remand-hook.js`; en Windows se usa para reenviar el entorno al sandbox. */
  js?: string;
  /** Se llama con cada aviso o error para mostrarlo (stderr). */
  avisar?: (texto: string) => void;
}

/** Corre `argv` dentro del sandbox. Devuelve el código de salida (128+n si murió por señal n). */
export async function ejecutarEnSandbox(argv: string[], politica: PoliticaSandbox, opciones: OpcionesEjecutar): Promise<number> {
  const avisar = opciones.avisar ?? ((t: string) => process.stderr.write(`${t}\n`));
  if (argv.length === 0) throw new Error('falta el comando a ejecutar');

  const SandboxManager = await cargarSrt();
  const noSoportada = plataformaSoportada(SandboxManager);
  if (noSoportada) throw new Error(noSoportada);
  await SandboxManager.initialize({ ...politica.srt, ...configSrt(politica) });
  const dep = dependencias(SandboxManager);
  for (const a of dep.avisos) avisar(`remand sandbox: aviso: ${a}`);
  if (dep.errores.length > 0) {
    await SandboxManager.reset();
    throw new Error(`no se puede armar el sandbox en esta máquina (${process.platform}/${process.arch}):\n- ${dep.errores.join('\n- ')}`);
  }
  for (const w of SandboxManager.getLinuxGlobPatternWarnings()) avisar(`remand sandbox: aviso: patrón no aplicado en Linux: ${w}`);

  let hijo: ReturnType<typeof spawn> | undefined;
  let archivoEntorno: string | undefined;
  const reenviar = (senal: NodeJS.Signals) => () => {
    hijo?.kill(senal);
  };
  const manejadores: Array<[NodeJS.Signals, () => void]> = (['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]).map((s) => [s, reenviar(s)]);
  try {
    prepararGitExcluir(politica);
    // srt fija TMPDIR dentro del sandbox a partir de esta variable del proceso que lo
    // lanza (si no, usa /tmp/claude, compartido entre sesiones).
    const tmp = politica.entorno.TMPDIR;
    const antes = process.env.CLAUDE_CODE_TMPDIR;
    if (tmp) process.env.CLAUDE_CODE_TMPDIR = tmp;
    let lanzar: { argv: string[]; shell: boolean; env: NodeJS.ProcessEnv };
    try {
      if (process.platform === 'win32') {
        // srt-win sólo reenvía PATH/proxies al hijo. El entorno permitido de Remand
        // viaja en un archivo del temporal de la sesión y lo aplica un envoltorio mínimo
        // (`sandbox-env-wrapper`); se borra al terminar.
        let comando = argv;
        if (opciones.js) {
          const tmp = politica.entorno.TMPDIR ?? os.tmpdir();
          archivoEntorno = path.join(tmp, `remand-sandbox-env-${process.pid}.json`);
          fs.writeFileSync(archivoEntorno, JSON.stringify(politica.entorno), { mode: 0o600 });
          comando = [process.execPath, opciones.js, 'sandbox-env-wrapper', archivoEntorno, '--', ...argv];
        }
        // srt-win devuelve argv y entorno explícitos; en Windows no se pasa por `shell: true`.
        // srt-win devuelve argv y entorno explícitos; en Windows no se pasa por `shell: true`.
        const envuelto = await SandboxManager.wrapWithSandboxArgv(citarWindows(comando), undefined, undefined, undefined, opciones.cwd);
        lanzar = { argv: envuelto.argv, shell: false, env: { ...politica.entorno, ...envuelto.env } };
      } else {
        const envuelto = await SandboxManager.wrapWithSandbox(citar(argv));
        lanzar = { argv: [envuelto], shell: true, env: politica.entorno };
      }
    } finally {
      if (antes === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
      else process.env.CLAUDE_CODE_TMPDIR = antes;
    }
    for (const [s, f] of manejadores) process.on(s, f);
    return await new Promise<number>((resolve, reject) => {
      const [programa, ...resto] = lanzar.argv;
      if (!programa) throw new Error('sandbox-runtime no devolvió un comando para ejecutar');
      hijo = spawn(programa, resto, { shell: lanzar.shell, stdio: 'inherit', env: lanzar.env, cwd: opciones.cwd });
      hijo.on('error', reject);
      hijo.on('exit', (code, signal) => {
        if (signal) resolve(128 + (os.constants.signals[signal] ?? 1));
        else resolve(code ?? 1);
      });
    });
  } finally {
    for (const [s, f] of manejadores) process.off(s, f);
    if (archivoEntorno) fs.rmSync(archivoEntorno, { force: true });
    try {
      SandboxManager.cleanupAfterCommand();
    } catch {
      /* nada que limpiar */
    }
    await SandboxManager.reset();
  }
}
