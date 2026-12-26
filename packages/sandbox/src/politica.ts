/**
 * Traduce la configuración de Remand (sección `sandbox` de la política + perfil del
 * agente + `workspace.protectedPaths`) a la configuración de
 * `@anthropic-ai/sandbox-runtime` (srt), más el entorno con el que se lanza el agente.
 *
 * Es una función pura sobre el disco: lee qué existe (para no pedirle a bubblewrap que
 * monte rutas inexistentes y para encontrar `.env*` y el git real de un worktree), pero
 * no escribe nada. Así se puede probar sin sandbox.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { red as redMotor, secretos } from '@remand/motor';
import type { Agente, ConfigSandbox } from './config.js';
import {
  CACHES_HOGAR,
  CONFIG_OTROS_AGENTES_PROYECTO,
  ENTORNO_PELIGROSO,
  ENTORNO_PERMITIDO,
  ENV_SIEMPRE,
  PREFIJOS_PERMITIDOS,
  HERRAMIENTAS_HOGAR,
  HOSTS_REGISTROS,
  PATRON_SECRETO,
  SECRETOS_HOGAR,
  perfilAgente,
} from './perfiles.js';

export interface EntradaPolitica {
  /** Raíz del proyecto (se resuelve con realpath). */
  proyecto: string;
  home: string;
  agente: Agente;
  config: ConfigSandbox;
  /** Directorio temporal propio de esta sesión (escribible; TMPDIR apunta acá). */
  tmpSesion: string;
  /** `~/.remand` (o REMAND_HOME): se lee (política), sólo `audit/` se escribe. */
  remandHome: string;
  /** `workspace.protectedPaths` de la política del hook. */
  rutasProtegidas?: string[];
  /** Carpetas donde está instalado Remand (y srt): si caen dentro de algo escribible, se protegen. */
  rutasInstalacion?: string[];
  /** Ruta real del ejecutable del agente, para dejarla leer si vive dentro de `$HOME`. */
  binarioAgente?: string;
  /** Entorno del proceso que lanza (se filtra). */
  entorno: NodeJS.ProcessEnv;
  /** Hosts extra pedidos en la línea de comandos (`--permitir-host`). */
  hostsExtra?: string[];
  /** Proceso de Remand fuera del sandbox (hook, auditoría y respaldos en el host). */
  broker?: { url: string; token: string };
  plataforma?: NodeJS.Platform;
}

export interface PoliticaSandbox {
  srt: SandboxRuntimeConfig;
  /** Entorno con el que se lanza el agente (ya filtrado, con TMPDIR de la sesión). */
  entorno: Record<string, string>;
  /** Nombres de variables que se quitaron (nunca sus valores). */
  entornoQuitado: string[];
  /** Resumen legible (para `--mostrar` y para los tests). */
  resumen: {
    proyecto: string;
    agente: Agente;
    escribir: string[];
    noEscribir: string[];
    noLeer: string[];
    leer: string[];
    hosts: string[];
    gitDirs: string[];
    /** Modo de `.remand/`: `escritura` (A, fábrica) o `solo-lectura` (B). */
    remand: ConfigSandbox['remand'];
  };
  avisos: string[];
  /**
   * Rutas (relativas al proyecto) que bubblewrap va a crear vacías mientras dure la
   * sesión para tapar algo protegido que no existe (`.bashrc`, `.env.local`...). Se le
   * dicen a git para que el agente no las vea como archivos nuevos ni las commitee.
   */
  gitExcluir: string[];
}

/** Archivos y carpetas que srt protege siempre en la raíz de cada carpeta escribible. */
const OBLIGATORIOS_SRT = ['.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json', '.vscode', '.idea', '.claude/commands', '.claude/agents'];

/**
 * Rutas protegidas de fábrica que, por ahora, sólo aplica el hook y no el sandbox (ver
 * `generarPolitica`). Pendiente: medir Claude Code real dentro del sandbox sin escribir
 * `~/.claude.json` antes de decidir si el sandbox también lo cierra.
 */
const PROTEGIDAS_SOLO_HOOK: readonly string[] = ['~/.claude.json'];

export function generarPolitica(e: EntradaPolitica): PoliticaSandbox {
  const avisos: string[] = [];
  const cfg = e.config;
  const perfil = perfilAgente(e.agente);
  const home = real(e.home);
  const proyecto = real(e.proyecto);
  const tmpSesion = real(e.tmpSesion);
  const remandHome = real(e.remandHome);
  const enHogar = (rel: string) => path.join(home, rel);
  const enProyecto = (rel: string) => path.join(proyecto, rel);
  const resolver = (ruta: string) => resolverRuta(ruta, home, proyecto);

  if (proyecto === home || proyecto === path.parse(proyecto).root) {
    throw new Error(`la raíz del proyecto no puede ser ${proyecto}: el sandbox dejaría escribir todo $HOME o todo el disco`);
  }

  // ---- git: el repo real (en un worktree `.git` es un archivo que apunta afuera)
  const git = gitDirs(proyecto);

  // ---- escritura
  const escribir = unicos([
    proyecto,
    tmpSesion,
    ...(cfg.git === 'escritura' ? git.dirs.filter((d) => !dentroDe(d, proyecto)) : []),
    ...perfil.escribirHogar.map(enHogar).filter(existe),
    ...CACHES_HOGAR.map(enHogar).filter(existe),
    ...cfg.archivos.escribir.map(resolver).filter((r) => {
      if (existe(r)) return true;
      avisos.push(`archivos.escribir: ${r} no existe; se ignora`);
      return false;
    }),
  ]);
  for (const r of escribir) {
    if (r === home || r === path.parse(r).root) throw new Error(`no se puede permitir escribir en ${r}`);
  }

  // ---- nunca escribir (gana sobre escribir)
  const noEscribir: string[] = [];
  // `.remand/` del proyecto: SIEMPRE de sólo lectura para el agente. Con A (`escritura`,
  // fábrica) el broker de Remand guarda los respaldos DESDE EL HOST; con B no se hacen.
  // El agente ya no necesita escribir snapshots ni refs para poder deshacer.
  noEscribir.push(enProyecto('.remand'));
  const envs = archivosEnv(proyecto);
  noEscribir.push(...envs, ...ENV_SIEMPRE.map(enProyecto));
  // Config de agentes en el proyecto: la de TODOS los agentes conocidos, aunque no exista.
  // La del agente actual, para que no pueda crearla (`disableAllHooks`, un plugin propio);
  // la de los otros, para que no deje preparada una config floja que otro agente cargaría
  // después fuera del sandbox.
  for (const agente of ['claude', 'opencode', 'codex'] as const) {
    noEscribir.push(...perfilAgente(agente).noEscribirProyecto.map((r) => protegerRuta(enProyecto(r), r)));
  }
  noEscribir.push(...CONFIG_OTROS_AGENTES_PROYECTO.map(enProyecto));
  for (const agente of ['claude', 'opencode', 'codex'] as const) {
    const propio = agente === e.agente;
    for (const r of perfilAgente(agente).noEscribirHogar) {
      const ruta = enHogar(r);
      if (propio || existe(ruta)) noEscribir.push(protegerRuta(ruta, r));
    }
  }
  noEscribir.push(enProyecto('.mcp.json'));
  // git
  if (cfg.git === 'solo-lectura') {
    noEscribir.push(...git.dirs);
    if (git.esArchivo) noEscribir.push(enProyecto('.git'));
  } else {
    for (const d of git.comunes) {
      noEscribir.push(path.join(d, 'hooks'), path.join(d, 'config'), path.join(d, 'info'));
      // Los respaldos de deshacer los escribe el broker fuera del sandbox, en A y en B.
      noEscribir.push(path.join(d, 'refs', 'remand'));
    }
    for (const d of git.dirs) noEscribir.push(path.join(d, 'config.worktree'));
  }
  // la política del hook
  for (const ruta of e.rutasProtegidas ?? []) {
    // `~/.claude.json` entró en las rutas protegidas de fábrica para que el HOOK bloquee
    // que el agente lo escriba (también con la ruta calculada). En el sandbox el perfil de
    // Claude Code lo deja escribible porque Claude Code guarda ahí su propio estado; si
    // quitarlo lo rompe no está medido todavía. Hasta medirlo, la entrada de fábrica no
    // cambia el sandbox: sigue como estaba (escribible para el perfil que lo declara).
    if (PROTEGIDAS_SOLO_HOOK.includes(ruta) && perfil.escribirHogar.some((h) => enHogar(h) === resolver(ruta))) continue;
    noEscribir.push(resolver(ruta));
  }
  // la instalación de Remand y de srt, si quedó dentro de algo escribible
  for (const ruta of e.rutasInstalacion ?? []) {
    const r = real(ruta);
    if (escribir.some((w) => dentroDe(r, w))) {
      noEscribir.push(r);
      avisos.push(`Remand está instalado dentro de una carpeta escribible (${r}); se protege, pero conviene instalarlo fuera del proyecto`);
    }
  }
  noEscribir.push(...cfg.archivos.noEscribir.map(resolver));

  // ---- lectura
  const noLeer: string[] = [];
  const leer: string[] = [];
  if (cfg.hogar === 'oculto') {
    noLeer.push(home);
    leer.push(
      ...[
        ...HERRAMIENTAS_HOGAR.map(enHogar),
        ...perfil.leerHogar.map(enHogar),
        remandHome,
        ...cfg.archivos.leer.map(resolver),
      ].filter(existe),
    );
    // lo que se escribe también se tiene que poder leer
    leer.push(...escribir.filter((r) => dentroDe(r, home)));
    if (e.binarioAgente) {
      const bin = real(e.binarioAgente);
      // El ejecutable que la persona lanzó necesita poder leerse. Si vive en $HOME se
      // abre la raíz de su gestor (`.nvm`, `.local`, ...); si está fuera (Node de CI,
      // Program Files), se abre sólo su carpeta exacta.
      if (dentroDe(bin, home)) {
        // Si la raíz del gestor contiene una tienda de credenciales (`.cargo`...), en
        // Windows no se puede abrir entera (srt-win la excluye): se abre la carpeta
        // exacta del ejecutable, que no contiene nada negado.
        const raiz = raizInstalacionBinario(bin, home);
        const conCredencial = SECRETOS_HOGAR.map(enHogar).some((s) => s !== raiz && dentroDe(s, raiz));
        leer.push(conCredencial ? path.dirname(bin) : raiz);
      } else {
        const dir = path.dirname(bin);
        // Las rutas del sistema ya son legibles; pedir ACL sobre System32 falla.
        if (!esRutaSistema(dir)) leer.push(dir);
      }
    }
    for (const ruta of e.rutasInstalacion ?? []) {
      const r = real(ruta);
      if (dentroDe(r, home)) leer.push(r);
    }
  }
  // Windows: el perfil de srt-win excluye de lectura las tiendas de credenciales SIN
  // mirar si existen; una allowRead que las contenga rechaza la sesión entera. Se
  // descarta la raíz padre que contenga una de ellas (los hijos seguros, como
  // `.cargo/bin`, ya están enumerados aparte). Los tokens propios de Remand no son
  // tiendas de credenciales del perfil: `~/.remand` sigue siendo legible.
  if ((e.plataforma ?? process.platform) === 'win32') {
    const tiendas = SECRETOS_HOGAR.map(enHogar).filter((s) => !s.startsWith(remandHome + path.sep));
    for (let i = leer.length - 1; i >= 0; i--) {
      const r = leer[i]!;
      if (tiendas.some((s) => r === s || dentroDe(s, r))) {
        leer.splice(i, 1);
        avisos.push(`hogar oculto: ${r} contiene una credencial conocida y no se abre entero en Windows`);
      }
    }
  }
  noLeer.push(...SECRETOS_HOGAR.map(enHogar).filter(existe));
  if (cfg.env === 'oculto') noLeer.push(...envs);
  noLeer.push(...cfg.archivos.noLeer.map(resolver));
  if (!e.entorno.REMAND_API_URL) noLeer.push(...['installation-token'].map((f) => path.join(remandHome, f)).filter(existe));
  // La bóveda (capa 3): ni la carpeta ni su llave se leen adentro. Con la llave y el
  // archivo cifrado el agente podría descifrar todo; `remand run` se usa fuera del sandbox.
  const [bovedaDir, ...llaves] = rutasBoveda(remandHome, e.entorno);
  noLeer.push(bovedaDir);
  noEscribir.push(bovedaDir);
  // Una llave inexistente no se pide: srt-win la crearía como archivo vacío en el
  // host. La carpeta de la bóveda sí se crea antes de armar el sandbox (ver CLI).
  for (const llave of llaves) {
    if (existe(llave)) {
      noLeer.push(llave);
      noEscribir.push(llave);
    }
  }

  // Una lectura permitida que contiene algo negado (`~/.remand` y `~/.remand/boveda`) se
  // reemplaza por sus hijos sin lo negado: así lo negado no depende del orden de montaje.
  const negadosFinos = unicos(noLeer).filter((n) => n !== home && n !== path.parse(n).root && !escribir.some((w) => dentroDe(w, n)));
  // En macOS (Seatbelt) leer y escribir son permisos distintos: un write root
  // dentro de una zona con denyRead (el proyecto dentro de ~) necesita allowRead
  // explícito o getcwd() y las lecturas del proyecto fallan con EPERM. En Linux
  // el bind rw ya lo expone; incluirlo es redundante pero inocuo.
  const lecturas = unicos([
    ...expandirLecturas(expandirLecturas(unicos(leer), negadosFinos), escribir),
    ...escribir.filter((r) => noLeer.some((n) => dentroDe(r, n))),
  ]);
  // Windows: el proyecto es el espacio de trabajo del agente. La allowWrite ya le da
  // lectura, pero PowerShell dentro del sandbox ha rechazado el cwd apoyándose sólo en
  // eso; la lectura explícita (con lo negado aparte, igual que el resto) lo evita. En
  // Linux/macOS el bind rw ya expone el proyecto y no hace falta.
  if ((e.plataforma ?? process.platform) === 'win32') {
    lecturas.push(...expandirLecturas([proyecto], negadosFinos));
  }

  // ---- red
  const hosts = unicos([
    ...(cfg.red.porDefecto ? [...perfil.hosts, ...HOSTS_REGISTROS] : []),
    ...hostsDeEntorno(e.entorno, perfil.prefijosEntorno, avisos),
    ...cfg.red.permitir,
    ...redMotor.hostsDeProyecto(cfg.red.proyectos, proyecto, home),
    ...(e.hostsExtra ?? []),
    // El broker local se alcanza por el proxy de srt (IP literal explícita, no por DNS).
    ...(e.broker ? [new URL(e.broker.url).host] : []),
  ]).filter((h) => !cfg.red.denegar.includes(h));

  // ---- entorno
  const { entorno, quitado } = filtrarEntorno(e.entorno, e.agente, cfg);
  entorno.TMPDIR = tmpSesion;
  entorno.TMP = tmpSesion;
  entorno.TEMP = tmpSesion;
  entorno.CLAUDE_CODE_TMPDIR = tmpSesion;
  entorno.REMAND_SANDBOX = '1';
  if (e.broker) {
    entorno.REMAND_BROKER_URL = e.broker.url;
    entorno.REMAND_BROKER_TOKEN = e.broker.token;
  }

  const srt: SandboxRuntimeConfig = {
    network: {
      allowedDomains: hosts,
      deniedDomains: unicos(cfg.red.denegar),
      // Lista determinista: ni una lista por comando ni un callback pueden ampliarla.
      // Dentro del sandbox nadie puede contestar un "ask" de red: lo que no está, se niega.
      strictAllowlist: true,
    },
    filesystem: {
      denyRead: unicos(noLeer),
      allowRead: lecturas,
      allowWrite: escribir,
      denyWrite: unicos(noEscribir),
    },
  } as SandboxRuntimeConfig;
  if (e.entorno.REMAND_BWRAP) (srt as Record<string, unknown>).bwrapPath = e.entorno.REMAND_BWRAP;
  if (e.entorno.REMAND_SOCAT) (srt as Record<string, unknown>).socatPath = e.entorno.REMAND_SOCAT;

  const gitExcluir = unicos(
    [...OBLIGATORIOS_SRT.map(enProyecto), ...noEscribir.filter((r) => dentroDe(r, proyecto))]
      .map((r) => primerFaltante(r, proyecto))
      .filter((r): r is string => r !== null)
      .map((r) => path.relative(proyecto, r))
      .filter((r) => r !== '' && r !== '.git' && !r.startsWith(`.git${path.sep}`)),
  ).sort();

  return {
    srt,
    entorno,
    gitExcluir,
    entornoQuitado: quitado,
    resumen: {
      proyecto,
      agente: e.agente,
      escribir,
      noEscribir: unicos(noEscribir),
      noLeer: unicos(noLeer),
      leer: lecturas,
      hosts,
      gitDirs: git.dirs,
      remand: cfg.remand,
    },
    avisos,
  };
}

// ---------------------------------------------------------------------------

/**
 * Crea (en el equipo, antes de armar el sandbox) las carpetas que el agente necesita
 * escribir en su primer arranque, y los archivos de config mínimos (`{}`) que el agente
 * rechazaría si quedaran tapados con /dev/null. Sólo si faltan. Devuelve lo que creó. No se llama con `mostrar` ni `verificar`.
 */
/** Carpeta de la bóveda y su llave (si vive en otro lado), como las calcula el motor. */
export function rutasBoveda(remandHome: string, entorno: NodeJS.ProcessEnv): string[] {
  const rutas = [entorno.REMAND_BOVEDA_DIR ? path.resolve(entorno.REMAND_BOVEDA_DIR) : path.join(remandHome, 'boveda')];
  if (entorno.REMAND_BOVEDA_LLAVE) rutas.push(path.resolve(entorno.REMAND_BOVEDA_LLAVE));
  return rutas.map(real);
}

/** Contenido del `.gitignore` de `.remand/` (el mismo que escribe @remand/deshacer). */
export const GITIGNORE_REMAND = '# Respaldos locales de Remand (deshacer). No se suben.\n*\n';
/** Carpeta que el broker de Remand usa para los respaldos (sólo lectura para el agente). */
export const ESCRIBIBLE_REMAND_A = 'snapshots';

/**
 * Con A, crea (en el equipo, antes de armar el sandbox) `.remand/snapshots/` y el
 * `.gitignore` de `.remand/`, para que adentro el `.gitignore` pueda quedar de sólo
 * lectura y los respaldos nunca aparezcan en `git status`. Sólo si faltan; devuelve lo creado.
 */
export function prepararAlmacenRemand(proyecto: string): string[] {
  const creadas: string[] = [];
  const base = path.join(proyecto, '.remand');
  const snapshots = path.join(base, ESCRIBIBLE_REMAND_A);
  if (!existe(base)) creadas.push(base);
  if (!existe(snapshots)) {
    fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
    if (!creadas.includes(base)) creadas.push(snapshots);
  }
  const ignorar = path.join(base, '.gitignore');
  if (!existe(ignorar)) {
    fs.writeFileSync(ignorar, GITIGNORE_REMAND, { flag: 'wx' });
    if (!creadas.includes(base)) creadas.push(ignorar);
  }
  return creadas;
}

export interface CarpetasPreparadas {
  /** Todo lo que se creó (para avisar). */
  creadas: string[];
  /** Archivos del proyecto creados sólo para esta sesión: `limpiarTemporales` los borra. */
  temporales: Array<{ ruta: string; contenido: string }>;
}

export function prepararCarpetasAgente(agente: Agente, home: string, proyecto: string): CarpetasPreparadas {
  const perfil = perfilAgente(agente);
  const creadas: string[] = [];
  const temporales: CarpetasPreparadas['temporales'] = [];
  const crear = (base: string, rel: string) => {
    const ruta = path.join(base, rel);
    if (!dentroDe(ruta, base) || ruta === base || existe(ruta)) return;
    fs.mkdirSync(ruta, { recursive: true, mode: 0o700 });
    creadas.push(ruta);
  };
  const crearArchivo = (base: string, rel: string, contenido: string): string | null => {
    const ruta = path.join(base, rel);
    if (!dentroDe(ruta, base) || existe(ruta) || !existe(path.dirname(ruta))) return null;
    fs.writeFileSync(ruta, contenido, { flag: 'wx', mode: 0o600 });
    creadas.push(ruta);
    return ruta;
  };
  const enHogar = real(proyecto) !== real(home);
  for (const rel of perfil.crearHogar) crear(home, rel);
  for (const [rel, contenido] of Object.entries(perfil.crearArchivosHogar)) crearArchivo(home, rel, contenido);
  if (enHogar) {
    for (const rel of perfil.crearProyecto) crear(proyecto, rel);
    for (const [rel, contenido] of Object.entries(perfil.crearArchivosProyecto)) {
      const ruta = crearArchivo(proyecto, rel, contenido);
      if (ruta) temporales.push({ ruta, contenido });
    }
  }
  return { creadas, temporales };
}

/** Borra los archivos temporales de la sesión si nadie los cambió. */
export function limpiarTemporales(temporales: CarpetasPreparadas['temporales']): void {
  for (const t of temporales) {
    try {
      if (fs.readFileSync(t.ruta, 'utf8') === t.contenido) fs.unlinkSync(t.ruta);
    } catch {
      /* ya no está */
    }
  }
}

export function filtrarEntorno(
  origen: NodeJS.ProcessEnv,
  agente: Agente,
  cfg: Pick<ConfigSandbox, 'entorno' | 'entornoPermitir'>,
): { entorno: Record<string, string>; quitado: string[] } {
  const perfil = perfilAgente(agente);
  const entorno: Record<string, string> = {};
  const quitado: string[] = [];
  for (const [nombre, valor] of Object.entries(origen)) {
    if (valor === undefined) continue;
    if (cfg.entorno === 'heredar') {
      entorno[nombre] = valor;
      continue;
    }
    const mayus = nombre.toUpperCase();
    const delAgente = perfil.entorno.includes(nombre) || perfil.prefijosEntorno.some((p) => nombre.startsWith(p));
    const permitida = cfg.entornoPermitir.includes(nombre);
    if (delAgente || permitida) {
      entorno[nombre] = valor;
      continue;
    }
    const enLista = ENTORNO_PERMITIDO.has(mayus) || PREFIJOS_PERMITIDOS.some((p) => mayus.startsWith(p));
    const peligrosa = PATRON_SECRETO.test(nombre) || ENTORNO_PELIGROSO.has(nombre) || /^AWS_|^AZURE_|^GCP_|^GITHUB_|^GH_|^GITLAB_|^NPM_TOKEN|^DOCKER_/i.test(nombre);
    if (!enLista || peligrosa || valorPareceSecreto(nombre, valor)) {
      quitado.push(nombre);
      continue;
    }
    entorno[nombre] = valor;
  }
  return { entorno, quitado: quitado.sort() };
}

/**
 * ¿El valor parece una credencial? Reglas de gitleaks (las mismas del motor) sobre
 * `NOMBRE=valor` (así las reglas genéricas ven la palabra clave) y sobre el valor solo.
 * Un `http://usuario:clave@host` también cuenta.
 */
export function valorPareceSecreto(nombre: string, valor: string): boolean {
  if (valor.length < 8) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(valor)) return true;
  const opciones = { maxCaracteres: 16 * 1024, presupuestoMs: 50, maxHallazgos: 1 };
  if (secretos.detectarSecretos(`${nombre}=${valor}`, opciones).hallazgos.length > 0) return true;
  return secretos.detectarSecretos(valor, opciones).hallazgos.length > 0;
}

/** Si el agente habla con su modelo por una URL propia (`ANTHROPIC_BASE_URL=https://openrouter.ai/api`), ese host se permite. */
function hostsDeEntorno(entorno: NodeJS.ProcessEnv, prefijos: string[], avisos: string[]): string[] {
  const hosts: string[] = [];
  for (const [nombre, valor] of Object.entries(entorno)) {
    if (!valor || !/_BASE_URL$|^REMAND_API_URL$/.test(nombre)) continue;
    if (nombre !== 'REMAND_API_URL' && !prefijos.some((p) => nombre.startsWith(p)) && !/^(OPENAI|OPENROUTER|ANTHROPIC)_/.test(nombre)) continue;
    try {
      const url = new URL(valor);
      if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
        avisos.push(`${nombre} apunta a ${url.hostname}: dentro del sandbox no hay acceso al localhost del equipo`);
        continue;
      }
      hosts.push(url.hostname);
    } catch {
      avisos.push(`${nombre} no es una URL válida; no se agrega a la red permitida`);
    }
  }
  return hosts;
}

interface GitInfo {
  /** Directorios git reales del proyecto (en un worktree: el del worktree y el común). */
  dirs: string[];
  /** Los directorios "comunes" (donde viven hooks, config y refs). */
  comunes: string[];
  esArchivo: boolean;
}

export function gitDirs(proyecto: string): GitInfo {
  const punto = path.join(proyecto, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(punto);
  } catch {
    return { dirs: [], comunes: [], esArchivo: false };
  }
  if (st.isDirectory()) return { dirs: [punto], comunes: [punto], esArchivo: false };
  if (!st.isFile()) return { dirs: [], comunes: [], esArchivo: false };
  const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(punto, 'utf8'));
  if (!m) return { dirs: [], comunes: [], esArchivo: true };
  const gitdir = real(path.resolve(proyecto, m[1]!.trim()));
  let comun = gitdir;
  try {
    const rel = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
    comun = real(path.resolve(gitdir, rel));
  } catch {
    /* submódulo: no hay commondir */
  }
  return { dirs: unicos([gitdir, comun]), comunes: [comun], esArchivo: true };
}

/** `.env` y `.env.*` del proyecto (hasta 4 niveles, sin entrar a node_modules ni .git). */
export function archivosEnv(proyecto: string, maxProfundidad = 4, maxEntradas = 20_000): string[] {
  const encontrados: string[] = [];
  let vistos = 0;
  const saltar = new Set(['node_modules', '.git', '.remand', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next']);
  const recorrer = (dir: string, nivel: number) => {
    let entradas: fs.Dirent[];
    try {
      entradas = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entradas) {
      if (++vistos > maxEntradas) return;
      const ruta = path.join(dir, ent.name);
      if (ent.name === '.env' || ent.name.startsWith('.env.')) {
        if (ent.isFile() || ent.isSymbolicLink()) encontrados.push(ruta);
        continue;
      }
      if (ent.isDirectory() && nivel < maxProfundidad && !saltar.has(ent.name)) recorrer(ruta, nivel + 1);
    }
  };
  recorrer(proyecto, 0);
  return encontrados.sort();
}

/**
 * bubblewrap monta las lecturas permitidas (sólo lectura) después de las escrituras: si
 * una carpeta de lectura contiene una de escritura (`~/.remand` y `~/.remand/audit`), la
 * tapa. Se reemplaza esa carpeta por sus hijos, sin la de escritura, hasta que ninguna
 * lectura contenga a una escritura.
 */
export function expandirLecturas(leer: string[], escribir: string[]): string[] {
  const salida: string[] = [];
  const pendientes = [...leer];
  let vueltas = 0;
  while (pendientes.length > 0 && vueltas++ < 10_000) {
    const l = pendientes.shift()!;
    if (escribir.some((w) => w === l || dentroDe(l, w))) {
      // ya es escribible (y por lo tanto legible) entera
      continue;
    }
    const contenidas = escribir.filter((w) => dentroDe(w, l) && w !== l);
    if (contenidas.length === 0) {
      salida.push(l);
      continue;
    }
    let hijos: string[] = [];
    try {
      hijos = fs.readdirSync(l).map((h) => path.join(l, h));
    } catch {
      continue;
    }
    pendientes.push(...hijos);
  }
  return unicos(salida);
}

/**
 * Cómo pedirle a srt que proteja una ruta. Si es una carpeta (`x/`) que todavía no
 * existe, se protege algo DENTRO de ella: bubblewrap tapa entonces el primer componente
 * que falta con una carpeta vacía de sólo lectura (leerla da "vacío", como si no hubiera
 * nada). Si se protegiera la carpeta misma, la taparía con /dev/null y el agente, al
 * intentar listarla, recibiría un error raro (ENOTDIR) en vez de "no existe".
 */
function protegerRuta(ruta: string, original: string): string {
  const esCarpeta = original.endsWith('/');
  const limpia = ruta.replace(/[/\\]+$/, '');
  if (esCarpeta && !existe(limpia)) return path.join(limpia, '.remand-protegido');
  return limpia;
}

/** El primer componente de `ruta` (debajo de `base`) que no existe, o null si existe toda. */
function primerFaltante(ruta: string, base: string): string | null {
  if (existe(ruta)) return null;
  let actual = ruta;
  while (true) {
    const padre = path.dirname(actual);
    if (padre === actual || !dentroDe(padre, base) || existe(padre)) return actual;
    actual = padre;
  }
}

function resolverRuta(ruta: string, home: string, proyecto: string): string {
  if (ruta === '~') return home;
  if (ruta.startsWith('~/')) return path.join(home, ruta.slice(2));
  return path.resolve(proyecto, ruta);
}

function esRutaSistema(ruta: string): boolean {
  const bases = [
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.CommonProgramFiles,
    process.env.ProgramData,
  ].filter((v): v is string => Boolean(v));
  return bases.some((base) => dentroDe(ruta, base));
}

/** Para `~/.nvm/versions/node/v22/bin/claude` deja leer `~/.nvm`, no sólo `bin/`. */
function raizInstalacionBinario(bin: string, home: string): string {
  const rel = path.relative(home, bin).split(path.sep);
  if (rel[0] === '.local' && rel.length > 2) return path.join(home, rel[0], rel[1]!);
  return path.join(home, rel[0]!);
}

function real(ruta: string): string {
  try {
    return fs.realpathSync.native(ruta);
  } catch {
    // Para una ruta que aún no existe, resolver el ancestro que sí existe.
    const padre = path.dirname(ruta);
    if (padre === ruta) return ruta;
    return path.join(real(padre), path.basename(ruta));
  }
}

function existe(ruta: string): boolean {
  try {
    fs.lstatSync(ruta);
    return true;
  } catch {
    return false;
  }
}

export function dentroDe(ruta: string, base: string): boolean {
  const rel = path.relative(base, ruta);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function unicos<T>(lista: T[]): T[] {
  return [...new Set(lista)];
}
