import { recallFor } from '../../memory.js';

export const definition = {
  type: 'function',
  function: {
    name: 'local-recall_memory',
    description:
      'Search your persistent memory for things people have taught you: workspace knowledge shared by everyone, plus the preferences and context of the person you are talking to. Call this before answering. Write a specific, self-contained query — resolve any pronouns or references from the thread yourself rather than passing the raw message.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to look for, as a self-contained question or topic, e.g. "why are orbit deploys gated".',
        },
      },
      required: ['query'],
    },
  },
};

export async function handle(args, context = {}) {
  const query = args?.query?.trim();
  if (!query) throw new Error('recall_memory needs a query.');

  return recallFor({ userId: context.userId, query });
}
