#!/usr/bin/env node
import 'dotenv/config';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { appVersion } from './version.js';

// Adaptador MCP opcional: la guardia es el hook (src/bin/remand-hook.ts + src/motor).
// Fuente única de versión: package.json de este repo (mismo valor en ambos repos).
const APP_VERSION: string = appVersion();

const configuredBaseUrl = process.env.REMAND_API_URL?.trim();
if (!configuredBaseUrl) {
  console.error('REMAND_API_URL is required (e.g. REMAND_API_URL=https://<host> REMAND_API_KEY=<key>)');
  process.exit(1);
}
const baseUrl = configuredBaseUrl.replace(/\/$/, '');
const remoteUrl = baseUrl.endsWith('/mcp') ? baseUrl : `${baseUrl}/mcp`;
const apiKey = process.env.REMAND_API_KEY ?? '';

// Nunca imprimir la key: solo si está configurada.
console.error(`Remand MCP v${APP_VERSION} proxy → ${remoteUrl} keySet=${Boolean(apiKey)}`);

let remoteClient: Client | null = null;
let connecting: Promise<Client> | null = null;

async function getRemoteClient(): Promise<Client> {
  if (remoteClient) return remoteClient;
  if (!connecting) {
    connecting = (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(remoteUrl), {
        requestInit: { headers: { authorization: `Bearer ${apiKey}` } },
      });
      const client = new Client({ name: 'remand', version: APP_VERSION });
      await client.connect(transport);
      remoteClient = client;
      return client;
    })().catch((error) => {
      connecting = null;
      throw error;
    });
  }
  return connecting;
}

// Servidor stdio: superficie idéntica al /mcp remoto (10 tools; 7 requieren key de aprobador).
const server = new Server({ name: 'remand', version: APP_VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const client = await getRemoteClient();
  return client.listTools();
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const client = await getRemoteClient();
    return await client.callTool(request.params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text: `Remand proxy error: ${message}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Remand MCP v${APP_VERSION} running on stdio (proxy)`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
