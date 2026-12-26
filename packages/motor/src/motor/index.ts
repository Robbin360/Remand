/**
 * Motor de efectos de Remand.
 *
 *   acción del agente -> efectos (acción × objeto) -> juicios -> hallazgos del engine
 *
 * Se conecta al policy-engine como analizador de builtins (`analizarAccion`):
 * el engine sigue aplicando reglas de la política firmada, MCP y modo
 * estricto, y elige el hallazgo más severo. Un solo camino de decisión.
 */
import type { ActionEnvelope, PolicyFinding, PolicySnapshot, EvaluationContext } from '../policy-engine/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { clasificarRuta, nombreSecreto } from './objetos.js';
import { esArchivoEnv, inspeccionarEnv } from './boveda.js';
import { juzgar } from './politica.js';
import { efectosDeLinea } from './shell.js';
import { hallazgosDeSecretos } from './secretos/accion.js';
import { buscarGitDir, configRepoEjecuta, leerConfigGit } from './gitconfig.js';
import { hostDe } from './codigo.js';
import { esLoopback, HOSTS_SOLO_LECTURA, hostPermitido, normalizarHost, redPermitida, variablesSecretas } from './red.js';
import { analizarDireccion, type DireccionDetallada } from './direccion.js';
import { describirSenales, senalesDeSecreto } from './red-secretos.js';
import { comandoParaAprobar, hostsAprendidos } from './red-aprobados.js';
import { codigoIndirecto, efectosDeAutoEjecucion, REGLAS_NO_INDIRECTAS } from './automatizacion.js';
import type { ContextoMotor, Efecto, Juicio, Veredicto } from './tipos.js';

export interface Analisis {
  efectos: Efecto[];
  juicios: Juicio[];
}

/** Efectos de una acción. Devuelve null si el motor no cubre ese tipo de herramienta. */
export function efectosDeAccion(envelope: ActionEnvelope, ctx: ContextoMotor): Efecto[] | null {
  const kind = envelope.tool.kind;
  const origen = envelope.tool.name;
  if (kind === 'shell') {
    const comando = envelope.action.command ?? '';
    if (!comando.trim()) return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: 'empty command', origen }];
    return efectosDeLinea(comando, ctx);
  }
  const busqueda = efectosDeBusqueda(envelope, ctx);
  if (busqueda) return busqueda;
  if (kind === 'file.read' || kind === 'file.write') {
    const ruta = envelope.action.path ?? textoArg(envelope.action.args, ['file_path', 'path', 'notebook_path', 'target_file', 'filename']);
    if (!ruta) return [{ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: 'file tool without a path', origen }];
    return [{ accion: kind === 'file.read' ? 'read' : 'write', objeto: clasificarRuta(ruta, ctx), origen: `${origen} ${ruta}` }];
  }
  return null;
}

export function analizar(envelope: ActionEnvelope, ctx: ContextoMotor): Analisis | null {
  const efectos = efectosDeAccion(envelope, ctx);
  if (!efectos) return null;
  // Sin efectos (p. ej. sólo `x=1`): se registra como ejecución trivial.
  const lista = (efectos.length ? efectos : [{ accion: 'run' as const, objeto: { clase: 'desconocido' as const }, origen: envelope.tool.name }]).map(conEstadoEnv);
  if (envelope.tool.kind === 'shell') lista.push(...efectosDeRed(lista, envelope.action.command ?? '', ctx));
  // Archivos que otra herramienta ejecuta sola (tareas de VS Code, hooks versionados...).
  lista.push(...efectosDeAutoEjecucion(lista, envelope.tool.kind === 'file.write' ? contenidoEscrito(envelope.action.args) : undefined));
  if (envelope.tool.kind === 'shell' && !ctx.indirecto) lista.push(...efectosIndirectos(envelope.action.command ?? '', ctx));
  return { efectos: lista, juicios: lista.map(juzgar) };
}

/** Contenido nuevo de una herramienta de escritura (Write, Edit, MultiEdit), si viene. */
function contenidoEscrito(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const partes: string[] = [];
  for (const k of ['content', 'contents', 'new_string', 'newString', 'new_source', 'text', 'file_text']) if (typeof args[k] === 'string') partes.push(args[k] as string);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) if (e && typeof e === 'object' && typeof (e as Record<string, unknown>).new_string === 'string') partes.push((e as Record<string, string>).new_string!);
  }
  return partes.length ? partes.join('\n') : undefined;
}

/**
 * Ejecución indirecta (decisión de producto 4): el código del repo que este comando
 * correría (hooks de git, scripts de package.json, recetas de make) se juzga con las
 * mismas reglas. Sólo suben los efectos que pedirían aprobación o se bloquearían, con
 * `via` = quién los corre.
 */
function efectosIndirectos(comando: string, ctx: ContextoMotor): Efecto[] {
  const salida: Efecto[] = [];
  let fuentes;
  try {
    fuentes = codigoIndirecto(comando, ctx);
  } catch {
    return salida;
  }
  for (const f of fuentes.slice(0, 16)) {
    const efectos = efectosDeLinea(f.script, { ...ctx, indirecto: true });
    for (const e of efectos) {
      const conVia: Efecto = { ...e, via: f.fuente };
      const j = juzgar(conVia);
      if (j.veredicto === 'block' || (j.veredicto === 'ask' && !REGLAS_NO_INDIRECTAS.has(j.regla))) salida.push(conVia);
    }
  }
  return salida;
}

/** Host al que va un `git fetch|pull|clone|ls-remote` (por su URL o por el remoto nombrado; `origin` si no nombra ninguno). */
function hostDeComandoGit(origen: string, cwd: string): string | undefined {
  const palabras = origen.trim().split(/\s+/);
  const i = palabras.findIndex((p) => /^(?:fetch|pull|clone|ls-remote|send-pack)$/.test(p));
  if (i < 0) return undefined;
  // El primer posicional que no es el valor de una opción (`git clone --depth 1 URL`).
  const resto = palabras.slice(i + 1);
  let arg: string | undefined;
  for (let k = 0; k < resto.length; k++) {
    const p = resto[k]!;
    if (GIT_OPCIONES_CON_VALOR.has(p)) {
      k++;
      continue;
    }
    if (!p.startsWith('-')) {
      arg = p;
      break;
    }
  }
  const objetivo = (arg ?? (palabras[i] === 'clone' ? '' : 'origin')).replace(/^['"]|['"]$/g, '');
  if (!objetivo) return undefined;
  if (/^[A-Za-z0-9_.-]+$/.test(objetivo) && !objetivo.includes('.')) return hostDeRemoto(objetivo, cwd);
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)/.exec(objetivo);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(objetivo)) return scp[1];
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(objetivo) ? hostDe(objetivo) : undefined;
}

/** Opciones de clone/fetch/pull/ls-remote/send-pack que consumen el argumento siguiente. */
const GIT_OPCIONES_CON_VALOR = new Set(['--depth', '-b', '--branch', '-o', '--origin', '--reference', '--reference-if-able', '--filter', '-c', '--config', '-j', '--jobs', '--upload-pack', '-u', '--receive-pack', '--exec', '--separate-git-dir', '--template', '--shallow-since', '--shallow-exclude', '--deepen', '--server-option', '--bundle-uri', '--negotiation-tip', '--recurse-submodules-default', '--refmap']);

/** Host de un remoto de git por su nombre (`origin` -> github.com), o undefined si no se conoce. */
function hostDeRemoto(nombre: string, cwd: string): string | undefined {
  try {
    const gitDir = buscarGitDir(cwd);
    if (!gitDir) return undefined;
    const texto = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const url = leerConfigGit(texto).find((c) => c.clave.toLowerCase() === `remote.${nombre.toLowerCase()}.url`)?.valor.trim();
    if (!url) return undefined;
    const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)/.exec(url);
    if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return scp[1];
    if (/^(?:\/|\.|file:)/.test(url)) return undefined; // remoto local
    return hostDe(url);
  } catch {
    return undefined;
  }
}

/**
 * Red con lista de hosts permitidos (comandos de shell). Marca cada acceso de red a un
 * host fuera de la lista y cada envío de una variable con nombre de secreto a un host
 * que no se conoce hasta ejecutar. El broker del sandbox nunca se usa desde la shell.
 */
function efectosDeRed(efectos: Efecto[], comando: string, ctx: ContextoMotor): Efecto[] {
  const extra: Efecto[] = [];
  if (/REMAND_BROKER_(?:URL|TOKEN)/.test(comando)) {
    extra.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: 'broker:', origen: comando.slice(0, 200) });
  }
  const red = ctx.red;
  if (!red) return extra;
  const vistos = new Set<string>();
  // Modo automatico (sólo fuera del sandbox): la dirección del tráfico decide junto al host.
  const automatico = !red.sandbox && red.fuera === 'automatico';
  let det: DireccionDetallada | undefined;
  const direccion = () => (det ??= analizarDireccion(comando, { cwd: ctx.cwd }));
  const motivo = () => direccion().motivos.slice(0, 2).join('; ') || direccion().direccion;
  let sinHostVisto = false;
  for (const e0 of efectos) {
    if (e0.accion !== 'network') continue;
    // git fetch/pull/clone/ls-remote no traen host: se saca del argumento (URL o remoto).
    const e = !e0.host && /^git (?:fetch|pull|clone|ls-remote|send-pack|submodule|remote)\b/.test(e0.detalle ?? '') ? { ...e0, host: hostDeComandoGit(e0.origen, ctx.cwd) } : e0;
    if (e.host) {
      // `git push origin`: el "host" es el nombre de un remoto; se resuelve con la config del repo.
      const host = /^[A-Za-z0-9_-]+$/.test(e.host) && e.host !== 'localhost' ? hostDeRemoto(e.host, ctx.cwd) : e.host;
      if (!host || esLoopback(host) || vistos.has(host)) {
        if (!host && automatico && !sinHostVisto) {
          sinHostVisto = true;
          extra.push({ ...e, host: undefined, detalle: `red-no-se:the destination of ${e.host} is not known before it runs` });
        }
        continue;
      }
      // Un host aprendido (remand red aprobar) cuenta como permitido fuera del sandbox y deja constancia.
      const aprendido = !red.sandbox && !hostPermitido(host, red.hosts) && hostPermitido(host, red.aprendidos ?? []);
      // Un host de sólo lectura de la lista base (raw.githubusercontent.com) habilita lecturas y nada más.
      const soloLectura = !red.sandbox && !aprendido && hostPermitido(host, HOSTS_SOLO_LECTURA) && direccion().direccion !== 'lee';
      const permitido = !soloLectura && (aprendido || hostPermitido(host, red.hosts));
      const sugerencia = red.sandbox ? undefined : comandoParaAprobar(normalizarHost(host), ctx.cwd);
      if (aprendido) extra.push({ ...e, host, detalle: `red-aprobado:${host}` });
      if (automatico) {
        vistos.add(host);
        const d = direccion().direccion;
        if (d === 'lee') extra.push({ ...e, host, detalle: `red-lectura:${host}` });
        else if (d === 'no-se') extra.push({ ...e, host, detalle: `red-no-se:${motivo()}` });
        else if (!permitido) extra.push({ ...e, host, detalle: `host-fuera-manda:${motivo()}${soloLectura ? `; ${host} is on the list for reads only` : ''}`, sugerencia: soloLectura ? undefined : sugerencia });
        continue;
      }
      if (permitido) {
        vistos.add(host);
        continue;
      }
      vistos.add(host);
      if (red.sandbox) extra.push({ ...e, host, detalle: `host-fuera-sandbox:${host}` });
      else if (soloLectura) extra.push({ ...e, host, detalle: `host-fuera-manda:${motivo()}; ${host} is on the list for reads only` });
      else if (red.fuera === 'preguntar') extra.push({ ...e, host, detalle: `host-fuera:${host}`, sugerencia });
    } else if (!red.sandbox) {
      const secretas = variablesSecretas(e.origen.length > comando.length ? e.origen : comando);
      if (secretas.length) extra.push({ ...e, detalle: `env-secreto:${secretas.slice(0, 3).join(',')}` });
      if (automatico && !sinHostVisto) {
        sinHostVisto = true;
        extra.push({ ...e, detalle: `red-no-se:${direccion().direccion === 'no-se' ? motivo() : 'the host is only known at run time'}` });
      }
    }
  }
  // Lo que sale tiene forma de secreto: pide aprobación aunque el host esté permitido.
  const redes = efectos.filter((e) => e.accion === 'network');
  if (!red.sandbox && redes.length) {
    const det = analizarDireccion(comando, { cwd: ctx.cwd });
    const senales = senalesDeSecreto(comando, det, ctx.cwd);
    if (senales.length) {
      const host = redes.map((e) => e.host).find((h) => h && !/^[A-Za-z0-9_-]+$/.test(h)) ?? redes.find((e) => e.host)?.host;
      extra.push({ accion: 'network', objeto: { clase: 'desconocido' }, host, detalle: `red-secreto:${describirSenales(senales)}`, origen: recortarOrigen(comando) });
    }
  }
  return extra;
}

function recortarOrigen(comando: string): string {
  return comando.length > 200 ? `${comando.slice(0, 197)}...` : comando;
}


/**
 * Capa 3: leer un `.env` que sólo tiene referencias `remand://` (o valores que
 * no parecen secretos) no expone nada; si quedan valores reales, se registra
 * como siempre y se sugiere `remand boveda importar`.
 */
function conEstadoEnv(e: Efecto): Efecto {
  if (e.accion !== 'read' || e.objeto.clase !== 'secreto' || e.detalle || !e.objeto.resuelta || !esArchivoEnv(e.objeto.resuelta)) return e;
  const r = inspeccionarEnv(e.objeto.resuelta);
  if (!r) return e;
  if (r.estado === 'referencias') return { ...e, detalle: 'env:referencias' };
  const claves = r.claves.slice(0, 5).join(', ') + (r.claves.length > 5 ? ', ...' : '');
  return { ...e, detalle: `env:valores:${claves}` };
}

const EFECTO_ENGINE: Record<Veredicto, PolicyFinding['effect']> = { block: 'deny', ask: 'ask', allow: 'allow', log: 'allow' };

export function juicioAHallazgo(juicio: Juicio): PolicyFinding {
  const hallazgo: PolicyFinding = { ruleId: juicio.regla, effect: EFECTO_ENGINE[juicio.veredicto], severity: juicio.severidad, reason: juicio.motivo, builtin: true };
  if (juicio.regla.startsWith('red:')) hallazgo.red = { ...(juicio.efecto.host ? { host: juicio.efecto.host } : {}), ...(juicio.efecto.detalle?.startsWith('red-aprobado:') ? { origen: 'aprobado' } : {}) };
  return hallazgo;
}

/**
 * Analizador para `evaluateAction(..., { analyzer })`. Devuelve null cuando
 * la herramienta no es shell ni archivo (MCP y otras siguen en el engine).
 */
export function analizarAccion(envelope: ActionEnvelope, snapshot: PolicySnapshot | null, ctx: EvaluationContext): PolicyFinding[] | null {
  const red = redPermitida(ctx.env, (snapshot as unknown as { sandbox?: unknown } | null)?.sandbox, ctx.cwd);
  // Hosts aprendidos: sólo se leen (nunca se escriben desde el hook), fuera del sandbox y del modo estricto.
  if (!red.sandbox && !ctx.strictPolicy) red.aprendidos = hostsAprendidos(ctx.env, ctx.homeDir, ctx.cwd);
  const contexto: ContextoMotor = {
    ...ctx,
    rutasProtegidas: snapshot?.workspace.protectedPaths ?? [],
    red,
  };
  const analisis = analizar(envelope, contexto);
  if (!analisis) {
    // MCP, web y otras herramientas: el engine sigue con sus reglas; el motor suma las
    // rutas que nombran sus argumentos, la config git del repo y los secretos.
    const efectos = efectosDeHerramienta(envelope, contexto);
    // Sólo suma lo que restringe: un `allow` del motor no debe tapar el `ask` del engine
    // cuando no hay política (policy.unavailable) ni sus reglas MCP.
    const restringe = efectos.map(juzgar).filter((j) => j.veredicto === 'ask' || j.veredicto === 'block');
    return dedupe([...restringe.map(juicioAHallazgo), ...hallazgosDeSecretos(envelope, ctx)]);
  }
  // Secretos en lo que se escribe o en la línea de comando (reglas de gitleaks).
  return dedupe([...analisis.juicios.map(juicioAHallazgo), ...hallazgosDeSecretos(envelope, ctx)]);
}

function dedupe(hallazgos: PolicyFinding[]): PolicyFinding[] {
  const vistos = new Set<string>();
  return hallazgos.filter((h) => {
    const clave = `${h.ruleId}|${h.effect}|${h.reason}`;
    if (vistos.has(clave)) return false;
    vistos.add(clave);
    return true;
  });
}

/** Claves de argumentos que llevan rutas locales (MCP filesystem/git, herramientas de otros agentes). */
const CLAVE_RUTA = /^(?:path|paths|file|files|file_?path|file_?paths|filename|target_?file|target|destination|dest|source|source_?path|destination_?path|old_?path|new_?path|from|to|repo_?path|repository|repo|directory|dir|notebook_?path|relative_workspace_path|target_notebook|root|cwd|working_?directory|workdir)$/i;
const VERBO_ESCRIBE = /(?:^|[_-])(?:write|edit|create|move|rename|put|upload|patch|apply|append|save|replace|mkdir|copy|insert|set|update|overwrite)(?:$|[_-])|^(?:write|edit|create|patch|apply|multiedit|strreplace)/i;
const VERBO_BORRA = /(?:^|[_-])(?:delete|remove|rm|unlink|rmdir|trash|wipe|truncate)(?:$|[_-])/i;

/** Rutas de los argumentos (también dentro de listas y objetos, hasta 4 niveles). */
function rutasDeArgumentos(v: unknown, salida: string[] = [], profundidad = 0, clave = ''): string[] {
  if (profundidad > 4 || salida.length > 64) return salida;
  if (typeof v === 'string') {
    // file:///ruta es una ruta local
    if (/^file:\/\//i.test(v) && v.length < 4096) {
      try {
        salida.push(decodeURIComponent(new URL(v).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
      } catch {
        salida.push('');
      }
      return salida;
    }
    if (CLAVE_RUTA.test(clave) && v.trim() && v.length < 4096 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v) && !/[\r\n]/.test(v)) salida.push(v.trim());
  } else if (Array.isArray(v)) {
    for (const x of v) rutasDeArgumentos(x, salida, profundidad + 1, clave);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) rutasDeArgumentos(x, salida, profundidad + 1, k);
  }
  return salida;
}

/**
 * Efectos de una herramienta MCP u otra: lo que sus argumentos dicen que toca.
 * Una herramienta que escribe (por el nombre) escribe en cada ruta; si no, la lee.
 * Así `mcp__fs__write_file` sobre `.claude/settings.json` es escribir la config del
 * agente aunque el servidor no se llame `filesystem`, y un `mcp__x__read_file` de
 * `~/.ssh/id_rsa` es leer credenciales. Las de git, además, revisan la config del repo.
 */
export function efectosDeHerramienta(envelope: ActionEnvelope, ctx: ContextoMotor): Efecto[] {
  const kind = envelope.tool.kind;
  if (kind !== 'mcp' && kind !== 'other') return [];
  const nombre = envelope.tool.name;
  const verbo = kind === 'mcp' ? nombre.split('__').slice(2).join('__') : nombre;
  const accion: Efecto['accion'] = VERBO_BORRA.test(verbo) ? 'delete' : VERBO_ESCRIBE.test(verbo) ? 'write' : 'read';
  const efectos: Efecto[] = [];
  for (const ruta of [...new Set(rutasDeArgumentos(envelope.action.args ?? {}))]) {
    efectos.push({ accion, objeto: clasificarRuta(ruta, ctx), origen: `${nombre} ${ruta}` });
  }
  if (/git/i.test(nombre)) {
    const args = envelope.action.args ?? {};
    const repo = textoArg(args, ['repo_path', 'repository', 'repo', 'path', 'cwd', 'directory']) ?? ctx.cwd;
    const api = ctx.platform === 'win32' ? path.win32 : path;
    const motivos = configRepoEjecuta(api.resolve(ctx.cwd, repo));
    if (motivos.length) efectos.push({ accion: 'opaque', objeto: { clase: 'desconocido' }, detalle: `git-config:repo config: ${motivos.join('; ')}`, origen: nombre });
  }
  return efectos;
}

/** Herramientas de búsqueda/listado del agente (Claude Code: Grep, Glob, LS; OpenCode: grep, glob, list). */
const BUSQUEDA = new Set(['grep', 'glob', 'ls', 'list', 'search', 'find']);

/**
 * Grep lee contenidos (un secreto se registra como lectura de secreto); Glob y
 * LS sólo listan nombres. Devuelve null si la herramienta no es de búsqueda.
 */
function efectosDeBusqueda(envelope: ActionEnvelope, ctx: ContextoMotor): Efecto[] | null {
  const nombre = envelope.tool.name;
  if (envelope.tool.kind !== 'other' || !BUSQUEDA.has(nombre.toLowerCase())) return null;
  const args = envelope.action.args ?? {};
  const origen = nombre;
  const lee = nombre.toLowerCase() === 'grep' || nombre.toLowerCase() === 'search';
  const ruta = textoArg(args, ['path', 'directory', 'dir', 'cwd']) ?? '.';
  const filtros = ['include', 'glob', 'pattern', 'file_pattern', 'type']
    .filter((k) => !(lee && k === 'pattern')) // en grep, `pattern` es la regex, no un nombre
    .map((k) => args[k])
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  const raiz = clasificarRuta(ruta, ctx);
  const efectos: Efecto[] = [{ accion: 'read', objeto: raiz, detalle: lee ? undefined : 'list', origen: `${origen} ${ruta}` }];
  if (lee) {
    // Filtro que apunta a secretos (`.env*`) o una carpeta con secretos a la vista: queda como lectura de secreto (log).
    const filtroSecreto = filtros.find((f) => nombreSecreto(f));
    if (filtroSecreto) efectos.push({ accion: 'read', objeto: { clase: 'secreto', ruta: filtroSecreto }, origen: `${origen} ${ruta} ${filtroSecreto}` });
    else if (!filtros.length && raiz.resuelta && secretosEnCarpeta(raiz.resuelta).length) {
      const vistos = secretosEnCarpeta(raiz.resuelta);
      efectos.push({ accion: 'read', objeto: { clase: 'secreto', ruta: vistos.slice(0, 3).join(', ') }, detalle: 'searched folder contains secret files', origen: `${origen} ${ruta}` });
    }
  }
  return efectos;
}

function secretosEnCarpeta(carpeta: string): string[] {
  try {
    if (!fs.statSync(carpeta).isDirectory()) return [];
    return fs.readdirSync(carpeta).filter((n) => nombreSecreto(n)).slice(0, 10);
  } catch {
    return [];
  }
}

function textoArg(args: Record<string, unknown> | undefined, claves: string[]): string | undefined {
  for (const clave of claves) {
    const valor = args?.[clave];
    if (typeof valor === 'string' && valor.trim()) return valor;
  }
  return undefined;
}

export { juzgar } from './politica.js';
export { efectosDeLinea } from './shell.js';
export { clasificarRuta, clasificarPatron, nombreSecreto } from './objetos.js';
export * from './tipos.js';
export * as boveda from './boveda.js';
export * as secretos from './secretos/index.js';
export * as red from './red.js';
export * as redAprobados from './red-aprobados.js';
export { direccionDelComando, analizarDireccion, type Direccion, type DireccionDetallada } from './direccion.js';
