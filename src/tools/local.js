import * as recallMemory from './local/recall-memory.js';
import * as proposeMemory from './local/propose-memory.js';

export const localTools = [recallMemory, proposeMemory];

export function assertNoShadowing(gatewayTools, tools = localTools) {
  const claimed = new Set(tools.map((tool) => tool.definition.function.name));
  const collisions = gatewayTools.map((tool) => tool.function.name).filter((name) => claimed.has(name));

  if (collisions.length > 0) {
    throw new Error(
      `MCP gateway exposes ${collisions.join(', ')}, which a bot-local tool already claims. One would silently shadow the other — rename the MCP server's tool.`,
    );
  }
}
