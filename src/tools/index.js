import * as gateway from './mcp.js';
import { localTools, assertNoShadowing } from './local.js';

export async function listTools(deps = {}) {
  const mcp = deps.mcp ?? gateway;
  const local = deps.local ?? localTools;

  const remote = await mcp.listTools();
  assertNoShadowing(remote, local);

  return [...remote, ...local.map((tool) => tool.definition)];
}

export async function callTool(name, args, context = {}, deps = {}) {
  const mcp = deps.mcp ?? gateway;
  const local = deps.local ?? localTools;

  const tool = local.find((candidate) => candidate.definition.function.name === name);
  return tool ? tool.handle(args, context) : mcp.callTool(name, args);
}
