import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from './config.js';
import { overview, listDirectory, readFile, searchCode, listCommits, listPullRequests, listIssues } from './github/repo.js';

const REPO = `${config.github.owner}/${config.github.repo}`;

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function wrap(handler) {
  return async (args) => {
    try {
      return json(await handler(args));
    } catch (error) {
      return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
    }
  };
}

function buildServer() {
  const server = new McpServer({ name: 'orbit-github', version: '1.0.0' });

  server.tool(
    'orbit_overview',
    `Get an overview of the ${REPO} repository: description, default branch, languages, and README. Start here when you need general context.`,
    {},
    wrap(() => overview()),
  );

  server.tool(
    'orbit_list_directory',
    `List files and directories at a path in ${REPO}. Use an empty path for the repository root.`,
    {
      path: z.string().default('').describe('Directory path, e.g. "apps/web/src". Empty string for the root.'),
      ref: z.string().optional().describe('Branch, tag, or commit SHA. Defaults to the default branch.'),
    },
    wrap((args) => listDirectory(args)),
  );

  server.tool(
    'orbit_read_file',
    `Read a file from ${REPO}. Returns line-numbered content. Use start_line/end_line for large files.`,
    {
      path: z.string().describe('File path, e.g. "package.json" or "apps/web/src/main.ts".'),
      ref: z.string().optional().describe('Branch, tag, or commit SHA.'),
      start_line: z.number().int().positive().optional(),
      end_line: z.number().int().positive().optional(),
    },
    wrap((args) => readFile(args)),
  );

  server.tool(
    'orbit_search_code',
    `Search code in ${REPO} using GitHub code search. Returns matching file paths with snippets. Good for locating a symbol, function, or string.`,
    {
      query: z.string().describe('Search terms, e.g. "createUser" or "stripe webhook".'),
      limit: z.number().int().positive().max(30).default(15),
    },
    wrap((args) => searchCode(args)),
  );

  server.tool(
    'orbit_list_commits',
    `List recent commits in ${REPO}, optionally filtered to a path.`,
    {
      path: z.string().optional().describe('Limit commits to this file or directory.'),
      limit: z.number().int().positive().max(30).default(10),
    },
    wrap((args) => listCommits(args)),
  );

  server.tool(
    'orbit_list_pull_requests',
    `List pull requests in ${REPO}.`,
    {
      state: z.enum(['open', 'closed', 'all']).default('open'),
      limit: z.number().int().positive().max(30).default(10),
    },
    wrap((args) => listPullRequests(args)),
  );

  server.tool(
    'orbit_list_issues',
    `List issues (excluding pull requests) in ${REPO}.`,
    {
      state: z.enum(['open', 'closed', 'all']).default('open'),
      limit: z.number().int().positive().max(30).default(10),
    },
    wrap((args) => listIssues(args)),
  );

  return server;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const sessions = new Map();

const http = createServer(async (req, res) => {
  console.log(`[mcp] ${req.method} ${req.url} accept=${req.headers.accept ?? '-'} session=${req.headers['mcp-session-id'] ?? '-'}`);

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, repo: REPO }));
    return;
  }

  if (!req.url.startsWith('/mcp')) {
    res.writeHead(404).end();
    return;
  }

  try {
    const body = await readBody(req);
    const sessionId = req.headers['mcp-session-id'];
    let transport = sessionId ? sessions.get(sessionId) : undefined;

    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, transport),
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await buildServer().connect(transport);
    }

    await transport.handleRequest(req, res, body);
  } catch (error) {
    console.error('[mcp] request failed:', error);
    if (!res.headersSent) res.writeHead(500).end(JSON.stringify({ error: error.message }));
  }
});

http.listen(config.mcp.port, () => {
  console.log(`[mcp] orbit-github MCP server listening on http://localhost:${config.mcp.port}/mcp (repo: ${REPO})`);
});
