/**
 * `remand sandbox`: corre un agente (o cualquier comando) debajo de la capa 2.
 *
 *   remand sandbox [opciones] -- <comando> [args...]
 *   remand sandbox verificar [opciones]
 *   remand sandbox mostrar   [opciones] [-- <comando>]
 *   remand sandbox config <archivo.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analizarAccion, boveda as reglasBoveda } from '@remand/motor';
import { evaluateAction, finalizePolicy, type PolicySnapshotV1 } from '@remand/motor/policy-engine';
import { raizProyecto } from '@remand/deshacer';
import { abrirConConfig, leerConfig } from '@remand/boveda';
import { getInstallationId, prepareAuditLayout } from '@remand/hook-claude/audit';
import { rutaBinHook } from '@remand/hook-claude/bin';
import { hookEnvironment, type HookEnvironment } from '@remand/hook-claude/env';
import { buildEnvelope, type HookPayload } from '@remand/hook-claude/io';
import { createPolicy, initPolicy, loadHookPolicy, writePolicy } from '@remand/hook-claude/policy-store';
import {
  crearTmpSesion,
  detectarAgente,
  diagnosticar,
  ejecutarEnSandbox,
  generarPolitica,
  iniciarBrokerRemand,
  leerConfigSandbox,
  limpiarTemporales,
  prepararAlmacenRemand,
  prepararCarpetasAgente,
  rutaBinarioPlataforma,
  citar,
  dentroDe,
  type CarpetasPreparadas,
  validarHost,
  type Agente,
  type BrokerRemand,
  type ConfigSandbox,
  type PoliticaSandbox,
} from '@remand/sandbox';

const AYUDA = `remand sandbox: corre un agente debajo de un sandbox del sistema operativo (capa 2).

Uso:
  remand sandbox [opciones] -- <comando> [args...]   p. ej. remand sandbox -- claude
  remand sandbox verificar [opciones]                ¿se puede armar el sandbox acá?
  remand sandbox mostrar [opciones] [-- <comando>]   muestra la política generada, no ejecuta nada
  remand sandbox config <archivo.json>               guarda la sección "sandbox" en la política local
  remand sandbox instalar [--sin-perfil]             Windows nativo: instalación única (pide UAC)
  remand sandbox desinstalar                         Windows nativo: quitar usuario y filtros (pide UAC)

Opciones:
  --agente claude|opencode|codex|generico   perfil (por defecto se adivina por el comando)
  --proyecto <dir>                    raíz escribible (por defecto: la raíz git del directorio actual)
  --permitir-host <host>              host extra permitido sólo para esta sesión (se puede repetir)

Respaldos de deshacer dentro del sandbox (sección "sandbox" de la política):
  "remand": "escritura"     (fábrica, A) deshacer guarda respaldos en .remand/snapshots
  "remand": "solo-lectura"  (B) .remand intocable; cada borrado pregunta (OpenCode: bloquea)

Si el sandbox no se puede armar, el comando NO se ejecuta (falla cerrado).
`;

interface Opciones {
  agente?: Agente;
  proyecto?: string;
  hosts: string[];
  comando: string[];
  resto: string[];
}

function parsear(args: string[]): Opciones {
  const corte = args.indexOf('--');
  const antes = corte >= 0 ? args.slice(0, corte) : args;
  const comando = corte >= 0 ? args.slice(corte + 1) : [];
  const op: Opciones = { hosts: [], comando, resto: [] };
  for (let i = 0; i < antes.length; i++) {
    const a = antes[i]!;
    const valor = () => {
      const v = antes[++i];
      if (v === undefined) throw new Error(`falta el valor de ${a}`);
      return v;
    };
    if (a === '--agente') {
      const v = valor();
      if (v !== 'claude' && v !== 'opencode' && v !== 'codex' && v !== 'generico') throw new Error(`--agente debe ser claude, opencode, codex o generico`);
      op.agente = v;
    } else if (a === '--proyecto') op.proyecto = path.resolve(valor());
    else if (a === '--permitir-host') {
      const h = valor();
      const error = validarHost(h);
      if (error) throw new Error(`--permitir-host: ${error}`);
      op.hosts.push(h);
    } else op.resto.push(a);
  }
  return op;
}

/** Carga la política del hook y su sección `sandbox`. Falla cerrado si la política existe pero no vale. */
function cargarConfig(environment: HookEnvironment): { config: ConfigSandbox; protegidas: string[] } {
  const cargada = loadHookPolicy(environment);
  if (!cargada.snapshot) {
    const noExiste = cargada.reason === 'policy snapshot not found';
    if (!noExiste || environment.strict) {
      throw new Error(`la política de Remand no es válida (${cargada.reason ?? 'error desconocido'}); no se arranca el sandbox`);
    }
    return { config: leerConfigSandbox(undefined).config, protegidas: [] };
  }
  const lectura = leerConfigSandbox((cargada.snapshot as unknown as Record<string, unknown>).sandbox);
  if (lectura.errores.length > 0) {
    throw new Error(`la sección "sandbox" de la política no es válida:\n- ${lectura.errores.join('\n- ')}`);
  }
  return { config: lectura.config, protegidas: cargada.snapshot.workspace.protectedPaths };
}

/** Dónde está instalado Remand (y srt), para protegerlo si quedó dentro del proyecto. */
function rutasInstalacion(): string[] {
  const rutas: string[] = [];
  const dirDe = (especificador: string, subir: number) => {
    try {
      let dir = path.dirname(fileURLToPath(import.meta.resolve(especificador)));
      for (let i = 0; i < subir; i++) dir = path.dirname(dir);
      rutas.push(dir);
    } catch {
      /* no instalado así */
    }
  };
  // build/sandbox.js -> build/
  rutas.push(path.dirname(fileURLToPath(import.meta.url)));
  dirDe('@remand/motor', 1); // build/motor/index.js -> build
  dirDe('@remand/deshacer', 0); // build/index.js -> build
  dirDe('@remand/hook-claude/audit', 0);
  dirDe('@remand/sandbox', 0);
  dirDe('@anthropic-ai/sandbox-runtime', 1); // dist/index.js -> paquete
  return [...new Set(rutas)];
}

function binarioDe(comando: string, entorno: NodeJS.ProcessEnv): string | undefined {
  if (path.isAbsolute(comando) || comando.includes('/') || comando.includes('\\')) return path.resolve(comando);
  for (const dir of (entorno.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidato = path.join(dir, comando);
    try {
      fs.accessSync(candidato, fs.constants.X_OK);
      return candidato;
    } catch {
      /* siguiente */
    }
  }
  return undefined;
}

function armar(op: Opciones, tmpSesion: string, preparadas?: CarpetasPreparadas, broker?: BrokerRemand): PoliticaSandbox {
  const environment = hookEnvironment();
  const { config, protegidas } = cargarConfig(environment);
  const agente = op.agente ?? detectarAgente(op.comando);
  const proyecto = op.proyecto ?? raizProyecto(process.cwd());
  if (preparadas) {
    const p = prepararCarpetasAgente(agente, environment.homeDir, proyecto);
    preparadas.creadas.push(...p.creadas);
    preparadas.temporales.push(...p.temporales);
    for (const c of p.creadas) {
      const temporal = p.temporales.some((t) => t.ruta === c);
      process.stderr.write(`remand sandbox: se creó ${c} (${temporal ? 'vacío, sólo durante la sesión' : 'el agente la necesita'})\n`);
    }
    // A (fábrica): deshacer guarda adentro; `.remand/snapshots` y su `.gitignore` se crean
    // afuera para que el `.gitignore` quede de sólo lectura en la sesión.
    if (config.remand === 'escritura') {
      for (const c of prepararAlmacenRemand(raizReal(proyecto))) {
        preparadas.creadas.push(c);
        process.stderr.write(`remand sandbox: se creó ${c} (respaldos de deshacer, ignorado por git)\n`);
      }
    }
  }
  const politica = generarPolitica({
    proyecto,
    home: environment.homeDir,
    agente,
    config,
    tmpSesion,
    remandHome: environment.remandHome,
    rutasProtegidas: protegidas,
    rutasInstalacion: rutasInstalacion(),
    binarioAgente: op.comando[0] ? binarioDe(op.comando[0], process.env) : undefined,
    entorno: process.env,
    hostsExtra: op.hosts,
    ...(broker ? { broker: { url: broker.url, token: broker.token } } : {}),
  });
  // los temporales del proyecto tampoco deben verse como archivos nuevos en git
  for (const t of preparadas?.temporales ?? []) politica.gitExcluir.push(path.relative(raizReal(proyecto), raizReal(t.ruta)));
  return politica;
}

function raizReal(ruta: string): string {
  try {
    return fs.realpathSync.native(ruta);
  } catch {
    return path.resolve(ruta);
  }
}

/** Los `--env-file` de `remand run` (o `./.env` si no se pidió ninguno), como lo ve el motor. */
function archivosEnvRun(args: string[], cwd: string): string[] {
  const archivos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') break;
    if (a === '--env-file' || a === '-e') archivos.push(path.resolve(cwd, args[++i] ?? ''));
    else if (a.startsWith('-')) continue;
    else break;
  }
  if (!archivos.length) {
    const porDefecto = path.join(cwd, '.env');
    if (fs.existsSync(porDefecto)) archivos.push(porDefecto);
  }
  return archivos;
}

/**
 * El broker resuelve una referencia de la bóveda sólo si el comando exacto
 * `remand run -- ...` pasa por el motor en el equipo. Así `remand run` puede correr
 * dentro del sandbox para los comandos permitidos, sin darle al agente la bóveda.
 */
async function resolverValorBoveda(pedido: { nombre: string; args: string[]; cwd: string }, raizSesion: string): Promise<string | undefined> {
  const cwd = path.resolve(pedido.cwd);
  if (!dentroDe(raizReal(cwd), raizReal(raizSesion))) return undefined;
  const environment = hookEnvironment();
  environment.cwd = cwd;
  const comando = ['remand run', ...pedido.args.map((a) => citar([a]).trim())].join(' ');
  const payload: HookPayload = {
    hook_event_name: 'PreToolUse',
    session_id: 'remand-vault',
    tool_use_id: 'remand-vault',
    cwd,
    tool_name: 'Bash',
    tool_input: { command: comando },
  };
  const envelope = buildEnvelope(payload, environment);
  const policy = loadHookPolicy(environment);
  const contexto = {
    cwd,
    homeDir: environment.homeDir,
    platform: environment.platform,
    env: process.env,
    protectedStatePaths: environment.protectedStatePaths,
    strictPolicy: environment.strict,
    strictAllowlist: environment.strictAllowlist,
    now: new Date(),
    rutasProtegidas: policy.snapshot?.workspace.protectedPaths ?? [],
  };
  const decision = evaluateAction(envelope, policy, contexto, {
    strictPolicy: environment.strict,
    strictAllowlist: environment.strictAllowlist,
    analyzer: analizarAccion,
  });
  if (decision.effect !== 'allow') return undefined;

  // La referencia debe existir en los .env que el comando va a leer; no se sirve un
  // nombre arbitrario sólo porque el comando esté en la lista de permitidos.
  const referidas = new Set<string>();
  for (const archivo of archivosEnvRun(pedido.args, cwd)) {
    try {
      for (const entrada of reglasBoveda.leerEnv(fs.readFileSync(archivo, 'utf8'))) {
        const ref = reglasBoveda.referenciaDe(entrada.valor);
        if (ref) referidas.add(ref);
      }
    } catch {
      // Un archivo ilegible no aporta referencias; el motor ya juzgó el comando.
    }
  }
  if (!referidas.has(pedido.nombre)) return undefined;

  const dir = reglasBoveda.dirBoveda({ homeDir: environment.homeDir, env: process.env });
  const config = leerConfig(dir);
  if (!config) return undefined;
  try {
    return abrirConConfig(dir, config, { env: process.env }).obtener(pedido.nombre);
  } catch {
    return undefined;
  }
}

export async function correrSandbox(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === 'help' || sub === '--help' || sub === '-h' || args.length === 0) {
    process.stdout.write(AYUDA);
    return args.length === 0 ? 2 : 0;
  }
  if (sub === 'config') return guardarConfig(args.slice(1));
  if (sub === 'instalar') return instalarWindows(args.slice(1));
  if (sub === 'desinstalar') return desinstalarWindows(args.slice(1));

  const modo = sub === 'verificar' || sub === 'mostrar' ? sub : 'ejecutar';
  const op = parsear(modo === 'ejecutar' ? args : args.slice(1));
  if (op.resto.length > 0) throw new Error(`opción desconocida: ${op.resto.join(' ')}\n\n${AYUDA}`);
  if (modo === 'ejecutar' && op.comando.length === 0) throw new Error(`falta el comando después de --\n\n${AYUDA}`);

  // srt-win convierte una ruta de deny que no existe en un archivo vacío del host.
  // Sólo en Windows creamos antes las dos carpetas de estado que el agente nunca debe
  // crear: el proyecto `.remand/` y la bóveda. Si hay un archivo, fail-closed.
  if (process.platform === 'win32') {
    const environmentEstado = hookEnvironment();
    const proyectoEstado = op.proyecto ?? raizProyecto(process.cwd());
    const dirBovedaEstado = reglasBoveda.dirBoveda({ homeDir: environmentEstado.homeDir, env: process.env });
    for (const carpeta of [path.join(proyectoEstado, '.remand'), dirBovedaEstado]) {
      try {
        const st = fs.lstatSync(carpeta);
        if (!st.isDirectory()) throw new Error(`${carpeta} existe pero no es una carpeta; quitándolo o moviéndolo, 'remand sandbox' puede seguir`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        fs.mkdirSync(carpeta, { recursive: true, mode: 0o700 });
      }
    }
  }

  let sinRespaldos = false;
  const raizSesion = process.cwd();
  if (modo === 'ejecutar') {
    // El hook de adentro es un cliente del broker de Remand: la auditoría y los
    // respaldos los escribe el proceso de afuera. Se prepara el layout en el host;
    // dentro `~/.remand` queda de sólo lectura, audit/ incluido.
    try {
      const environment = hookEnvironment();
      prepareAuditLayout(environment);
      getInstallationId(environment);
      // Sin política en el equipo, el hook de adentro leería ~/.remand/policies.json de
      // una carpeta que dentro del sandbox es memoria temporal: el agente podría crear ahí
      // una política floja. Con la política local creada (igual a la de fábrica), queda
      // montada de sólo lectura.
      if (!environment.strict && !fs.existsSync(environment.policyPath)) {
        const r = initPolicy(environment);
        if (r.created) process.stderr.write(`remand sandbox: se creó la política local de fábrica en ${r.path}\n`);
      }
      sinRespaldos = cargarConfig(environment).config.remand === 'solo-lectura';
    } catch (error) {
      process.stderr.write(`remand sandbox: aviso: no se pudo preparar la auditoría del hook (${error instanceof Error ? error.message : String(error)})\n`);
    }
  }
  const broker = modo === 'ejecutar'
    ? await iniciarBrokerRemand({
        js: rutaBinHook(),
        entorno: process.env,
        cwd: raizSesion,
        sinRespaldos,
        resolverValor: (pedido) => resolverValorBoveda(pedido, raizSesion),
      })
    : undefined;
  const tmpSesion = crearTmpSesion();
  const preparadas: CarpetasPreparadas = { creadas: [], temporales: [] };
  try {
    const politica = armar(op, tmpSesion, modo === 'ejecutar' ? preparadas : undefined, broker);
    if (broker) broker.hostsSesion = politica.resumen.hosts;
    for (const a of politica.avisos) process.stderr.write(`remand sandbox: aviso: ${a}\n`);
    // Diagnóstico de CI: la allowlist y los hosts exactos de la sesión, sin valores.
    if (process.env.REMAND_SANDBOX_DEBUG) {
      process.stderr.write(`remand sandbox: debug hosts=${JSON.stringify(politica.resumen.hosts)}\n`);
    }

    if (modo === 'mostrar') {
      process.stdout.write(`${JSON.stringify({ resumen: politica.resumen, entornoQuitado: politica.entornoQuitado, srt: politica.srt }, null, 2)}\n`);
      return 0;
    }
    if (modo === 'verificar') {
      const d = await diagnosticar(politica);
      for (const a of d.avisos) process.stdout.write(`aviso: ${a}\n`);
      if (d.ok) process.stdout.write(`sandbox OK (${d.plataforma})\n`);
      else process.stdout.write(`sandbox NO disponible (${d.plataforma}):\n- ${d.errores.join('\n- ')}\n`);
      return d.ok ? 0 : 1;
    }

    if (politica.entornoQuitado.length > 0) {
      process.stderr.write(`remand sandbox: variables de entorno que no pasan al agente: ${politica.entornoQuitado.join(', ')}\n`);
    }
    return await ejecutarEnSandbox(op.comando, politica, { cwd: process.cwd(), js: rutaBinHook() });
  } finally {
    limpiarTemporales(preparadas.temporales);
    fs.rmSync(tmpSesion, { recursive: true, force: true });
    await broker?.cerrar();
  }
}

/**
 * Windows nativo: una instalación por máquina crea el usuario `srt-sandbox` y los
 * filtros WFP con un aviso de UAC. No hay fallback silencioso: si falla o se
 * cancela, `remand sandbox` sigue negándose a correr al agente.
 */
async function instalarWindows(args: string[]): Promise<number> {
  if (process.platform !== 'win32') throw new Error('remand sandbox instalar sólo aplica a Windows nativo; en Linux/macOS el sandbox ya funciona, y en WSL1 no hay sandbox que montar');
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write('remand sandbox instalar [--sin-perfil]\nInstala una vez por máquina el sandbox nativo de Windows (pide UAC).\n\n  --sin-perfil  no abre lectura de tu perfil a los comandos del sandbox (más privado; puede requerir archivos.escribir/leer en la política)\n');
    return 0;
  }
  const modulo = await import('@anthropic-ai/sandbox-runtime');
  const environment = hookEnvironment();
  const excluir = [reglasBoveda.dirBoveda({ homeDir: environment.homeDir, env: process.env })];
  if (process.env.REMAND_BOVEDA_LLAVE) excluir.push(path.resolve(process.env.REMAND_BOVEDA_LLAVE));
  const resultado = await modulo.installWindowsSandboxAsync({
    srtWin: modulo.resolveSrtWin({ path: rutaBinarioPlataforma('win32', process.arch) }),
    skipProfileGrant: args.includes('--sin-perfil'),
    profileExclude: excluir,
    onProfileGrantStart: (aviso) => process.stderr.write(`remand sandbox: ${aviso}\n`),
    onProfileGrantProgress: (linea) => process.stderr.write(`remand sandbox: ${linea}\n`),
  });
  if (resultado.cancelled) {
    process.stderr.write('remand sandbox: instalación cancelada (se cerró el aviso de UAC); el sandbox sigue desactivado.\n');
    return 1;
  }
  process.stdout.write('remand sandbox: instalado para Windows nativo (usuario srt-sandbox y filtros de red WFP).\n');
  if (resultado.profileGrant?.applied) process.stdout.write('remand sandbox: lectura del perfil permitida a las herramientas necesarias; la bóveda quedó excluida.\n');
  else if (resultado.profileGrant) process.stdout.write(`remand sandbox: el perfil quedó sin la lectura común (${resultado.profileGrant.reason}).\n`);
  return 0;
}

async function desinstalarWindows(args: string[]): Promise<number> {
  if (process.platform !== 'win32') throw new Error('remand sandbox desinstalar sólo aplica a Windows nativo');
  if (args.some((a) => a !== '--todo')) throw new Error(`opción desconocida: ${args.join(' ')}`);
  const modulo = await import('@anthropic-ai/sandbox-runtime');
  const resultado = modulo.uninstallWindowsSandbox({ srtWin: modulo.resolveSrtWin({ path: rutaBinarioPlataforma('win32', process.arch) }) });
  if (resultado.cancelled) {
    process.stderr.write('remand sandbox: desinstalación cancelada (se cerró el aviso de UAC).\n');
    return 1;
  }
  process.stdout.write('remand sandbox: usuario srt-sandbox y filtros WFP eliminados.\n');
  return 0;
}

/** Guarda la sección `sandbox` en la política local (v1) y recalcula su hash. */
function guardarConfig(args: string[]): number {
  const archivo = args[0];
  if (!archivo) throw new Error('uso: remand sandbox config <archivo.json>');
  const crudo = JSON.parse(fs.readFileSync(archivo, 'utf8')) as unknown;
  const lectura = leerConfigSandbox(crudo);
  if (lectura.errores.length > 0) throw new Error(`configuración inválida:\n- ${lectura.errores.join('\n- ')}`);
  const environment = hookEnvironment();
  if (environment.strict) throw new Error('en modo estricto la política viene firmada desde la plataforma; la sección sandbox se cambia allá');
  const cargada = loadHookPolicy(environment);
  let base: PolicySnapshotV1;
  if (cargada.snapshot) {
    if (cargada.snapshot.schema !== 'remand.policy.v1') throw new Error('la política es v2 (firmada); la sección sandbox se cambia en la plataforma');
    base = cargada.snapshot;
  } else if (cargada.reason === 'policy snapshot not found') {
    base = createPolicy() as PolicySnapshotV1;
  } else {
    throw new Error(`la política actual no es válida (${cargada.reason}); arreglala o recreala con 'remand policy init --force'`);
  }
  const { hash: _hash, ...documento } = base as PolicySnapshotV1 & { sandbox?: unknown };
  const nueva = finalizePolicy({ ...documento, sandbox: crudo } as unknown as Omit<PolicySnapshotV1, 'hash'>);
  writePolicy(environment.policyPath, nueva);
  process.stdout.write(`sección sandbox guardada en ${environment.policyPath}\nhash=${nueva.hash}\n`);
  return 0;
}
