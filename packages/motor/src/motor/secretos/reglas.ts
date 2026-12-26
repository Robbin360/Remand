/**
 * Carga las reglas de gitleaks (copia textual embebida en gitleaks.toml.ts) y las
 * deja listas para el detector: regex traducida de RE2 a JS, palabras clave en
 * minúsculas (prefiltro), umbral de entropía, grupo del secreto, filtro de ruta y
 * allowlists (globales y por regla) con la misma semántica que gitleaks 8.30
 * (detect/detect.go, config/allowlist.go).
 *
 * Una regla que no se puede traducir no se carga y queda en `omitidas` con su
 * motivo; nunca se reescribe a mano.
 *
 * Compilación perezosa: el hook es un proceso nuevo por cada acción, y compilar
 * las ~220 regex (más sus allowlists) en cada uno cuesta ~15 ms. En el hook cada
 * regex se traduce la primera vez que su regla pasa el prefiltro de palabras
 * clave. `cargarReglas({ validar: true })` compila todo de una vez y es lo que
 * usan los tests para contar reglas cargadas y omitidas.
 */
import { GITLEAKS_ORIGEN, GITLEAKS_TOML } from './gitleaks.toml.js';
import { compilarRe2, ErrorTraduccion } from './re2.js';
import { leerToml, type TablaToml, type ValorToml } from './toml.js';

export interface ListaPermitida {
  descripcion?: string;
  condicion: 'OR' | 'AND';
  /** '' = el secreto; 'match' = la coincidencia entera; 'line' = la línea. */
  objetivo: '' | 'match' | 'line';
  rutas: () => RegExp[];
  regexes: () => RegExp[];
  tieneRutas: boolean;
  tieneRegexes: boolean;
  /** En minúsculas. */
  stopwords: string[];
  commits: string[];
}

export interface ReglaSecreto {
  id: string;
  descripcion: string;
  /** Patrón traducido, global (para recorrer coincidencias). */
  regex: () => RegExp | undefined;
  /** El mismo patrón sin `g` (para extraer grupos de una coincidencia). */
  regexGrupos: () => RegExp | undefined;
  ruta: () => RegExp | undefined;
  tieneRegex: boolean;
  tieneRuta: boolean;
  entropia?: number;
  grupoSecreto?: number;
  /** En minúsculas; vacío = la regla corre siempre. */
  palabras: string[];
  permitidas: ListaPermitida[];
}

export interface ReglaOmitida {
  id: string;
  motivo: string;
}

export interface ReglasCargadas {
  origen: typeof GITLEAKS_ORIGEN;
  reglas: ReglaSecreto[];
  omitidas: ReglaOmitida[];
  /** Allowlists globales (`[allowlist]` / `[[allowlists]]` sin targetRules). */
  globales: ListaPermitida[];
  /** Partes de las allowlists globales que no se pudieron traducir (sólo con `validar`). */
  globalesOmitidas: string[];
  /** Total de `[[rules]]` en el archivo. */
  total: number;
}

export interface OpcionesCarga {
  fuente?: string;
  /** Compilar todo ya (para contar omitidas); por defecto, perezoso. */
  validar?: boolean;
}

const texto = (v: ValorToml | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const textos = (v: ValorToml | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const tablas = (v: ValorToml | undefined): TablaToml[] =>
  Array.isArray(v) ? v.filter((x): x is TablaToml => typeof x === 'object' && x !== null && !Array.isArray(x)) : [];

function perezoso<T>(f: () => T): () => T {
  let listo = false;
  let valor: T;
  return () => {
    if (!listo) {
      valor = f();
      listo = true;
    }
    return valor;
  };
}

const CLAVES_REGLA = new Set(['id', 'description', 'regex', 'path', 'entropy', 'secretGroup', 'keywords', 'allowlists', 'allowlist', 'tags', 'skipReport']);

function crearLista(t: TablaToml): ListaPermitida {
  const condicion = (texto(t.condition) ?? 'OR').toUpperCase();
  if (condicion !== 'OR' && condicion !== 'AND') throw new ErrorTraduccion(`condition desconocida '${condicion}'`);
  const objetivo = texto(t.regexTarget) ?? '';
  if (objetivo !== '' && objetivo !== 'match' && objetivo !== 'line' && objetivo !== 'secret') throw new ErrorTraduccion(`regexTarget desconocido '${objetivo}'`);
  const rutas = textos(t.paths);
  const regexes = textos(t.regexes);
  return {
    descripcion: texto(t.description),
    condicion,
    objetivo: objetivo === 'secret' ? '' : (objetivo as ListaPermitida['objetivo']),
    rutas: perezoso(() => rutas.map((p) => compilarRe2(p))),
    regexes: perezoso(() => regexes.map((p) => compilarRe2(p))),
    tieneRutas: rutas.length > 0,
    tieneRegexes: regexes.length > 0,
    stopwords: textos(t.stopwords).map((s) => s.toLowerCase()),
    commits: textos(t.commits).map((s) => s.trim().toLowerCase()),
  };
}

/** Compila una lista ya; devuelve los patrones que no se pudieron traducir. */
function validarLista(t: TablaToml): string[] {
  const fallas: string[] = [];
  for (const [que, patrones] of [['path', textos(t.paths)], ['regex', textos(t.regexes)]] as const) {
    for (const p of patrones) {
      try {
        compilarRe2(p);
      } catch (error) {
        fallas.push(`${que} ${JSON.stringify(p)}: ${(error as Error).message}`);
      }
    }
  }
  return fallas;
}

export function cargarReglas(opciones: OpcionesCarga = {}): ReglasCargadas {
  const toml = leerToml(opciones.fuente ?? GITLEAKS_TOML);
  const validar = opciones.validar === true;
  const reglas: ReglaSecreto[] = [];
  const omitidas: ReglaOmitida[] = [];
  const globalesOmitidas: string[] = [];
  const globales: ListaPermitida[] = [];
  const porRegla = new Map<string, ListaPermitida[]>();

  const listasGlobales = [...tablas(toml.allowlists)];
  if (toml.allowlist && typeof toml.allowlist === 'object' && !Array.isArray(toml.allowlist)) listasGlobales.push(toml.allowlist as TablaToml);
  for (const t of listasGlobales) {
    if (validar) globalesOmitidas.push(...validarLista(t));
    const lista = crearLista(t);
    const objetivos = textos(t.targetRules);
    if (objetivos.length) for (const id of objetivos) porRegla.set(id, [...(porRegla.get(id) ?? []), lista]);
    else globales.push(lista);
  }

  const crudas = tablas(toml.rules);
  for (const r of crudas) {
    const id = texto(r.id) ?? '(sin id)';
    try {
      const desconocidas = Object.keys(r).filter((k) => !CLAVES_REGLA.has(k));
      if (desconocidas.length) throw new ErrorTraduccion(`claves no soportadas: ${desconocidas.join(', ')}`);
      if (r.skipReport === true) throw new ErrorTraduccion('skipReport (regla auxiliar)');
      const patron = texto(r.regex);
      const patronRuta = texto(r.path);
      if (!patron && !patronRuta) throw new ErrorTraduccion('sin regex ni path');
      const tablasLista = [...tablas(r.allowlists), ...(r.allowlist ? tablas([r.allowlist]) : [])];
      if (validar) {
        // Una allowlist de regla incompleta haría la regla más ruidosa que en gitleaks: se omite la regla.
        const fallas = tablasLista.flatMap(validarLista);
        if (fallas.length) throw new ErrorTraduccion(`allowlist: ${fallas.join('; ')}`);
        if (patron) compilarRe2(patron, true);
        if (patronRuta) compilarRe2(patronRuta);
      }
      reglas.push({
        id,
        descripcion: texto(r.description) ?? id,
        regex: perezoso(() => (patron ? compilarRe2(patron, true) : undefined)),
        regexGrupos: perezoso(() => (patron ? compilarRe2(patron) : undefined)),
        ruta: perezoso(() => (patronRuta ? compilarRe2(patronRuta) : undefined)),
        tieneRegex: Boolean(patron),
        tieneRuta: Boolean(patronRuta),
        entropia: typeof r.entropy === 'number' && r.entropy !== 0 ? r.entropy : undefined,
        grupoSecreto: typeof r.secretGroup === 'number' && r.secretGroup > 0 ? r.secretGroup : undefined,
        palabras: textos(r.keywords).map((k) => k.toLowerCase()),
        permitidas: tablasLista.map(crearLista),
      });
    } catch (error) {
      if (!(error instanceof ErrorTraduccion)) throw error;
      omitidas.push({ id, motivo: error.message });
    }
  }
  for (const [id, listas] of porRegla) {
    const regla = reglas.find((r) => r.id === id);
    if (regla) regla.permitidas.push(...listas);
  }
  return { origen: GITLEAKS_ORIGEN, reglas, omitidas, globales, globalesOmitidas, total: crudas.length };
}

let cache: ReglasCargadas | undefined;

/** Reglas de gitleaks del proceso (se cargan una vez, compilación perezosa). */
export function reglasGitleaks(): ReglasCargadas {
  cache ??= cargarReglas();
  return cache;
}
