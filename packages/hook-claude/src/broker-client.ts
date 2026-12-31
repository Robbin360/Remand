/**
 * Cliente del proceso de Remand que corre FUERA de `remand sandbox`, a través del
 * proxy HTTP de srt. El hook sólo reenvía `pre`/`post` y la salida del binario del
 * host; la bóveda pide un valor por referencia y el host vuelve a juzgar el comando
 * exacto `remand run -- ...` antes de entregarlo. Si el broker no responde, se
 * bloquea (fail-closed).
 */
// node:http se carga sólo al hablar con el broker: importarlo arriba le costaba
// ~25 ms de arranque a cada llamada del hook, que casi nunca corre dentro del sandbox.
import type { IncomingMessage } from 'node:http';

export interface SalidaHook {
  code: number;
  stdout: string;
  stderr: string;
}

export function brokerDisponible(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.REMAND_BROKER_URL && env.REMAND_BROKER_TOKEN);
}

function leerStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let texto = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { texto += c; });
    process.stdin.on('end', () => resolve(texto));
    process.stdin.on('error', reject);
  });
}

async function pedir(destino: URL, cuerpo: string, env: NodeJS.ProcessEnv, proxy: URL | undefined, timeoutMs: number): Promise<unknown> {
  const { default: http } = await import('node:http');
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      host: destino.host,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(cuerpo)),
      authorization: `Bearer ${env.REMAND_BROKER_TOKEN}`,
    };
    if (proxy && (proxy.username || proxy.password)) {
      headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
    }
    const req = http.request(
      proxy
        ? // Por proxy: URL absoluta; el proxy de srt la reenvía al broker del equipo.
          { hostname: proxy.hostname, port: proxy.port || '80', method: 'POST', path: destino.href, headers, timeout: timeoutMs }
        : // Directo: el broker escucha en loopback dentro del rango que el WFP permite.
          { hostname: destino.hostname, port: destino.port || '80', method: 'POST', path: `${destino.pathname}${destino.search}`, headers, timeout: timeoutMs },
      (res: IncomingMessage) => {
        let texto = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { texto += c; });
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) {
              // Diagnóstico: destino real y proxy por el que se pidió; el cuerpo del 403
              // no dice a qué host:puerto se refería la negativa.
              throw new Error(`broker respondió HTTP ${res.statusCode}: ${texto.slice(0, 200)} (destino ${destino.href}, proxy ${proxy?.href ?? 'ninguno'})`);
            }
            resolve(JSON.parse(texto));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('el broker de Remand no respondió en tiempo')));
    req.on('error', reject);
    req.end(cuerpo);
  });
}

function pedirJson(url: string, cuerpo: string, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<unknown> {
  const destino = new URL(url);
  const esLoopback = destino.hostname === '127.0.0.1' || destino.hostname === '::1' || destino.hostname === '[::1]' || destino.hostname === 'localhost';
  const proxyTexto = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (!proxyTexto) {
    if (!esLoopback) return Promise.reject(new Error('REMAND_BROKER_URL está, pero no hay proxy de sandbox para alcanzarlo'));
    // Sin proxy (Linux: el sandbox tiene su propia netns y 127.0.0.1 no es el del host):
    // el directo fallará y el error se propaga igual que antes.
    return pedir(destino, cuerpo, env, undefined, timeoutMs);
  }
  const proxy = new URL(proxyTexto);
  if (!esLoopback) return pedir(destino, cuerpo, env, proxy, timeoutMs);
  // El broker escucha en el rango de loopback que el WFP permite al sandbox: primero
  // directo (el proxy/mux de srt-win negaba la conexión en runners de Windows); si el
  // directo falla (puerto fuera del rango, netns), se reintenta por el proxy.
  return pedir(destino, cuerpo, env, undefined, 3_000).catch(() => pedir(destino, cuerpo, env, proxy, timeoutMs));
}

/** `null` si no hay broker: el llamador sigue el camino normal fuera del sandbox. */
export async function ejecutarHookViaBroker(comando: 'pre' | 'post', args: string[]): Promise<SalidaHook | null> {
  if (!brokerDisponible()) return null;
  const base = process.env.REMAND_BROKER_URL!.replace(/\/$/, '');
  const payload = await leerStdin();
  try {
    const r = (await pedirJson(`${base}/${comando}`, JSON.stringify({ args, payload }), process.env)) as Partial<SalidaHook>;
    if (typeof r.code !== 'number' || typeof r.stdout !== 'string' || typeof r.stderr !== 'string') throw new Error('respuesta de broker incompleta');
    return { code: r.code, stdout: r.stdout, stderr: r.stderr };
  } catch (error) {
    return {
      code: 2,
      stdout: '',
      stderr: `remand hook: no se pudo consultar al proceso de Remand fuera del sandbox (${error instanceof Error ? error.message : String(error)}); acción bloqueada por seguridad.\n`,
    };
  }
}

/**
 * Resuelve una referencia `remand://NOMBRE` desde dentro del sandbox. El broker del
 * host vuelve a evaluar el comando exacto `remand run -- ...`; si no está permitido,
 * no entrega el valor.
 */
export async function consultarValorBoveda(nombre: string, args: string[], cwd: string): Promise<string> {
  if (!brokerDisponible()) throw new Error('no hay broker de Remand (REMAND_BROKER_URL/TOKEN)');
  const base = process.env.REMAND_BROKER_URL!.replace(/\/$/, '');
  const r = (await pedirJson(`${base}/vault`, JSON.stringify({ nombre, args, cwd }), process.env)) as { ok?: boolean; valor?: unknown; error?: string };
  if (!r.ok || typeof r.valor !== 'string') throw new Error(r.error ?? 'el broker no pudo resolver la referencia');
  return r.valor;
}
