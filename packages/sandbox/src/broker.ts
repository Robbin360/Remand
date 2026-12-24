/**
 * Proceso local de Remand FUERA del sandbox. El hook de adentro le manda la
 * entrada de `pre`/`post` por el proxy de srt; aquí se ejecuta el MISMO binario en
 * el equipo y se devuelven su salida y código. Auditoría y respaldos se escriben
 * por lo tanto en el host, no en un directorio que el agente pueda modificar.
 *
 * La API no administra nada: no lee ni borra la auditoría, no restaura respaldos
 * y no acepta comandos arbitrarios. Un agente sólo puede pedir lo que ya podía
 * pedirle al hook; no puede editar ni eliminar el historial.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';

export interface BrokerRemand {
  url: string;
  token: string;
  /** Identificador de la sesión de sandbox (va en cada entrada de auditoría que llega por el broker). */
  sesion: string;
  /** Hosts permitidos de la sesión: el hook del equipo los usa para juzgar la red igual que el proxy. */
  hostsSesion?: string[];
  cerrar: () => Promise<void>;
}

/**
 * Cuota del broker. El token del broker NO es un secreto frente al agente: el hook
 * corre como hijo del agente, dentro del mismo sandbox y con el mismo usuario, así que
 * todo lo que el hook puede leer (entorno, archivo, fd heredado) también lo puede leer
 * el agente. El token sólo deja afuera a otros procesos del equipo. Contra el agente,
 * el broker se defiende del lado del host:
 * - cada entrada que escribe lleva `via: "sandbox-broker"` y la sesión, dentro de la
 *   cadena de hashes del host: una entrada forjada no se hace pasar por una del equipo
 *   y no se puede editar ni reordenar;
 * - cuota de pedidos: una inundación recibe 429 (el hook de adentro bloquea esa acción)
 *   en vez de llenar el búfer de auditoría.
 */
export const CUOTA_BROKER = { rafaga: 120, porSegundo: 30, simultaneos: 8 };

/**
 * Rango de loopback que el filtro WFP de srt-win permite al usuario del sandbox
 * (`windows.proxyPortRange`, 60080-60089 por defecto). El broker intenta escuchar ahí.
 */
const RANGO_LOOPBACK = Array.from({ length: 10 }, (_, i) => 60080 + i);

export interface OpcionesBroker {
  /** Binario `remand-hook.js` (el mismo que corre dentro del sandbox). */
  js: string;
  /** Entorno original del proceso que lanza el sandbox. */
  entorno: NodeJS.ProcessEnv;
  cwd: string;
  /** Modo B del sandbox: el hook en el host no escribe respaldos. */
  sinRespaldos?: boolean;
  /** Resuelve una referencia de la bóveda sólo si el comando exacto está permitido. */
  resolverValor?: (pedido: { nombre: string; args: string[]; cwd: string }) => Promise<string | undefined>;
  /** Cuota (pruebas). */
  cuota?: typeof CUOTA_BROKER;
}

export async function iniciarBrokerRemand(op: OpcionesBroker): Promise<BrokerRemand> {
  const token = randomBytes(24).toString('base64url');
  const sesion = randomUUID();
  const hijos = new Set<ChildProcess>();
  const cuota = op.cuota ?? CUOTA_BROKER;
  let fichas = cuota.rafaga;
  let ultimaRecarga = Date.now();
  let enCurso = 0;
  const tomarFicha = (): boolean => {
    const ahora = Date.now();
    fichas = Math.min(cuota.rafaga, fichas + ((ahora - ultimaRecarga) / 1000) * cuota.porSegundo);
    ultimaRecarga = ahora;
    if (fichas < 1 || enCurso >= cuota.simultaneos) return false;
    fichas -= 1;
    return true;
  };
  const broker: BrokerRemand = { url: '', token, sesion, cerrar: async () => {} };
  const server = http.createServer((req, res) => {
    const trozos: Buffer[] = [];
    let bytes = 0;
    req.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes > 8 * 1024 * 1024) {
        req.destroy();
        return;
      }
      trozos.push(c);
    });
    req.on('end', () => {
      void (async () => {
        try {
          const ruta = req.url;
          if (req.method !== 'POST' || (ruta !== '/pre' && ruta !== '/post' && ruta !== '/vault')) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          const autorizacion = req.headers.authorization ?? '';
          const esperado = `Bearer ${token}`;
          const a = Buffer.from(autorizacion);
          const b = Buffer.from(esperado);
          if (a.length !== b.length || !timingSafeEqual(a, b)) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          if (!tomarFicha()) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 2, stdout: '', stderr: 'remand broker: demasiados pedidos desde el sandbox; acción bloqueada\n' }));
            return;
          }
          enCurso++;
          res.on('close', () => { enCurso--; });
          const body = JSON.parse(Buffer.concat(trozos).toString('utf8')) as { args?: unknown; payload?: unknown; nombre?: unknown; cwd?: unknown };
          if (!Array.isArray(body.args) || !body.args.every((a) => typeof a === 'string')) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          if (ruta === '/vault') {
            if (!op.resolverValor || typeof body.nombre !== 'string' || typeof body.cwd !== 'string') {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'petición de bóveda inválida' }));
              return;
            }
            const valor = await op.resolverValor({ nombre: body.nombre, args: body.args, cwd: body.cwd });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(valor === undefined ? { ok: false, error: 'el comando exacto remand run no está permitido para esta sesión; corrétalo fuera del sandbox o usa remand boveda permitir' } : { ok: true, valor }));
            return;
          }
          if (typeof body.payload !== 'string') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          const entorno = { ...op.entorno };
          delete entorno.REMAND_BROKER_URL;
          delete entorno.REMAND_BROKER_TOKEN;
          entorno.REMAND_AUDIT_VIA = 'sandbox-broker';
          entorno.REMAND_AUDIT_SESION = sesion;
          if (broker.hostsSesion) entorno.REMAND_SANDBOX_HOSTS = JSON.stringify(broker.hostsSesion);
          if (op.sinRespaldos) entorno.REMAND_DESHACER_SOLO_LECTURA = '1';
          else delete entorno.REMAND_DESHACER_SOLO_LECTURA;
          // REMAND_SANDBOX=1 se conserva: el modo B de deshacer depende de ella,
          // y este proceso no vuelve a llamar al broker (no tiene URL ni token).
          const args = [op.js, ruta.slice(1), ...body.args];
          const resultado = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
            const hijo = spawn(process.execPath, args, { cwd: op.cwd, env: entorno, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
            hijos.add(hijo);
            let stdout = '';
            let stderr = '';
            const timer = setTimeout(() => hijo.kill('SIGKILL'), 35_000);
            hijo.stdout.on('data', (d) => { stdout += d; });
            hijo.stderr.on('data', (d) => { stderr += d; });
            hijo.on('error', (error) => {
              clearTimeout(timer);
              hijos.delete(hijo);
              resolve({ code: 2, stdout: '', stderr: `remand broker: no se pudo lanzar el hook en el equipo (${error.message})\n` });
            });
            hijo.on('close', (code) => {
              clearTimeout(timer);
              hijos.delete(hijo);
              resolve({ code: code ?? 2, stdout, stderr });
            });
            hijo.stdin.on('error', () => {
              // El hijo puede cerrar antes de escribir todo; el código de salida manda.
            });
            hijo.stdin.end(body.payload);
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(resultado));
        } catch (error) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 2, stdout: '', stderr: `remand broker: entrada inválida (${error instanceof Error ? error.message : String(error)})\n` }));
        }
      })();
    });
  });
  // El filtro WFP de srt-win permite al usuario del sandbox conectar a loopback sólo
  // dentro del rango de puertos del proxy (60080-60089 por defecto). Si el broker
  // escucha ahí, el hook de adentro lo alcanza directo, sin depender del proxy/mux
  // (en runners de Windows el proxy negaba la conexión aunque el host estuviera en la
  // allowlist). Si el rango está lleno, se cae a un puerto efímero y el proxy decide.
  const listen = (puerto: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(puerto, '127.0.0.1', () => resolve());
    });
  let puerto = 0;
  for (const candidato of RANGO_LOOPBACK) {
    try {
      await listen(candidato);
      puerto = candidato;
      break;
    } catch {
      /* ocupado o reservado: siguiente */
    }
  }
  if (puerto === 0) await listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no se pudo abrir el broker local de Remand');
  broker.url = `http://127.0.0.1:${address.port}`;
  broker.cerrar = async () => {
    for (const hijo of hijos) hijo.kill('SIGKILL');
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return broker;
}
