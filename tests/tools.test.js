import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listTools, callTool } from '../src/tools/index.js';
import { assertNoShadowing, localTools } from '../src/tools/local.js';
import { toOpenAiTools, flattenContent } from '../src/tools/mcp.js';

const GATEWAY_TOOL = {
  type: 'function',
  function: { name: 'orbit_github-orbit_read_file', description: 'Read a file.', parameters: {} },
};

function fakeLocal(name, handle = async () => 'local result') {
  return {
    definition: { type: 'function', function: { name, description: '', parameters: {} } },
    handle,
  };
}

function fakeMcp({ tools = [GATEWAY_TOOL], call = async () => 'gateway result' } = {}) {
  const calls = [];
  return {
    calls,
    mcp: {
      listTools: async () => tools,
      callTool: async (name, args) => {
        calls.push({ name, args });
        return call(name, args);
      },
    },
  };
}

test('listTools merges the gateway tools with the bot-local ones', async () => {
  const { mcp } = fakeMcp();
  const local = [fakeLocal('local-recall_memory')];

  const tools = await listTools({ mcp, local });

  assert.deepEqual(
    tools.map((tool) => tool.function.name),
    ['orbit_github-orbit_read_file', 'local-recall_memory'],
  );
});

test('callTool routes to a local tool by registry lookup, not by its name prefix', async () => {
  const { mcp, calls } = fakeMcp();
  const seen = [];
  const local = [
    fakeLocal('a_tool_with_no_local_prefix', async (args, context) => {
      seen.push({ args, context });
      return 'handled locally';
    }),
  ];

  const result = await callTool('a_tool_with_no_local_prefix', { query: 'deploys' }, { userId: 'U1' }, { mcp, local });

  assert.equal(result, 'handled locally');
  assert.deepEqual(calls, []);
  assert.deepEqual(seen, [{ args: { query: 'deploys' }, context: { userId: 'U1' } }]);
});

test('callTool sends an unknown name to the gateway', async () => {
  const { mcp, calls } = fakeMcp();
  const local = [fakeLocal('local-recall_memory')];

  const result = await callTool('orbit_github-orbit_read_file', { path: 'src/user.ts' }, {}, { mcp, local });

  assert.equal(result, 'gateway result');
  assert.deepEqual(calls, [{ name: 'orbit_github-orbit_read_file', args: { path: 'src/user.ts' } }]);
});

test('callTool hands the Slack context to local tools and never to gateway tools', async () => {
  const { mcp, calls } = fakeMcp();
  const context = { userId: 'U1', channel: 'C1', threadTs: '111.222' };

  await callTool('orbit_github-orbit_read_file', { path: 'a.ts' }, context, { mcp, local: [] });

  assert.deepEqual(calls, [{ name: 'orbit_github-orbit_read_file', args: { path: 'a.ts' } }]);
  assert.equal(Object.keys(calls[0]).length, 2);
});

test('listTools throws at boot if an MCP server claims a name a local tool already holds', async () => {
  const shadowing = { type: 'function', function: { name: 'local-recall_memory', description: '', parameters: {} } };
  const { mcp } = fakeMcp({ tools: [shadowing] });

  await assert.rejects(
    listTools({ mcp, local: [fakeLocal('local-recall_memory')] }),
    /MCP gateway exposes local-recall_memory, which a bot-local tool already claims/,
  );
});

test('assertNoShadowing passes when the two namespaces are disjoint', () => {
  assert.doesNotThrow(() => assertNoShadowing([GATEWAY_TOOL], [fakeLocal('local-recall_memory')]));
});

test('the real local registry exposes exactly recall and propose, and each declares its own name', () => {
  assert.deepEqual(
    localTools.map((tool) => tool.definition.function.name),
    ['local-recall_memory', 'local-propose_memory'],
  );
  assert.ok(localTools.every((tool) => typeof tool.handle === 'function'));
});

test('toOpenAiTools maps MCP tool definitions to OpenAI function tools', () => {
  const mapped = toOpenAiTools([
    {
      name: 'orbit_github-orbit_read_file',
      description: 'Read a file.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
    { name: 'orbit_github-orbit_overview' },
  ]);

  assert.deepEqual(mapped, [
    {
      type: 'function',
      function: {
        name: 'orbit_github-orbit_read_file',
        description: 'Read a file.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    },
    {
      type: 'function',
      function: { name: 'orbit_github-orbit_overview', description: '', parameters: { type: 'object', properties: {} } },
    },
  ]);
});

test('flattenContent joins text parts and falls back to structured content', () => {
  assert.equal(flattenContent({ content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }), 'one\ntwo');
  assert.equal(flattenContent({ structuredContent: { ok: true } }), '{"ok":true}');
});
