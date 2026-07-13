import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from '../config.js';

export function toOpenAiTools(mcpTools = []) {
  return mcpTools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

export function flattenContent(result) {
  if (result?.content?.length) {
    return result.content
      .map((part) => (part.type === 'text' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  return JSON.stringify(result?.structuredContent ?? result ?? {});
}

let connection = null;

async function connect() {
  const client = new Client({ name: 'colombus', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(config.litellm.mcpUrl), {
    requestInit: {
      headers: { 'x-litellm-api-key': `Bearer ${config.litellm.apiKey}` },
    },
  });
  await client.connect(transport);
  return client;
}

function gateway() {
  connection ??= connect().catch((error) => {
    connection = null;
    throw error;
  });
  return connection;
}

export async function listTools() {
  const client = await gateway();
  const { tools } = await client.listTools();
  return toOpenAiTools(tools);
}

export async function callTool(name, args) {
  const client = await gateway();
  const result = await client.callTool({ name, arguments: args });
  const text = flattenContent(result);
  return result?.isError ? `Error: ${text}` : text;
}
