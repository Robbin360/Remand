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
import { finalizePolicy, type PolicySnapshotV1 } from '@remand/motor/policy-engine';
import { raizProyecto } from '@remand/deshacer';
import { getInstallationId, prepareAuditLayout } from '@remand/hook-claude/audit';
import { hookEnvironment, type HookEnvironment } from '@remand/hook-claude/env';
import { createPolicy, initPolicy, loadHookPolicy, writePolicy } from '@remand/hook-claude/policy-store';
import {
  crearTmpSesion,
  detectarAgente,
  diagnosticar,
  ejecutarEnSandbox,
  generarPolitica,
  leerConfigSandbox,
  limpiarTemporales,
  prepararAlmacenRemand,
  prepararCarpetasAgente,
  type CarpetasPreparadas,
  validarHost,
  type Agente,
  type ConfigSandbox,
  type PoliticaSandbox,
} from '@remand/sandbox';

const AYUDA = `remand sandbox: corre un agente debajo de un sandbox del sistema operativo (capa 2).

Uso:
  remand sandbox [opciones] -- <comando> [args...]   p. ej. remand sandbox -- claude
  remand sandbox verificar [opciones]                ¿se puede armar el sandbox acá?
  remand sandbox mostrar [opciones] [-- <comando>]   muestra la política generada, no ejecuta nada
  remand sandbox config <archivo.json>               guarda la sección "sandbox" en la política local

Opciones:
  --agente claude|opencode|generico   perfil (por defecto se adivina por el comando)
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
      if (v !== 'claude' && v !== 'opencode' && v !== 'generico') throw new Error(`--agente debe ser claude, opencode o generico`);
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
  if (comando.includes('/')) return path.resolve(comando);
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

function armar(op: Opciones, tmpSesion: string, preparadas?: CarpetasPreparadas): PoliticaSandbox {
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
    remandHome: environment.reinsHome,
    rutasProtegidas: protegidas,
    rutasInstalacion: rutasInstalacion(),
    binarioAgente: op.comando[0] ? binarioDe(op.comando[0], process.env) : undefined,
    entorno: process.env,
    hostsExtra: op.hosts,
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

export async function correrSandbox(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === 'help' || sub === '--help' || sub === '-h' || args.length === 0) {
    process.stdout.write(AYUDA);
    return args.length === 0 ? 2 : 0;
  }
  if (sub === 'config') return guardarConfig(args.slice(1));

  const modo = sub === 'verificar' || sub === 'mostrar' ? sub : 'ejecutar';
  const op = parsear(modo === 'ejecutar' ? args : args.slice(1));
  if (op.resto.length > 0) throw new Error(`opción desconocida: ${op.resto.join(' ')}\n\n${AYUDA}`);
  if (modo === 'ejecutar' && op.comando.length === 0) throw new Error(`falta el comando después de --\n\n${AYUDA}`);

  if (modo === 'ejecutar') {
    // El hook (capa 1) corre dentro del sandbox: su auditoría tiene que existir ANTES de
    // generar la política, porque adentro `~/.remand` es de sólo lectura salvo `audit/`,
    // y una carpeta que no existe al generar no se puede montar escribible.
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
    } catch (error) {
      process.stderr.write(`remand sandbox: aviso: no se pudo preparar la auditoría del hook (${error instanceof Error ? error.message : String(error)})\n`);
    }
  }
  const tmpSesion = crearTmpSesion();
  const preparadas: CarpetasPreparadas = { creadas: [], temporales: [] };
  try {
    const politica = armar(op, tmpSesion, modo === 'ejecutar' ? preparadas : undefined);
    for (const a of politica.avisos) process.stderr.write(`remand sandbox: aviso: ${a}\n`);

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
    return await ejecutarEnSandbox(op.comando, politica, { cwd: process.cwd() });
  } finally {
    limpiarTemporales(preparadas.temporales);
    fs.rmSync(tmpSesion, { recursive: true, force: true });
  }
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
    if (cargada.snapshot.schema !== 'reins.policy.v1') throw new Error('la política es v2 (firmada); la sección sandbox se cambia en la plataforma');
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
