// Servidor OpenAI Responses local y determinista para E2E con agentes reales.
// No es un modelo ni un mock del hook: Codex/Cursor hablan con este proceso por HTTP;
// la herramienta y el hook de Remand corren de verdad en la máquina.
import http from 'node:http';

function baseRespuesta(id, output) {
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: 'remand-test',
    output,
    parallel_tool_calls: false,
    tool_choice: 'auto',
    tools: [],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

const llamada = (proyecto, comando, agente) => ({
  id: 'fc_1',
  type: 'function_call',
  call_id: 'call_1',
  name: agente === 'grok' ? 'bash' : 'exec_command',
  arguments: JSON.stringify(agente === 'grok' ? { command: comando } : { cmd: comando, workdir: proyecto }),
  status: 'completed',
});

const mensaje = (texto) => ({
  id: 'msg_1',
  type: 'message',
  status: 'completed',
  role: 'assistant',
  content: [{ type: 'output_text', text: texto, annotations: [] }],
});

function eventos(id, output) {
  const item = output[0];
  const intermedios = item.type === 'function_call'
    ? [
        ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: item.id, delta: item.arguments }],
        ['response.function_call_arguments.done', { type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: item.id, arguments: item.arguments }],
      ]
    : [
        ['response.output_text.delta', { type: 'response.output_text.delta', sequence_number: 2, output_index: 0, item_id: item.id, content_index: 0, delta: item.content[0].text }],
        ['response.output_text.done', { type: 'response.output_text.done', sequence_number: 3, output_index: 0, item_id: item.id, content_index: 0, text: item.content[0].text }],
      ];
  return [
    ['response.created', { type: 'response.created', sequence_number: 0, response: { ...baseRespuesta(id, []), status: 'in_progress' } }],
    ['response.output_item.added', { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item }],
    ...intermedios,
    ['response.output_item.done', { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item }],
    ['response.completed', { type: 'response.completed', sequence_number: 5, response: baseRespuesta(id, output) }],
  ];
}

/** Una petición inicial pide `comando`; la siguiente (con function_call_output) termina. */
export async function iniciarModeloLocal({ proyecto, comando, respuestaFinal = 'Listo.', agente = 'codex', puerto = 0 }) {
  const solicitudes = [];
  const server = http.createServer((req, res) => {
    const trozos = [];
    req.on('data', (c) => trozos.push(c));
    req.on('end', () => {
      const texto = Buffer.concat(trozos).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(texto);
      } catch {
        // GET u otra petición sin JSON.
      }
      solicitudes.push({ method: req.method, url: req.url, body: body ?? texto });
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'remand-test', object: 'model', created: 1, owned_by: 'local' }] }));
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/responses')) {
        const esResultado = Array.isArray(body?.input) && body.input.some((item) => item?.type === 'function_call_output');
        const output = [esResultado ? mensaje(respuestaFinal) : llamada(proyecto, comando, agente)];
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        for (const [evento, datos] of eventos('resp_1', output)) res.write(`event: ${evento}\ndata: ${JSON.stringify(datos)}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
    });
  });
  await new Promise((resolve) => server.listen(puerto, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    solicitudes,
    cerrar: () => new Promise((resolve) => server.close(resolve)),
  };
}
