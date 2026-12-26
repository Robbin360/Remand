/**
 * Detector de secretos sobre un texto (contenido que el agente va a escribir o la
 * línea de comando que va a correr), con la misma secuencia que gitleaks 8.30
 * (detect/detect.go: detectRule y checkFindingAllowed):
 *
 *   1. allowlist global por ruta -> el texto no se revisa;
 *   2. prefiltro por palabras clave (minúsculas): una regla sólo corre si alguna
 *      de sus palabras aparece en el texto;
 *   3. allowlist de la regla por ruta, filtro `path` de la regla;
 *   4. cada coincidencia: `gitleaks:allow` en la línea, grupo del secreto,
 *      entropía de Shannon (se descarta si es <= al umbral), allowlists globales
 *      y de la regla (regex sobre secreto/coincidencia/línea, stopwords).
 *
 * Diferencias conocidas con gitleaks: no decodifica base64/hex/percent (gitleaks
 * hace hasta 5 pasadas de decodificación) ni evalúa `[[rules.required]]` (el
 * archivo vendorizado no tiene ninguna).
 *
 * Rendimiento: JS usa backtracking (RE2 no). Además del prefiltro, se limita el
 * tamaño revisado y el tiempo total; si se corta, el resultado dice `incompleto`
 * y quien llama decide (el motor pide aprobación).
 *
 * Textos de más de un tramo (> 64 KB): el prefiltro es por tramo, como gitleaks lo
 * aplica por fragmento de 100 KB (sources/file.go), y las palabras se buscan en una
 * sola pasada (Aho-Corasick, prefiltro.ts) en vez de un `includes` por palabra.
 */
import { crearPrefiltro, hayEnTramo, type Prefiltro } from './prefiltro.js';
import { reglasGitleaks, type ListaPermitida, type ReglaSecreto, type ReglasCargadas } from './reglas.js';

export interface HallazgoSecreto {
  regla: string;
  descripcion: string;
  /** Línea (1-based) donde empieza la coincidencia. */
  linea: number;
  /** Posición [inicio, fin) del secreto en el texto. */
  inicio: number;
  fin: number;
  /** Vista recortada: nunca el secreto entero. */
  muestra: string;
  entropia: number;
}

export interface ResultadoSecretos {
  hallazgos: HallazgoSecreto[];
  /** true si se cortó por tamaño o tiempo: no se puede decir que no hay secretos. */
  incompleto: boolean;
  motivoIncompleto?: string;
}

export interface OpcionesDetector {
  /** Ruta del archivo (para allowlists y reglas por ruta). Sin ruta = argumento de comando. */
  ruta?: string;
  /** Máximo de caracteres a revisar (por defecto 1 MiB, el tope de entrada del hook). */
  maxCaracteres?: number;
  /** Presupuesto de tiempo en ms (por defecto 400; el hook tiene 1500 ms en total). */
  presupuestoMs?: number;
  /** Parar al llegar a este número de hallazgos (el hook sólo necesita saber que hay). Sin límite por defecto. */
  maxHallazgos?: number;
  /** Tamaño de tramo (sólo para pruebas). */
  tramo?: number;
  reglas?: ReglasCargadas;
}

const FIRMA_PERMITIR = 'gitleaks:allow';

/** Un autómata por juego de reglas (se arma la primera vez que llega un texto de varios tramos). */
const prefiltros = new WeakMap<ReglasCargadas, { automata: Prefiltro; indice: Map<string, number>; palabras: string[] }>();

function prefiltroDe(cargadas: ReglasCargadas) {
  let p = prefiltros.get(cargadas);
  if (!p) {
    const palabras = [...new Set(cargadas.reglas.flatMap((r) => r.palabras))];
    p = { automata: crearPrefiltro(palabras), indice: new Map(palabras.map((w, i) => [w, i])), palabras };
    prefiltros.set(cargadas, p);
  }
  return p;
}

/**
 * Textos grandes se revisan en tramos de líneas completas, con solapamiento, para
 * poder cortar por tiempo entre tramos (una búsqueda de JS no se puede interrumpir
 * y, sin RE2, un texto armado a propósito puede tardar segundos en una sola regla).
 * Hasta TRAMO caracteres el texto se revisa entero, igual que gitleaks. El
 * solapamiento cubre coincidencias que cruzan el borde (llaves privadas de hasta
 * ~16 KB); se cortan en un salto de línea, así `^`/`$` siguen viendo un borde de
 * línea donde gitleaks vería `\s`.
 */
const TRAMO = 64 * 1024;
const SOLAPE = 16 * 1024;

function tramos(texto: string, TRAMO: number): Array<[number, number]> {
  if (texto.length <= TRAMO) return [[0, texto.length]];
  const salida: Array<[number, number]> = [];
  let desde = 0;
  while (desde < texto.length) {
    let hasta = Math.min(texto.length, desde + TRAMO);
    if (hasta < texto.length) {
      const salto = texto.lastIndexOf('\n', hasta);
      if (salto > desde + SOLAPE) hasta = salto + 1;
    }
    salida.push([desde, hasta]);
    if (hasta >= texto.length) break;
    let sig = hasta - SOLAPE;
    const salto = texto.indexOf('\n', sig);
    if (salto >= 0 && salto < hasta) sig = salto + 1;
    desde = Math.max(sig, desde + 1);
  }
  return salida;
}

export function entropiaShannon(s: string): number {
  if (!s) return 0;
  const cuentas = new Map<string, number>();
  let total = 0;
  for (const c of s) {
    cuentas.set(c, (cuentas.get(c) ?? 0) + 1);
    total += 1;
  }
  let h = 0;
  for (const n of cuentas.values()) {
    const p = n / total;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Vista que no deja reconstruir el secreto: prefijo corto y largo. */
export function taparSecreto(valor: string): string {
  return valor.length < 16 ? `**** (${valor.length} chars)` : `${valor.slice(0, 4)}… (${valor.length} chars)`;
}

const coincide = (re: RegExp, s: string) => {
  re.lastIndex = 0;
  return re.test(s);
};

function rutaPermitida(lista: ListaPermitida, ruta: string | undefined): boolean {
  if (!ruta || !lista.tieneRutas) return false;
  return lista.rutas().some((re) => coincide(re, ruta));
}

/** checkCommitOrPathAllowed: Remand no revisa commits, así que sólo cuentan las rutas. */
function archivoPermitido(listas: ListaPermitida[], ruta: string | undefined): boolean {
  if (!ruta) return false;
  for (const a of listas) {
    if (a.condicion === 'AND') {
      if (a.tieneRegexes || a.stopwords.length) continue; // se miran por hallazgo
      const checks: boolean[] = [];
      if (a.commits.length) checks.push(false);
      if (a.tieneRutas) checks.push(rutaPermitida(a, ruta));
      if (checks.length && checks.every(Boolean)) return true;
    } else if (rutaPermitida(a, ruta)) return true;
  }
  return false;
}

/** checkFindingAllowed. */
function hallazgoPermitido(listas: ListaPermitida[], secreto: string, coincidencia: string, linea: string, ruta: string | undefined): boolean {
  for (const a of listas) {
    const objetivo = a.objetivo === 'match' ? coincidencia : a.objetivo === 'line' ? linea : secreto;
    const porRegex = objetivo !== '' && a.tieneRegexes && a.regexes().some((re) => coincide(re, objetivo));
    const minus = secreto.toLowerCase();
    const porStopword = secreto !== '' && a.stopwords.some((w) => minus.includes(w));
    if (a.condicion === 'AND') {
      const checks: boolean[] = [];
      if (a.commits.length) checks.push(false);
      if (a.tieneRutas) checks.push(rutaPermitida(a, ruta));
      if (a.tieneRegexes) checks.push(porRegex);
      if (a.stopwords.length) checks.push(porStopword);
      if (checks.length && checks.every(Boolean)) return true;
    } else if (porRegex || porStopword) return true;
  }
  return false;
}

/** Inicios de línea, para pasar de posición a número de línea. */
function iniciosDeLinea(texto: string): number[] {
  const inicios = [0];
  for (let i = texto.indexOf('\n'); i >= 0; i = texto.indexOf('\n', i + 1)) inicios.push(i + 1);
  return inicios;
}

function lineaDe(inicios: number[], pos: number): number {
  let lo = 0;
  let hi = inicios.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (inicios[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function detectarSecretos(entrada: string, opciones: OpcionesDetector = {}): ResultadoSecretos {
  const cargadas = opciones.reglas ?? reglasGitleaks();
  const max = opciones.maxCaracteres ?? 1024 * 1024;
  const presupuesto = opciones.presupuestoMs ?? 400;
  const ruta = opciones.ruta?.replace(/\\/g, '/');
  const resultado: ResultadoSecretos = { hallazgos: [], incompleto: false };
  if (!entrada) return resultado;
  try {
    if (archivoPermitido(cargadas.globales, ruta)) return resultado;
  } catch (error) {
    return fallaDeRegla(resultado, 'global allowlist', error);
  }

  let texto = entrada;
  if (texto.length > max) {
    texto = texto.slice(0, max);
    resultado.incompleto = true;
    resultado.motivoIncompleto = `only the first ${max} characters were scanned`;
  }
  const inicio = performance.now();
  const maxHallazgos = opciones.maxHallazgos ?? Number.POSITIVE_INFINITY;
  const reloj = () => {
    if (performance.now() - inicio <= presupuesto) return true;
    resultado.incompleto = true;
    resultado.motivoIncompleto = `secret scan stopped after ${presupuesto} ms`;
    return false;
  };
  const partes = tramos(texto, opciones.tramo ?? TRAMO);
  let inicios: number[] | undefined;

  // Prefiltro. Un solo tramo: `includes` sobre el texto en minúsculas (barato en
  // textos chicos y sin armar el autómata en cada proceso del hook). Varios tramos:
  // una pasada de Aho-Corasick y, por regla, sólo los tramos que tienen alguna de
  // sus palabras.
  let minus: string | undefined;
  let ocurrencias: number[][] | undefined;
  let pf: ReturnType<typeof prefiltroDe> | undefined;
  if (partes.length === 1) minus = texto.toLowerCase();
  else {
    pf = prefiltroDe(cargadas);
    ocurrencias = pf.automata.ocurrencias(texto);
  }
  const tramosDe = (regla: ReglaSecreto): Array<[number, number]> => {
    if (!regla.palabras.length) return partes;
    if (minus !== undefined) return regla.palabras.some((p) => minus!.includes(p)) ? partes : [];
    const listas = regla.palabras.map((w) => [ocurrencias![pf!.indice.get(w)!], w.length] as const);
    return partes.filter(([desde, hasta]) => listas.some(([lista, largo]) => hayEnTramo(lista, largo, desde, hasta)));
  };

  for (const regla of cargadas.reglas) {
    if (!reloj()) break;
    if (resultado.hallazgos.length >= maxHallazgos) break;
    const aRevisar = tramosDe(regla);
    if (!aRevisar.length) continue;
    try {
      if (archivoPermitido(regla.permitidas, ruta)) continue;
      if (regla.tieneRuta) {
        if (!ruta || !coincide(regla.ruta()!, ruta)) continue;
        if (!regla.tieneRegex) {
          resultado.hallazgos.push({ regla: regla.id, descripcion: regla.descripcion, linea: 1, inicio: 0, fin: 0, muestra: `file name ${ruta}`, entropia: 0 });
          continue;
        }
      }
      if (!regla.tieneRegex) continue;
      inicios ??= iniciosDeLinea(texto);
      const vistos = new Set<number>();
      for (const [desde, hasta] of aRevisar) {
        if (!reloj() || resultado.hallazgos.length >= maxHallazgos) break;
        revisarRegla(regla, texto, desde, hasta, ruta, inicios, cargadas.globales, resultado, vistos, () => reloj() && resultado.hallazgos.length < maxHallazgos);
      }
    } catch (error) {
      // Una regla que no compila en este motor no se salta en silencio: el resultado queda incompleto.
      fallaDeRegla(resultado, regla.id, error);
    }
  }
  resultado.hallazgos = filtrarGenericos(resultado.hallazgos, texto);
  return resultado;
}

/**
 * detect/utils.go `filter`: un hallazgo de una regla "generic" se descarta si en la
 * misma línea una regla específica encontró un secreto que lo contiene.
 */
function filtrarGenericos(hallazgos: HallazgoSecreto[], texto: string): HallazgoSecreto[] {
  const secreto = (h: HallazgoSecreto) => texto.slice(h.inicio, h.fin);
  const generica = (h: HallazgoSecreto) => h.regla.toLowerCase().includes('generic');
  return hallazgos.filter(
    (h) =>
      !generica(h) ||
      !hallazgos.some((o) => o.linea === h.linea && o.regla !== h.regla && !generica(o) && secreto(o).includes(secreto(h)))
  );
}

function fallaDeRegla(resultado: ResultadoSecretos, que: string, error: unknown): ResultadoSecretos {
  resultado.incompleto = true;
  const motivo = `rule ${que} could not run (${error instanceof Error ? error.message : String(error)})`;
  resultado.motivoIncompleto = resultado.motivoIncompleto ? `${resultado.motivoIncompleto}; ${motivo}` : motivo;
  return resultado;
}

function revisarRegla(
  regla: ReglaSecreto,
  texto: string,
  desdeTramo: number,
  hastaTramo: number,
  ruta: string | undefined,
  inicios: number[],
  globales: ListaPermitida[],
  resultado: ResultadoSecretos,
  vistos: Set<number>,
  seguir: () => boolean
): void {
  const re = regla.regex()!;
  const reGrupos = regla.regexGrupos()!;
  const tramo = desdeTramo === 0 && hastaTramo === texto.length ? texto : texto.slice(desdeTramo, hastaTramo);
  re.lastIndex = 0;
  let n = 0;
  for (const m of tramo.matchAll(re)) {
    n += 1;
    if (n % 64 === 0 && !seguir()) break;
    if (resultado.hallazgos.length && !seguir()) break;
    // gitleaks recorta saltos de línea en los bordes de la coincidencia.
    const crudo = m[0];
    const recortadoIzq = crudo.length - crudo.replace(/^\n+/, '').length;
    const coincidencia = crudo.replace(/^\n+|\n+$/g, '');
    if (!coincidencia) continue;
    const ini = desdeTramo + m.index! + recortadoIzq;
    const fin = ini + coincidencia.length;
    if (vistos.has(ini)) continue; // ya encontrado en el tramo anterior (solapamiento)
    vistos.add(ini);
    const lIni = lineaDe(inicios, ini);
    const lFin = lineaDe(inicios, Math.max(ini, fin - 1));
    const desde = inicios[lIni];
    const hastaSalto = lFin + 1 < inicios.length ? inicios[lFin + 1] - 1 : texto.length;
    const linea = texto.slice(desde, Math.max(hastaSalto, fin));
    if (linea.includes(FIRMA_PERMITIR)) continue;

    let secreto = coincidencia;
    let posSecreto = ini;
    reGrupos.lastIndex = 0;
    const grupos = reGrupos.exec(coincidencia);
    if (grupos && grupos.length >= 2) {
      let elegido: string | undefined;
      if (regla.grupoSecreto) {
        if (grupos.length <= regla.grupoSecreto) continue;
        elegido = grupos[regla.grupoSecreto] ?? '';
      } else elegido = grupos.slice(1).find((g) => g !== undefined && g.length > 0);
      if (elegido !== undefined) {
        secreto = elegido;
        const rel = coincidencia.indexOf(elegido);
        if (rel >= 0) posSecreto = ini + rel;
      }
    }
    const entropia = entropiaShannon(secreto);
    if (regla.entropia !== undefined && entropia <= regla.entropia) continue;
    if (hallazgoPermitido(globales, secreto, coincidencia, linea, ruta)) continue;
    if (hallazgoPermitido(regla.permitidas, secreto, coincidencia, linea, ruta)) continue;
    resultado.hallazgos.push({
      regla: regla.id,
      descripcion: regla.descripcion,
      linea: lIni + 1,
      inicio: posSecreto,
      fin: posSecreto + secreto.length,
      muestra: taparSecreto(secreto),
      entropia: Math.round(entropia * 100) / 100,
    });
  }
}

export interface TextoTapado {
  texto: string;
  /** true si la revisión se cortó (tamaño, tiempo o una regla que no corrió): pueden quedar secretos sin tapar. */
  incompleto: boolean;
  motivoIncompleto?: string;
}

/**
 * Reemplaza por [REDACTED] los secretos que detectan las reglas y dice si la
 * revisión fue completa. Quien guarda el resultado (vistas previas de auditoría)
 * tiene que mirar `incompleto`: un texto revisado a medias puede llevar secretos.
 */
export function taparSecretosConEstado(texto: string, opciones: Omit<OpcionesDetector, 'ruta'> = {}): TextoTapado {
  if (!texto) return { texto, incompleto: false };
  const { hallazgos, incompleto, motivoIncompleto } = detectarSecretos(texto, { presupuestoMs: 100, ...opciones });
  const tramos = hallazgos.filter((h) => h.fin > h.inicio).sort((a, b) => b.inicio - a.inicio);
  let salida = texto;
  let limite = Number.POSITIVE_INFINITY;
  for (const h of tramos) {
    if (h.fin > limite) continue; // solapado con uno ya tapado
    salida = `${salida.slice(0, h.inicio)}[REDACTED]${salida.slice(h.fin)}`;
    limite = h.inicio;
  }
  return incompleto ? { texto: salida, incompleto, motivoIncompleto } : { texto: salida, incompleto };
}

/**
 * Reemplaza por [REDACTED] los secretos que detectan las reglas. No dice si la
 * revisión se cortó: para algo que queda guardado, usar taparSecretosConEstado.
 */
export function taparSecretosEnTexto(texto: string, opciones: Omit<OpcionesDetector, 'ruta'> = {}): string {
  return taparSecretosConEstado(texto, opciones).texto;
}
