/**
 * ¿Lo que sale por la red tiene forma de secreto? (Bloque 2 de "red fuera del sandbox").
 *
 * Mandar algo con forma de secreto, o leer una ruta sensible en un comando de red,
 * pide aprobación aunque el host esté permitido: `api.github.com` está en la lista
 * base porque git lo necesita, y por eso mismo es el mejor camino de salida (un gist).
 *
 * Señales, sin repetir nunca el valor:
 *   - una ruta sensible nombrada en la línea (`.env`, `id_rsa`, `~/.aws/credentials`...);
 *   - una variable con nombre de secreto (`$GITHUB_TOKEN`) en un comando de red
 *     (cuerpo, header, URL: todos viajan);
 *   - el contenido de un archivo que el comando manda (`-d @x`, `-T x`, `-InFile x`,
 *     `--post-file=x`) revisado con las reglas de gitleaks y sus variantes decodificadas.
 * Un secreto literal en la línea de comando ya lo marca `motor.secret-in-command`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { leer } from '../lector/index.js';
import type { DireccionDetallada } from './direccion.js';
import { variablesSecretas } from './red.js';
import { detectarSecretos } from './secretos/detector.js';
import { variantes } from './secretos/variantes.js';

export interface SenalSecreto {
  /** Qué se detectó: "ruta sensible .env", "variable GITHUB_TOKEN", "regla gitleaks github-pat". */
  que: string;
  /** Dónde: "argumento de curl", "archivo enviado payload.json", "etapa anterior de la tubería". */
  donde: string;
}

/**
 * Rutas sensibles: `.env`, `.env.*`, `id_rsa`, `id_ed25519`, `.ssh/`, `.aws/credentials`,
 * `.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`,
 * `.git-credentials`, `*.pem`, `*.key`, `.docker/config.json`.
 */
export const RUTAS_SENSIBLES: readonly string[] = [
  '.env', '.env.*', 'id_rsa', 'id_ed25519', '.ssh/', '.aws/credentials', '.npmrc', '.pypirc', '.netrc',
  'credentials.json', 'service-account*.json', '.git-credentials', '*.pem', '*.key', '.docker/config.json',
];

const NOMBRES = new Set(['.env', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', '.pypirc', '.netrc', '.pgpass', 'credentials.json', '.git-credentials']);

/** Si `texto` nombra una ruta sensible, devuelve cuál (la ruta tal como se escribió, recortada). */
export function rutaSensible(texto: string): string | null {
  // Valores con forma de `campo=@ruta`, `@ruta`, `<ruta`, `--opcion=ruta`.
  const candidatos = new Set<string>();
  const t = texto.trim();
  if (!t || t.length > 4096) return null;
  // Una URL no es una ruta local (curl -O https://x/ca.pem descarga, no lee un secreto).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null;
  candidatos.add(t);
  for (const m of t.matchAll(/(?:^|[=@<:\s'"(])([~.\w/\\-][^\s'"=@<;|&()]*)/g)) candidatos.add(m[1]);
  for (const c0 of candidatos) {
    const c = c0.replace(/^[@<]/, '').replace(/[;,)]+$/, '').replace(/\\/g, '/');
    if (!c) continue;
    const base = c.split('/').pop()!.toLowerCase();
    const minus = c.toLowerCase();
    if (NOMBRES.has(base) || base.startsWith('.env.') || /^service-account.*\.json$/.test(base) || /\.(?:pem|key)$/.test(base) || /(?:^|\/)\.ssh\//.test(minus) || /(?:^|\/)\.ssh$/.test(minus) || /(?:^|\/)\.aws\/credentials$/.test(minus) || /(?:^|\/)\.docker\/config\.json$/.test(minus)) {
      return c.length > 80 ? `${c.slice(0, 77)}...` : c;
    }
  }
  return null;
}

const MAX_CUERPO = 1024 * 1024;
const PRESUPUESTO_MS = 250;

/**
 * Señales de secreto de una línea que usa la red. `det` es la dirección ya calculada
 * (de ahí salen los archivos y textos del cuerpo). `cwd` resuelve las rutas relativas.
 */
export function senalesDeSecreto(comando: string, det: DireccionDetallada, cwd: string): SenalSecreto[] {
  const senales: SenalSecreto[] = [];
  const agregar = (s: SenalSecreto) => {
    if (!senales.some((x) => x.que === s.que && x.donde === s.donde)) senales.push(s);
  };
  // 1. Rutas sensibles en cualquier comando de la línea (cat .env | curl, -d @.env, -InFile .env, scp id_rsa).
  let lectura;
  try {
    lectura = leer(comando);
  } catch {
    lectura = null;
  }
  if (lectura) {
    for (const n of lectura.invocaciones) {
      const inv = n.invocacion;
      const nombre = inv.programa || 'command';
      for (const a of inv.args) {
        const r = rutaSensible(a.texto);
        if (r) agregar({ que: `sensitive path ${r}`, donde: `argument of ${nombre}` });
      }
      for (const red of inv.redirecciones) {
        if (red.operador === '<' || red.operador === '<>') {
          const r = rutaSensible(red.destino.texto);
          if (r) agregar({ que: `sensitive path ${r}`, donde: `input of ${nombre}` });
        }
      }
      if (inv.codigo) {
        const r = rutaSensible(inv.codigo.fuente);
        if (r) agregar({ que: `sensitive path ${r}`, donde: `inline ${inv.codigo.lenguaje} code` });
      }
    }
  } else {
    const r = rutaSensible(comando);
    if (r) agregar({ que: `sensitive path ${r}`, donde: 'command line' });
  }
  for (const archivo of det.cuerpo.archivos) {
    const r = rutaSensible(archivo);
    if (r) agregar({ que: `sensitive path ${r}`, donde: 'file sent as the request body' });
  }
  // 2. Variables con nombre de secreto: en una línea con red, viajan (cuerpo, header o URL).
  const vars = variablesSecretas(comando);
  if (vars.length) agregar({ que: `secret-named variable${vars.length > 1 ? 's' : ''} ${vars.slice(0, 3).join(', ')}`, donde: 'arguments of a network command' });
  // 3. Contenido de los archivos que se mandan (sólo si el comando manda).
  if (det.direccion === 'manda') {
    const inicio = performance.now();
    for (const archivo of det.cuerpo.archivos.slice(0, 8)) {
      if (rutaSensible(archivo)) continue;
      const absoluta = path.resolve(cwd, archivo.replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
      let contenido: string;
      try {
        const st = fs.statSync(absoluta);
        if (!st.isFile()) continue;
        if (st.size > MAX_CUERPO) {
          agregar({ que: `a body file larger than ${MAX_CUERPO / 1024} KiB that was not scanned`, donde: `file sent ${archivo}` });
          continue;
        }
        contenido = fs.readFileSync(absoluta, 'utf8');
      } catch {
        continue;
      }
      const resta = () => PRESUPUESTO_MS - (performance.now() - inicio);
      if (resta() <= 0) {
        agregar({ que: 'a body file that could not be scanned in time', donde: `file sent ${archivo}` });
        continue;
      }
      let r = detectarSecretos(contenido, { ruta: archivo, maxHallazgos: 3, presupuestoMs: Math.min(150, resta()) });
      let como = '';
      if (!r.hallazgos.length && !r.incompleto) {
        for (const v of variantes(contenido)) {
          if (resta() <= 0) break;
          const rv = detectarSecretos(v.texto, { ruta: archivo, maxHallazgos: 3, presupuestoMs: Math.min(100, resta()) });
          if (rv.hallazgos.length) {
            r = rv;
            como = ` after decoding ${v.como}`;
            break;
          }
        }
      }
      if (r.hallazgos.length) {
        const reglas = [...new Set(r.hallazgos.map((h) => h.regla))].slice(0, 3).join(', ');
        agregar({ que: `gitleaks rule ${reglas}${como}`, donde: `file sent ${archivo}` });
      } else if (r.incompleto) {
        agregar({ que: 'a body file whose secret scan did not finish', donde: `file sent ${archivo}` });
      }
    }
  }
  return senales;
}

/** Resumen de una línea para el mensaje de aprobación (sin valores). */
export function describirSenales(senales: SenalSecreto[]): string {
  return senales.slice(0, 3).map((s) => `${s.que} (${s.donde})`).join('; ') + (senales.length > 3 ? `; +${senales.length - 3} more` : '');
}
