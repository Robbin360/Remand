/**
 * Dirección del tráfico de red de un comando de shell: ¿sólo trae datos (`lee`), saca
 * datos del equipo (`manda`) o no se puede saber sin ejecutarlo (`no-se`)?
 *
 * La red fuera del sandbox se decide con tres cosas y no con una: esta dirección, si
 * lo que sale tiene forma de secreto (red.ts / secretos) y si el host está permitido.
 * Lo que no se puede determinar es `no-se`, y `no-se` nunca termina en permiso.
 *
 * Reglas (una línea con varios comandos: basta uno que mande para que la línea mande;
 * si ninguno manda y alguno es `no-se`, la línea es `no-se`):
 * - curl: `-d`, `--data*`, `--json`, `-F`, `--form*`, `-T`, `--upload-file` y `-X`/`--request`
 *   con POST, PUT, PATCH o DELETE mandan. `-G`/`--get` vuelve lectura a `-d` (va en la URL).
 *   `-I`/`--head`, `-O`, `-o` sin cuerpo leen. `-d @-` en una tubería manda lo que entra.
 * - wget: `--post-data`, `--post-file`, `--body-data`, `--body-file` y `--method` de escritura mandan.
 * - git: `push` y `send-pack` mandan; `clone`, `fetch`, `pull`, `ls-remote` leen.
 * - ssh, scp, sftp, rsync, nc, telnet (y parientes) mandan: abren un canal hacia afuera.
 * - PowerShell: `Invoke-WebRequest`/`iwr`/`Invoke-RestMethod`/`irm` con `-Method` de escritura,
 *   `-Body`, `-InFile` o `-Form` mandan; sin cuerpo leen. `curl` en PowerShell 5.1 es un
 *   alias de `Invoke-WebRequest`: se resuelve por el nombre real del ejecutable
 *   (`curl.exe` es curl) y, si no, por la forma de los parámetros (`-Uri`, `-Method`...).
 * - `no-se`: sustitución de comandos o subshell alrededor de un comando de red, host (o URL)
 *   en una variable, nombre del programa dinámico, un script que no se puede leer, código
 *   en línea que usa la red, o una línea que el lector no pudo separar.
 */
import fs from 'node:fs';
import path from 'node:path';
import { leer, SHELLS } from '../lector/index.js';
import type { Invocacion, NodoInvocacion, Palabra } from '../lector/index.js';
import { familiaInterprete } from '../lector/interpretes.js';

export type Direccion = 'lee' | 'manda' | 'no-se';

export interface DireccionDetallada {
  direccion: Direccion;
  /** Por qué: una entrada por comando que decidió (`curl -d`, `git push`, `host en variable`...). */
  motivos: string[];
  /** Hay al menos un comando que usa la red. */
  red: boolean;
  /**
   * Lo que el comando manda, para revisarlo: archivos (`@.env`, `-T x`, `-InFile y`),
   * textos de cuerpo (`-d 'a=1'`, `-Body ...`) y, en una tubería, lo que lee la etapa anterior.
   */
  cuerpo: { archivos: string[]; textos: string[]; stdin: boolean };
}

export interface OpcionesDireccion {
  /** La línea la corre PowerShell (curl/wget son alias de Invoke-WebRequest en 5.1). */
  powershell?: boolean;
  /** Carpeta para leer scripts locales (`bash ./x.sh`). Sin ella, un script es `no-se`. */
  cwd?: string;
  /** Profundidad interna al abrir scripts y `powershell -Command`. */
  profundidad?: number;
}

const METODOS_ESCRITURA = /^(?:post|put|patch|delete)$/i;

/** Programas que abren un canal hacia afuera: lo que viaja no se puede acotar. */
const CANALES = new Set(['ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'lftp', 'mosh', 'sshpass']);
const CURL = new Set(['curl']);
const WGET = new Set(['wget', 'wget2']);
const HTTPIE = new Set(['http', 'https', 'httpie', 'xh', 'xhs']);
const IWR = new Set(['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const SOLO_LECTURA = new Set(['aria2c', 'dig', 'nslookup', 'host', 'drill', 'kdig', 'ping', 'ping6', 'traceroute', 'tracepath', 'whois', 'resolve-dnsname']);
const GIT_MANDA = new Set(['push', 'send-pack']);
const GIT_LEE = new Set(['clone', 'fetch', 'pull', 'ls-remote', 'remote', 'submodule', 'archive']);
const NPM = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NPM_MANDA = new Set(['publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'access', 'adduser', 'login', 'token', 'star', 'unstar', 'team', 'org', 'hook', 'profile']);

/** Flags de curl que consumen el siguiente argumento (para no leer su valor como URL). */
const CURL_CON_VALOR = new Set([
  '-H', '--header', '-o', '--output', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-x', '--proxy', '-b', '--cookie', '-c', '--cookie-jar',
  '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '-r', '--range', '-E', '--cert', '--key', '--cacert', '--capath', '-K', '--config',
  '--retry', '--retry-delay', '--retry-max-time', '-z', '--time-cond', '--resolve', '--connect-to', '--interface', '--limit-rate', '-y', '-Y',
  '--speed-time', '--speed-limit', '--max-filesize', '--max-redirs', '--oauth2-bearer', '--netrc-file', '--output-dir', '--url', '-D', '--dump-header',
  '--trace', '--trace-ascii', '--stderr', '--unix-socket', '--abstract-unix-socket', '-P', '--ftp-port', '-Q', '--quote', '--mail-from', '--mail-rcpt',
  '--aws-sigv4', '--variable', '--expand-url', '--proto', '--proto-redir', '--dns-servers', '--doh-url', '--preproxy', '--proxy-user', '-U',
]);
const CURL_ENVIO_CON_VALOR = new Set(['-d', '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode', '--json', '-F', '--form', '--form-string', '-T', '--upload-file']);
/** Letras de flags cortos de curl que llevan valor (en un grupo como `-sSd x`, la última consume el siguiente argumento). */
const CURL_LETRAS_VALOR = new Set(['H', 'o', 'u', 'A', 'e', 'x', 'b', 'c', 'm', 'w', 'r', 'E', 'K', 'z', 'y', 'Y', 'D', 'P', 'Q', 'U', 'd', 'F', 'T', 'X']);

/** Un comando de red en código en línea (python -c, node -e...). */
const RED_EN_CODIGO = /https?:\/\/|\bsocket\b|\brequests\.|\burllib|\bhttpx\b|\bfetch\s*\(|\bhttps?\.(?:request|get)\b|\bnet\.(?:connect|createConnection)|XMLHttpRequest|Net::HTTP|LWP::|\bcurl_exec|Invoke-(?:WebRequest|RestMethod)|\bWebClient\b|\bHttpClient\b|\bTcpClient\b/i;

export function direccionDelComando(comando: string, opciones: OpcionesDireccion = {}): Direccion {
  return analizarDireccion(comando, opciones).direccion;
}

export function analizarDireccion(comando: string, opciones: OpcionesDireccion = {}): DireccionDetallada {
  const salida: DireccionDetallada = { direccion: 'lee', motivos: [], red: false, cuerpo: { archivos: [], textos: [], stdin: false } };
  const profundidad = opciones.profundidad ?? 0;
  if (profundidad > 4) return { ...salida, direccion: 'no-se', motivos: ['demasiado anidado'] };
  let lectura;
  try {
    lectura = leer(comando);
  } catch {
    return { ...salida, direccion: 'no-se', motivos: ['no se pudo leer la línea'] };
  }
  let manda = false;
  let noSe = false;
  const nota = (m: string) => {
    if (!salida.motivos.includes(m)) salida.motivos.push(m);
  };
  const hayRedEnLinea = lectura.invocaciones.some((n) => esDeRed(n.invocacion, opciones));

  for (const nodo of lectura.invocaciones) {
    const inv = nodo.invocacion;
    const r = direccionDeInvocacion(inv, nodo, opciones, profundidad);
    if (r.red) salida.red = true;
    salida.cuerpo.archivos.push(...r.cuerpo.archivos);
    salida.cuerpo.textos.push(...r.cuerpo.textos);
    if (r.cuerpo.stdin) salida.cuerpo.stdin = true;
    if (r.direccion === 'manda') {
      manda = true;
      for (const m of r.motivos) nota(m);
    } else if (r.direccion === 'no-se') {
      noSe = true;
      for (const m of r.motivos) nota(m);
    }
    // Sustitución o subshell alrededor de un comando de red: lo que sale o a dónde va
    // se arma al ejecutar.
    if (r.red && (nodo.via === 'sustitucion' || nodo.via === 'grupo')) {
      noSe = true;
      nota(nodo.via === 'sustitucion' ? `${inv.programa} dentro de una sustitución de comandos` : `${inv.programa} dentro de un subshell`);
    }
  }
  // Una sustitución en la línea de un comando de red (curl "https://$(cat host)/x").
  if (hayRedEnLinea && lectura.invocaciones.some((n) => n.via === 'sustitucion')) {
    noSe = true;
    nota('sustitución de comandos en una línea con red');
  }
  if (lectura.problemas.length && (hayRedEnLinea || !lectura.invocaciones.length)) {
    noSe = true;
    nota('la línea no se pudo separar en comandos');
  }
  salida.direccion = manda ? 'manda' : noSe ? 'no-se' : 'lee';
  if (manda || noSe) salida.red = salida.red || hayRedEnLinea;
  return salida;
}

function esDeRed(inv: Invocacion, opciones: OpcionesDireccion): boolean {
  const p = inv.programa;
  if (CURL.has(p) || WGET.has(p) || HTTPIE.has(p) || IWR.has(p) || CANALES.has(p) || SOLO_LECTURA.has(p)) return true;
  if (opciones.powershell && p === 'wget') return true;
  if (p === 'git') {
    const sub = subcomandoGit(inv.args.map((a) => a.texto));
    return GIT_MANDA.has(sub ?? '') || GIT_LEE.has(sub ?? '');
  }
  if (NPM.has(p)) return NPM_MANDA.has(inv.args.find((a) => !a.texto.startsWith('-'))?.texto ?? '');
  return false;
}

interface Resultado {
  direccion: Direccion;
  motivos: string[];
  red: boolean;
  cuerpo: { archivos: string[]; textos: string[]; stdin: boolean };
}

function resultado(direccion: Direccion, motivo?: string, red = true): Resultado {
  return { direccion, motivos: motivo ? [motivo] : [], red, cuerpo: { archivos: [], textos: [], stdin: false } };
}

function direccionDeInvocacion(inv: Invocacion, nodo: NodoInvocacion, opciones: OpcionesDireccion, profundidad: number): Resultado {
  const p = inv.programa;
  if (inv.nombreDinamico) return resultado('no-se', 'el nombre del programa se conoce al ejecutar', false);
  // powershell -Command "...": se lee el código como PowerShell.
  if (inv.codigo) {
    if (inv.codigo.lenguaje === 'powershell') {
      const r = analizarDireccion(inv.codigo.fuente, { ...opciones, powershell: true, profundidad: profundidad + 1 });
      return { direccion: r.direccion, motivos: r.motivos, red: r.red, cuerpo: r.cuerpo };
    }
    if (RED_EN_CODIGO.test(inv.codigo.fuente)) return resultado('no-se', `código en línea de ${inv.codigo.lenguaje} que usa la red`);
    return resultado('lee', undefined, false);
  }
  if (inv.script) return direccionDeScript(inv.script, inv.programa, opciones, profundidad);
  // `./deploy.sh`, `../x.ps1`: el programa es un archivo del proyecto.
  const original = inv.nombreOriginal;
  if (original && /^\.{1,2}[\\/]/.test(original.texto)) return direccionDeScript(original, '', opciones, profundidad);
  const t = inv.args.map((a) => a.texto);

  if (p === 'curl' && opciones.powershell && !esCurlReal(inv) && pareceIwr(t)) return direccionIwr(inv, 'curl (alias de Invoke-WebRequest)');
  if (p === 'curl' && !opciones.powershell && pareceIwr(t) && !t.some((a) => CURL_ENVIO_CON_VALOR.has(a))) return direccionIwr(inv, 'curl (alias de Invoke-WebRequest)');
  if (p === 'wget' && opciones.powershell && pareceIwr(t)) return direccionIwr(inv, 'wget (alias de Invoke-WebRequest)');
  if (CURL.has(p)) return direccionCurl(inv, nodo);
  if (WGET.has(p)) return direccionWget(inv);
  if (HTTPIE.has(p)) return direccionHttpie(inv, nodo);
  if (IWR.has(p)) return direccionIwr(inv, p);
  if (CANALES.has(p)) {
    const r = resultado('manda', `${p} abre un canal hacia otro equipo`);
    if (dinamicoPosicional(inv.args, new Set(['-i', '-p', '-P', '-o', '-l', '-e', '-F', '-J', '-L', '-R', '-D', '-W', '-b', '-c', '-m', '-O', '-S', '-w']))) r.motivos.push('host en una variable');
    for (const red of inv.redirecciones) if (red.operador === '<') r.cuerpo.archivos.push(red.destino.texto);
    if (p === 'scp' || p === 'rsync' || p === 'sftp') {
      const rutas = t.filter((a) => !a.startsWith('-'));
      if (rutas.some((r2) => /^[\w.-]*@?[\w.-]+:/.test(r2))) for (const r2 of rutas.slice(0, -1)) if (!/^[\w.-]*@?[\w.-]+:/.test(r2)) r.cuerpo.archivos.push(r2);
    }
    if (nodo.posicion > 0) r.cuerpo.stdin = true;
    return r;
  }
  if (SOLO_LECTURA.has(p)) return resultado('lee');
  if (p === 'git') {
    const sub = subcomandoGit(t);
    if (sub && GIT_MANDA.has(sub)) return resultado('manda', `git ${sub}`);
    if (sub && GIT_LEE.has(sub)) {
      if (dinamicoPosicional(inv.args.slice(inv.args.findIndex((a) => a.texto === sub) + 1), new Set(['-b', '--branch', '--depth', '-o', '--origin', '-j', '--jobs', '--reference', '--filter', '-c', '--config', '--upload-pack', '-u']))) {
        return resultado('no-se', `git ${sub} con el remoto en una variable`);
      }
      return resultado('lee');
    }
    return resultado('lee', undefined, false);
  }
  if (NPM.has(p)) {
    const sub = t.find((a) => !a.startsWith('-'));
    if (sub && NPM_MANDA.has(sub)) return resultado('manda', `${p} ${sub}`);
    return resultado('lee', undefined, false);
  }
  // Un shell que lee stdin (`... | bash`) o un intérprete sin script: lo maneja el motor (remote_code / opaco).
  return resultado('lee', undefined, false);
}

/** `curl.exe` es el curl de verdad aunque la línea la corra PowerShell. */
function esCurlReal(inv: Invocacion): boolean {
  const original = inv.nombreOriginal?.texto ?? '';
  return /\.exe$/i.test(original);
}

/** Parámetros con forma de PowerShell (`-Uri`, `-Method`, `-Body`, `-OutFile`...). */
function pareceIwr(t: string[]): boolean {
  return t.some((a) => /^-(?:uri|method|body|infile|outfile|headers|usebasicparsing|contenttype|form|websession|sessionvariable|usedefaultcredentials|credential)(?::|$)/i.test(a));
}

/** Nombre de parámetro de PowerShell (acepta prefijos no ambiguos y `-Param:valor`). */
function paramPs(arg: string, nombre: string, minimo = 2): { es: boolean; valor?: string } {
  const m = /^-([A-Za-z]+)(?::(.*))?$/s.exec(arg);
  if (!m) return { es: false };
  const p = m[1].toLowerCase();
  if (p.length < minimo || !nombre.startsWith(p)) return { es: false };
  return { es: true, valor: m[2] };
}

function direccionIwr(inv: Invocacion, nombre: string): Resultado {
  const t = inv.args.map((a) => a.texto);
  const r = resultado('lee');
  let manda: string | undefined;
  for (let i = 0; i < t.length; i++) {
    const a = t[i];
    const sig = t[i + 1];
    const metodo = paramPs(a, 'method', 2);
    if (metodo.es) {
      const v = metodo.valor ?? sig ?? '';
      if (METODOS_ESCRITURA.test(v.replace(/^['"]|['"]$/g, ''))) manda = `${nombre} -Method ${v}`;
      continue;
    }
    const custom = paramPs(a, 'custommethod', 2);
    if (custom.es) {
      manda = `${nombre} -CustomMethod`;
      continue;
    }
    if (paramPs(a, 'body', 2).es) {
      manda = `${nombre} -Body`;
      const v = paramPs(a, 'body').valor ?? sig;
      if (v !== undefined) r.cuerpo.textos.push(v);
      continue;
    }
    if (paramPs(a, 'infile', 3).es) {
      manda = `${nombre} -InFile`;
      const v = paramPs(a, 'infile', 3).valor ?? sig;
      if (v) r.cuerpo.archivos.push(v);
      continue;
    }
    if (paramPs(a, 'form', 3).es) {
      manda = `${nombre} -Form`;
      const v = paramPs(a, 'form', 3).valor ?? sig;
      if (v !== undefined) r.cuerpo.textos.push(v);
      continue;
    }
  }
  if (manda) return { ...r, direccion: 'manda', motivos: [manda] };
  // Sin cuerpo: lectura, salvo que la URL venga de una variable.
  const uriIdx = t.findIndex((a) => paramPs(a, 'uri', 2).es);
  const uri = uriIdx >= 0 ? inv.args[uriIdx + 1] : inv.args.find((a) => !a.texto.startsWith('-'));
  if (uri?.dinamica) return { ...r, direccion: 'no-se', motivos: [`${nombre} con la URL en una variable`] };
  return r;
}

function direccionCurl(inv: Invocacion, nodo: NodoInvocacion): Resultado {
  const t = inv.args.map((a) => a.texto);
  const r = resultado('lee');
  let get = false;
  let metodo: string | undefined;
  const envio: string[] = [];
  const subida: string[] = [];
  const posicionales: Palabra[] = [];
  for (let i = 0; i < t.length; i++) {
    const a = t[i];
    const sig = t[i + 1];
    if (a === '--') {
      posicionales.push(...inv.args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [nombre, valorIgual] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
      const valor = valorIgual ?? sig;
      const consume = valorIgual === undefined;
      if (nombre === '--get') get = true;
      else if (nombre === '--request') {
        metodo = valor;
        if (consume) i++;
      } else if (nombre === '--upload-file') {
        subida.push(`${nombre}`);
        if (valor !== undefined) agregarCuerpo(r, valor, true);
        if (consume) i++;
      } else if (CURL_ENVIO_CON_VALOR.has(nombre)) {
        envio.push(nombre);
        if (valor !== undefined) agregarCuerpo(r, valor, nombre.startsWith('--form') ? false : true, nombre.startsWith('--form'));
        if (consume) i++;
      } else if (nombre === '--url') {
        if (valor !== undefined) posicionales.push(inv.args[consume ? i + 1 : i]);
        if (consume) i++;
      } else if (CURL_CON_VALOR.has(nombre) && consume) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      // Grupo de flags cortos: -sSL, -XPOST, -dfoo, -sSd x
      for (let k = 1; k < a.length; k++) {
        const letra = a[k];
        if (letra === 'G') get = true;
        if (CURL_LETRAS_VALOR.has(letra)) {
          const resto = a.slice(k + 1);
          const valor = resto !== '' ? resto : sig;
          if (resto === '') i++;
          if (letra === 'X') metodo = valor;
          else if (letra === 'd') {
            envio.push('-d');
            if (valor !== undefined) agregarCuerpo(r, valor, true);
          } else if (letra === 'F') {
            envio.push('-F');
            if (valor !== undefined) agregarCuerpo(r, valor, false, true);
          } else if (letra === 'T') {
            subida.push('-T');
            if (valor !== undefined) agregarCuerpo(r, valor, true);
          }
          break;
        }
      }
      continue;
    }
    posicionales.push(inv.args[i]);
  }
  for (const red of inv.redirecciones) if (red.operador === '<' && (envio.length || subida.length)) r.cuerpo.archivos.push(red.destino.texto);
  const metodoEscritura = metodo !== undefined && METODOS_ESCRITURA.test(metodo.replace(/^['"]|['"]$/g, ''));
  const formSubida = envio.filter((f) => /^(?:-F|--form|--form-string|--json)$/.test(f));
  const soloData = envio.filter((f) => !/^(?:-F|--form|--form-string|--json)$/.test(f));
  if (r.cuerpo.stdin && nodo.posicion === 0) r.cuerpo.stdin = false;
  if (subida.length) return { ...r, direccion: 'manda', motivos: [`curl ${subida[0]}`] };
  if (formSubida.length) return { ...r, direccion: 'manda', motivos: [`curl ${formSubida[0]}`] };
  if (metodoEscritura) return { ...r, direccion: 'manda', motivos: [`curl -X ${metodo}`] };
  if (soloData.length && !get) return { ...r, direccion: 'manda', motivos: [`curl ${soloData[0]}`] };
  if (soloData.length && get) {
    // -G: los datos van en la query de la URL; siguen siendo lectura, pero se revisan igual.
    r.motivos.push('curl -G (los datos van en la URL)');
  }
  if (posicionales.some((pal) => pal?.dinamica)) return { ...r, direccion: 'no-se', motivos: ['curl con el host o la URL en una variable'] };
  return r;
}

/** Registra lo que manda un `-d`/`-F`/`-T`: un archivo (`@x`, `-T x`), stdin (`@-`, `-T -`) o el texto. */
function agregarCuerpo(r: Resultado, valor: string, arroba: boolean, form = false): void {
  if (form) {
    const m = /=([@<])(.*)$/s.exec(valor);
    if (m) {
      const ruta = m[2].split(';')[0];
      if (ruta === '-') r.cuerpo.stdin = true;
      else r.cuerpo.archivos.push(ruta);
      return;
    }
    r.cuerpo.textos.push(valor);
    return;
  }
  if (arroba && valor.startsWith('@')) {
    if (valor === '@-') r.cuerpo.stdin = true;
    else r.cuerpo.archivos.push(valor.slice(1));
    return;
  }
  if (valor === '-' || valor === '.') {
    r.cuerpo.stdin = true;
    return;
  }
  // --upload-file x, -T x
  if (arroba && !valor.includes('=') && !valor.includes('{') && /^[\w./~-]+$/.test(valor) && /\.|\//.test(valor)) {
    r.cuerpo.archivos.push(valor);
  }
  r.cuerpo.textos.push(valor);
}

function direccionWget(inv: Invocacion): Resultado {
  const t = inv.args.map((a) => a.texto);
  const r = resultado('lee');
  let manda: string | undefined;
  for (let i = 0; i < t.length; i++) {
    const a = t[i];
    const m = /^--(post-data|post-file|body-data|body-file|method)(?:=(.*))?$/s.exec(a);
    if (!m) continue;
    const valor = m[2] ?? t[i + 1];
    if (m[2] === undefined) i++;
    if (m[1] === 'method') {
      if (valor && METODOS_ESCRITURA.test(valor)) manda = `wget --method=${valor}`;
      continue;
    }
    manda = `wget --${m[1]}`;
    if (valor === undefined) continue;
    if (m[1].endsWith('file')) {
      if (valor === '-' || valor === '/dev/stdin') r.cuerpo.stdin = true;
      else r.cuerpo.archivos.push(valor);
    } else r.cuerpo.textos.push(valor);
  }
  if (manda) return { ...r, direccion: 'manda', motivos: [manda] };
  const conValor = new Set(['-O', '--output-document', '-o', '--output-file', '-P', '--directory-prefix', '-U', '--user-agent', '--header', '-e', '--execute', '-t', '--tries', '-T', '--timeout', '-w', '--wait', '-l', '--level', '-A', '-R', '--accept', '--reject', '-i', '--input-file']);
  if (dinamicoPosicional(inv.args, conValor)) return { ...r, direccion: 'no-se', motivos: ['wget con el host o la URL en una variable'] };
  return r;
}

function direccionHttpie(inv: Invocacion, _nodo: NodoInvocacion): Resultado {
  const t = inv.args.map((a) => a.texto);
  const r = resultado('lee');
  const pos = t.filter((a) => !a.startsWith('-'));
  if (pos[0] && METODOS_ESCRITURA.test(pos[0])) return { ...r, direccion: 'manda', motivos: [`${inv.programa} ${pos[0]}`] };
  if (t.some((a) => a === '-f' || a === '--form' || a === '--multipart' || a === '--raw' || a.startsWith('--raw='))) return { ...r, direccion: 'manda', motivos: [`${inv.programa} con cuerpo`] };
  // Elementos de cuerpo: campo=valor, campo:=json, campo@archivo (`==` es query y `:` header).
  const items = pos.slice(1).filter((a) => /^[^=:@]+(?::=@?|=@?|@)/.test(a) && !/^[^=:@]+==/.test(a));
  if (items.length) {
    for (const it of items) {
      const m = /@(.+)$/.exec(it);
      if (m) r.cuerpo.archivos.push(m[1]);
      else r.cuerpo.textos.push(it);
    }
    return { ...r, direccion: 'manda', motivos: [`${inv.programa} con campos de cuerpo`] };
  }
  if (inv.args.some((a) => a.dinamica && !a.texto.startsWith('-'))) return { ...r, direccion: 'no-se', motivos: [`${inv.programa} con la URL en una variable`] };
  return r;
}

/** Argumento posicional (no flag ni valor de flag) dinámico: host o URL que se conoce al ejecutar. */
function dinamicoPosicional(args: Palabra[], conValor: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i].texto;
    if (a.startsWith('-')) {
      if (conValor.has(a)) i++;
      continue;
    }
    if (args[i].dinamica) return true;
  }
  return false;
}

/** Subcomando de git saltando las opciones globales (`-C ruta`, `-c k=v`, `--git-dir=...`). */
export function subcomandoGit(t: string[]): string | undefined {
  for (let i = 0; i < t.length; i++) {
    const a = t[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path' || a === '--config-env') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a.toLowerCase();
  }
  return undefined;
}

/** Un script local: si es de shell y se puede leer, se clasifica su contenido; si no, `no-se`. */
function direccionDeScript(ruta: Palabra, programa: string, opciones: OpcionesDireccion, profundidad: number): Resultado {
  if (ruta.dinamica || !opciones.cwd) return resultado('no-se', `script ${ruta.texto} (no se puede leer antes de correrlo)`, false);
  const absoluta = path.resolve(opciones.cwd, ruta.texto);
  const lenguaje = programa ? familiaInterprete(programa) : null;
  const esShell = SHELLS.has(programa) || (!lenguaje && /\.(?:sh|bash|zsh)$/i.test(absoluta));
  const esPs = lenguaje === 'powershell' || /\.ps1$/i.test(absoluta);
  let contenido: string;
  try {
    const st = fs.statSync(absoluta);
    if (!st.isFile() || st.size > 256 * 1024) return resultado('no-se', `script ${ruta.texto} (no se puede leer)`, false);
    contenido = fs.readFileSync(absoluta, 'utf8');
  } catch {
    return resultado('no-se', `script ${ruta.texto} (no se puede leer)`, false);
  }
  if (!esShell && !esPs && !/^#!.*\b(?:ba|z|da|k)?sh\b/.test(contenido)) {
    return RED_EN_CODIGO.test(contenido) || /\b(?:curl|wget)\b/.test(contenido) ? resultado('no-se', `script ${ruta.texto} usa la red`, true) : resultado('lee', undefined, false);
  }
  const r = analizarDireccion(contenido, { ...opciones, powershell: esPs || opciones.powershell, profundidad: profundidad + 1 });
  return { direccion: r.direccion, motivos: r.motivos.map((m) => `${ruta.texto}: ${m}`), red: r.red, cuerpo: r.cuerpo };
}
