/**
 * Cliente del proceso de Remand que corre FUERA de `remand sandbox`, a través del
 * proxy HTTP de srt. El hook sólo reenvía `pre`/`post` y la salida del binario del
 * host; la bóveda pide un valor por referencia y el host vuelve a juzgar el comando
 * exacto `remand run -- ...` antes de entregarlo. Si el broker no responde, se
 * bloquea (fail-closed).
 */
import http from 'node:http';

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

function pedirJson(url: string, cuerpo: string, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const destino = new URL(url);
    const proxyTexto = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
    if (!proxyTexto) {
      reject(new Error('REMAND_BROKER_URL está, pero no hay proxy de sandbox para alcanzarlo'));
      return;
    }
    const proxy = new URL(proxyTexto);
    const headers: Record<string, string> = {
      host: destino.host,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(cuerpo)),
      authorization: `Bearer ${env.REMAND_BROKER_TOKEN}`,
    };
    if (proxy.username || proxy.password) {
      headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
    }
    const req = http.request(
      {
        hostname: proxy.hostname,
        port: proxy.port || '80',
        method: 'POST',
        // El proxy de srt reenvía esta URL absoluta al broker del equipo.
        path: destino.href,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let texto = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { texto += c; });
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) {
              // Diagnóstico: destino real y proxy por el que se pidió; el cuerpo del 403
              // no dice a qué host:puerto se refería la negativa.
              throw new Error(`broker respondió HTTP ${res.statusCode}: ${texto.slice(0, 200)} (destino ${destino.href}, proxy ${proxyTexto}, host header ${headers.host})`);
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
