/**
 * Cliente fino del hook cuando corre DENTRO de `remand sandbox`: manda la misma
 * entrada al proceso de Remand que está fuera, a través del proxy HTTP de srt.
 * No hay lógica de política duplicada: se reenvían stdout/stderr/exit del binario
 * que corre en el equipo. Si el broker no responde, se bloquea (fail-closed).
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

function pedir(url: string, cuerpo: string, env: NodeJS.ProcessEnv): Promise<SalidaHook> {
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
        timeout: 30_000,
      },
      (res) => {
        let texto = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { texto += c; });
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw new Error(`broker respondió HTTP ${res.statusCode}: ${texto.slice(0, 200)}`);
            const r = JSON.parse(texto) as Partial<SalidaHook>;
            if (typeof r.code !== 'number' || typeof r.stdout !== 'string' || typeof r.stderr !== 'string') throw new Error('respuesta de broker incompleta');
            resolve({ code: r.code, stdout: r.stdout, stderr: r.stderr });
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('el broker de Remand no respondió en 30 s')));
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
    return await pedir(`${base}/${comando}`, JSON.stringify({ args, payload }), process.env);
  } catch (error) {
    return {
      code: 2,
      stdout: '',
      stderr: `remand hook: no se pudo consultar al proceso de Remand fuera del sandbox (${error instanceof Error ? error.message : String(error)}); acción bloqueada por seguridad.\n`,
    };
  }
}
