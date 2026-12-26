/**
 * Sección `sandbox` del archivo de política de Remand (`~/.remand/policies.json`).
 *
 * Vive en el mismo archivo que la política del hook a propósito:
 * - queda cubierta por el hash (v1) o por la firma del servidor (v2), así que editarla
 *   a mano sin recalcular el hash invalida la política entera (y el sandbox no arranca);
 * - está fuera del proyecto y dentro del sandbox es de sólo lectura, así que el agente
 *   no puede aflojar su propia jaula.
 *
 * No hay archivo de configuración por proyecto a propósito: cualquier archivo dentro del
 * proyecto lo puede escribir el agente.
 */

export type Agente = 'claude' | 'opencode' | 'codex' | 'generico';
export type ModoHogar = 'oculto' | 'lista-negra';
export type ModoGit = 'escritura' | 'solo-lectura';
export type ModoEnv = 'solo-lectura' | 'oculto';
export const MODOS_REMAND = ['escritura', 'solo-lectura'] as const;
export type ModoRemand = (typeof MODOS_REMAND)[number];

/** Cómo se describe cada modo de `.remand/` (doctor, `mostrar`). */
export function describirModoRemand(modo: ModoRemand): string {
  return modo === 'escritura' ? 'copias de deshacer: activadas (A)' : 'copias de deshacer: solo lectura (B)';
}
export type ModoEntorno = 'filtrar' | 'heredar';

export interface ConfigSandbox {
  red: {
    /** Hosts extra permitidos (admite `*.dominio` y `host:puerto`). */
    permitir: string[];
    /** Hosts denegados siempre (ganan sobre `permitir` y sobre los del agente). */
    denegar: string[];
    /** Sumar los hosts por defecto del agente (API del modelo) y la lista base (registros de paquetes y GitHub). */
    porDefecto: boolean;
    /**
     * Hosts por proyecto: `{ "/ruta/absoluta" | "~/ruta": ["host", ...] }`. Valen para esa
     * carpeta y lo que tenga dentro. Viven en la política (fuera del proyecto, cubierta
     * por su hash o firma), nunca en un archivo del proyecto.
     */
    proyectos: Record<string, string[]>;
    /**
     * Fuera de `remand sandbox` (sólo el hook): qué hace un comando de shell que va a un
     * host fuera de la lista. `preguntar` (fábrica): ask (deny donde no se puede
     * preguntar). `registrar`: allow con constancia, como antes de la lista.
     * `automatico`: decide por dirección (lee / manda / no-se) además del host: las
     * lecturas pasan y quedan en la auditoría (`red:lectura`); un envío a un host fuera
     * de la lista y lo indeterminado preguntan.
     */
    fueraDelSandbox: 'preguntar' | 'registrar' | 'automatico';
  };
  archivos: {
    /** Rutas extra donde el agente puede escribir (absolutas, `~/...` o relativas al proyecto). */
    escribir: string[];
    /** Rutas extra que nunca se pueden escribir (ganan sobre `escribir`). */
    noEscribir: string[];
    /** Rutas extra que no se pueden leer. */
    noLeer: string[];
    /** Con `hogar: "oculto"`: carpetas de `$HOME` extra que sí se pueden leer. */
    leer: string[];
  };
  /** `oculto`: `$HOME` invisible salvo una lista de herramientas. `lista-negra`: visible salvo secretos conocidos. */
  hogar: ModoHogar;
  /** `escritura`: git normal (commit, ramas) salvo hooks/config/refs de Remand. `solo-lectura`: `.git` intocable. */
  git: ModoGit;
  /** `.env*` del proyecto: `solo-lectura` (se leen, no se tocan) u `oculto` (ni se leen). */
  env: ModoEnv;
  /**
   * `.remand/` del proyecto (respaldos de deshacer).
   * - `escritura` (fábrica, opción A): el hook de adentro puede guardar respaldos en
   *   `.remand/snapshots/` y `refs/remand/`, así que "permitir con respaldo" sigue
   *   funcionando. El resto de `.remand/` (manifiesto de instalación, `.gitignore`) queda
   *   de sólo lectura, y el motor bloquea los intentos directos del agente sobre los respaldos.
   * - `solo-lectura` (opción B, máxima seguridad): `.remand/` y `refs/remand/` intocables
   *   desde adentro; sin respaldo, cada borrado pregunta (en OpenCode, se bloquea).
   */
  remand: ModoRemand;
  /** Variables de entorno: `filtrar` quita las que parecen secretos; `heredar` pasa todas. */
  entorno: ModoEntorno;
  /** Variables que pasan aunque parezcan secretos (además de las que necesita el agente). */
  entornoPermitir: string[];
}

export const CONFIG_POR_DEFECTO: ConfigSandbox = {
  red: { permitir: [], denegar: [], porDefecto: true, proyectos: {}, fueraDelSandbox: 'preguntar' },
  archivos: { escribir: [], noEscribir: [], noLeer: [], leer: [] },
  hogar: 'oculto',
  git: 'escritura',
  env: 'solo-lectura',
  remand: 'escritura',
  entorno: 'filtrar',
  entornoPermitir: [],
};

export interface LecturaConfig {
  config: ConfigSandbox;
  errores: string[];
}

const CLAVES = new Set(['red', 'archivos', 'hogar', 'git', 'env', 'remand', 'entorno', 'entornoPermitir']);
const CLAVES_RED = new Set(['permitir', 'denegar', 'porDefecto', 'proyectos', 'fueraDelSandbox']);
const CLAVES_ARCHIVOS = new Set(['escribir', 'noEscribir', 'noLeer', 'leer']);

/**
 * Valida la sección `sandbox` (cruda, del JSON) y le aplica los valores por defecto.
 * Una clave desconocida es un error, no se ignora: un typo (`"denegr"`) no debe aflojar
 * nada en silencio. Con errores, quien llama no debe arrancar el agente.
 */
export function leerConfigSandbox(crudo: unknown): LecturaConfig {
  const errores: string[] = [];
  const config: ConfigSandbox = structuredClone(CONFIG_POR_DEFECTO);
  if (crudo === undefined || crudo === null) return { config, errores };
  if (typeof crudo !== 'object' || Array.isArray(crudo)) {
    return { config, errores: ['sandbox debe ser un objeto'] };
  }
  const r = crudo as Record<string, unknown>;
  for (const clave of Object.keys(r)) if (!CLAVES.has(clave)) errores.push(`sandbox.${clave}: clave desconocida`);

  const listaTextos = (valor: unknown, nombre: string): string[] => {
    if (valor === undefined) return [];
    if (!Array.isArray(valor) || valor.some((v) => typeof v !== 'string' || v.trim() === '')) {
      errores.push(`${nombre} debe ser una lista de textos no vacíos`);
      return [];
    }
    return valor as string[];
  };
  const opcion = <T extends string>(valor: unknown, nombre: string, validas: readonly T[], def: T): T => {
    if (valor === undefined) return def;
    if (typeof valor !== 'string' || !validas.includes(valor as T)) {
      errores.push(`${nombre} debe ser uno de: ${validas.join(', ')}`);
      return def;
    }
    return valor as T;
  };

  if (r.red !== undefined) {
    if (!r.red || typeof r.red !== 'object' || Array.isArray(r.red)) errores.push('sandbox.red debe ser un objeto');
    else {
      const red = r.red as Record<string, unknown>;
      for (const clave of Object.keys(red)) if (!CLAVES_RED.has(clave)) errores.push(`sandbox.red.${clave}: clave desconocida`);
      config.red.permitir = listaTextos(red.permitir, 'sandbox.red.permitir');
      config.red.denegar = listaTextos(red.denegar, 'sandbox.red.denegar');
      if (red.porDefecto !== undefined) {
        if (typeof red.porDefecto !== 'boolean') errores.push('sandbox.red.porDefecto debe ser true o false');
        else config.red.porDefecto = red.porDefecto;
      }
      if (red.proyectos !== undefined) {
        if (!red.proyectos || typeof red.proyectos !== 'object' || Array.isArray(red.proyectos)) errores.push('sandbox.red.proyectos debe ser un objeto { "ruta": ["host", ...] }');
        else {
          for (const [ruta, hosts] of Object.entries(red.proyectos as Record<string, unknown>)) {
            if (!(ruta.startsWith('/') || ruta.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(ruta))) errores.push(`sandbox.red.proyectos: '${ruta}' debe ser una ruta absoluta o empezar con ~/`);
            const lista = listaTextos(hosts, `sandbox.red.proyectos['${ruta}']`);
            config.red.proyectos[ruta] = lista;
            for (const host of lista) {
              const error = validarHost(host);
              if (error) errores.push(`sandbox.red.proyectos: ${error}`);
            }
          }
        }
      }
      config.red.fueraDelSandbox = opcion(red.fueraDelSandbox, 'sandbox.red.fueraDelSandbox', ['preguntar', 'registrar', 'automatico'] as const, config.red.fueraDelSandbox);
      for (const host of [...config.red.permitir, ...config.red.denegar]) {
        const error = validarHost(host);
        if (error) errores.push(`sandbox.red: ${error}`);
      }
    }
  }
  if (r.archivos !== undefined) {
    if (!r.archivos || typeof r.archivos !== 'object' || Array.isArray(r.archivos)) errores.push('sandbox.archivos debe ser un objeto');
    else {
      const a = r.archivos as Record<string, unknown>;
      for (const clave of Object.keys(a)) if (!CLAVES_ARCHIVOS.has(clave)) errores.push(`sandbox.archivos.${clave}: clave desconocida`);
      config.archivos.escribir = listaTextos(a.escribir, 'sandbox.archivos.escribir');
      config.archivos.noEscribir = listaTextos(a.noEscribir, 'sandbox.archivos.noEscribir');
      config.archivos.noLeer = listaTextos(a.noLeer, 'sandbox.archivos.noLeer');
      config.archivos.leer = listaTextos(a.leer, 'sandbox.archivos.leer');
      for (const ruta of config.archivos.escribir) {
        if (ruta === '/' || ruta === '~' || ruta === '~/') errores.push(`sandbox.archivos.escribir: '${ruta}' anularía el sandbox`);
      }
    }
  }
  config.hogar = opcion(r.hogar, 'sandbox.hogar', ['oculto', 'lista-negra'] as const, config.hogar);
  config.git = opcion(r.git, 'sandbox.git', ['escritura', 'solo-lectura'] as const, config.git);
  config.env = opcion(r.env, 'sandbox.env', ['solo-lectura', 'oculto'] as const, config.env);
  config.remand = opcion(r.remand, 'sandbox.remand', MODOS_REMAND, config.remand);
  config.entorno = opcion(r.entorno, 'sandbox.entorno', ['filtrar', 'heredar'] as const, config.entorno);
  config.entornoPermitir = listaTextos(r.entornoPermitir, 'sandbox.entornoPermitir');
  return { config, errores };
}

/** Host válido para la lista de red: `api.x.com`, `*.x.com`, opcional `:puerto`. Sin esquema ni ruta. */
export function validarHost(host: string): string | null {
  if (/[/\s]/.test(host) || host.includes('://')) return `'${host}' debe ser un host, sin esquema ni ruta`;
  if (host === '*' || host.startsWith('*:')) return `'${host}' permitiría toda la red`;
  if (!/^(\*\.)?[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) && !/^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(host)) {
    return `'${host}' no es un host válido`;
  }
  return null;
}
