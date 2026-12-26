/**
 * Lista de hosts permitidos para la red de los comandos de shell.
 *
 * Un solo lugar para la lista base y para decidir si un host está permitido: la usa
 * el motor (decisión del hook) y la usa el sandbox (allowlist del proxy de srt), así
 * que las dos capas ven la misma lista.
 *
 * - Bajo `remand sandbox` (REMAND_SANDBOX=1) la red del sistema operativo niega todo
 *   lo que no está en la lista (srt con `strictAllowlist`). El hook lo dice antes
 *   (deny) para que el agente no reintente a ciegas: dentro del sandbox, aprobar no
 *   abriría la red.
 * - Fuera del sandbox no hay control de red del sistema: el hook pide aprobación
 *   (`ask`) para un host fuera de la lista (deny donde el agente no puede preguntar,
 *   como el resto de Remand).
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lista base mínima: registros de paquetes (npm, pypi) y hosting git (GitHub).
 * `registry.yarnpkg.com` es el espejo de npm que usa yarn clásico por defecto.
 * `raw.githubusercontent.com` sirve archivos de repos públicos y es de sólo lectura:
 * fuera del sandbox sólo habilita lecturas (HOSTS_SOLO_LECTURA).
 */
export const HOSTS_BASE: readonly string[] = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
];

/**
 * Hosts de la lista que sólo sirven para leer. Fuera del sandbox, un comando que
 * manda (o cuya dirección no se sabe) hacia uno de ellos se trata como host fuera de
 * la lista: permitirlos habilita lecturas y nada más. No incluye nada que acepte
 * escritura (`gist.githubusercontent.com` no está en la lista).
 */
export const HOSTS_SOLO_LECTURA: readonly string[] = ['raw.githubusercontent.com'];

/**
 * Fuera del sandbox: `preguntar` (fábrica) pide aprobación para un host fuera de la
 * lista; `registrar` lo deja pasar con constancia; `automatico` decide además por la
 * dirección del tráfico (direccion.ts): lecturas pasan con auditoría `red:lectura`,
 * envíos a hosts fuera de la lista y lo indeterminado preguntan.
 */
export const MODOS_RED_FUERA = ['preguntar', 'registrar', 'automatico'] as const;
export type ModoRedFuera = (typeof MODOS_RED_FUERA)[number];

export interface RedPermitida {
  hosts: string[];
  /** Bajo `remand sandbox`: la red del sistema niega lo que no está en `hosts`. */
  sandbox: boolean;
  /** Fuera del sandbox: `preguntar` (ask), `registrar` (allow con constancia, como antes) o `automatico` (por dirección). */
  fuera: ModoRedFuera;
  /**
   * Hosts aprendidos (`red-aprobados.json` junto a la política, `remand red aprobar`) que
   * valen en este proyecto. Sólo fuera del sandbox y fuera del modo estricto.
   */
  aprendidos?: string[];
}

/** Host sin puerto ni corchetes, en minúsculas. */
export function normalizarHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const fin = h.indexOf(']');
    return fin > 0 ? h.slice(1, fin) : h.slice(1);
  }
  const dosPuntos = h.split(':').length - 1;
  if (dosPuntos === 1) h = h.slice(0, h.indexOf(':'));
  return h.replace(/\.$/, '');
}

/** Loopback: no sale del equipo (dentro del sandbox de Linux es la red propia del sandbox). */
export function esLoopback(host: string): boolean {
  const h = normalizarHost(host);
  return h === 'localhost' || h.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(h) || h === '::1' || h === '0:0:0:0:0:0:0:1';
}

/** ¿`host` está en la lista? Admite `*.dominio` y entradas con `:puerto`. */
export function hostPermitido(host: string, lista: readonly string[]): boolean {
  const h = normalizarHost(host);
  if (!h) return false;
  for (const entrada of lista) {
    const e = normalizarHost(entrada);
    if (e.startsWith('*.')) {
      const base = e.slice(2);
      if (h.endsWith(`.${base}`)) return true;
    } else if (e === h) return true;
  }
  return false;
}

/** Lectura tolerante de la sección `sandbox.red` de la política (el CLI la valida estricta). */
export function redDeConfig(crudo: unknown, cwd: string): { hosts: string[]; fuera: ModoRedFuera } {
  const red = crudo && typeof crudo === 'object' ? ((crudo as Record<string, unknown>).red as Record<string, unknown> | undefined) : undefined;
  const textos = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
  const porDefecto = red?.porDefecto !== false;
  const denegar = textos(red?.denegar);
  const hosts = [...(porDefecto ? HOSTS_BASE : []), ...textos(red?.permitir), ...hostsDeProyecto(red?.proyectos, cwd)];
  const fuera: ModoRedFuera = (MODOS_RED_FUERA as readonly unknown[]).includes(red?.fueraDelSandbox) ? (red!.fueraDelSandbox as ModoRedFuera) : 'preguntar';
  return { hosts: [...new Set(hosts)].filter((h) => !denegar.includes(h)), fuera };
}

/**
 * Hosts por proyecto: `sandbox.red.proyectos` es `{ "<ruta absoluta o ~/...>": ["host", ...] }`.
 * Valen para esa carpeta y todo lo que tenga dentro. Viven en la política (fuera del
 * proyecto y cubierta por su hash/firma), no en un archivo del proyecto que el agente
 * podría escribir.
 */
export function hostsDeProyecto(proyectos: unknown, cwd: string, home?: string): string[] {
  if (!proyectos || typeof proyectos !== 'object' || Array.isArray(proyectos)) return [];
  const real = (r: string) => {
    try {
      return fs.realpathSync.native(r);
    } catch {
      return path.resolve(r);
    }
  };
  const casa = home ?? process.env.HOME ?? process.env.USERPROFILE ?? '';
  const dir = real(cwd);
  const salida: string[] = [];
  for (const [clave, valor] of Object.entries(proyectos as Record<string, unknown>)) {
    const ruta = clave === '~' ? casa : clave.startsWith('~/') ? path.join(casa, clave.slice(2)) : clave;
    if (!path.isAbsolute(ruta)) continue;
    const base = real(ruta);
    const rel = path.relative(base, dir);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      if (Array.isArray(valor)) salida.push(...valor.filter((x): x is string => typeof x === 'string' && x.trim() !== ''));
    }
  }
  return salida;
}

/**
 * La red que aplica a esta evaluación. Dentro de `remand sandbox` el broker le pasa al
 * hook del equipo la lista exacta de la sesión (REMAND_SANDBOX_HOSTS); si no, se arma
 * con la lista base y la sección `sandbox.red` de la política.
 */
export function redPermitida(env: NodeJS.ProcessEnv | undefined, configSandbox: unknown, cwd: string): RedPermitida {
  const e = env ?? {};
  const sandbox = e.REMAND_SANDBOX === '1' || Boolean(e.REMAND_SANDBOX_HOSTS);
  const deConfig = redDeConfig(configSandbox, cwd);
  if (sandbox && e.REMAND_SANDBOX_HOSTS) {
    try {
      const lista = JSON.parse(e.REMAND_SANDBOX_HOSTS) as unknown;
      if (Array.isArray(lista)) return { hosts: lista.filter((x): x is string => typeof x === 'string'), sandbox, fuera: deConfig.fuera };
    } catch {
      /* lista rota: se usa la de la política */
    }
  }
  return { hosts: deConfig.hosts, sandbox, fuera: deConfig.fuera };
}

/** Variables con nombre de secreto referenciadas en un texto (`$GITHUB_TOKEN`, `${API_KEY}`). */
const VAR_EN_TEXTO = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;
export const NOMBRE_SECRETO = /(TOKEN|SECRET|PASSW(OR)?D|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|SESSION|COOKIE|AUTH)|^(?:AWS|AZURE|GCP|GITHUB|GH|GITLAB|NPM|DOCKER)_/i;

export function variablesSecretas(texto: string): string[] {
  const salida = new Set<string>();
  for (const m of texto.matchAll(VAR_EN_TEXTO)) if (NOMBRE_SECRETO.test(m[1]!)) salida.add(m[1]!);
  return [...salida];
}
