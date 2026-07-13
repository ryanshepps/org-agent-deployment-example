import { MAX_CONTENT_CHARS, MAX_CONTEXT_CHARS } from '../../memory.js';

export const PENDING =
  'Proposed. The user will be asked whether to save it. Do not assume it was saved, and do not propose anything else this turn.';

export const ALREADY_PENDING =
  'A memory proposal is already pending for this turn. Only one can be offered at a time — this one was not proposed.';

export const definition = {
  type: 'function',
  function: {
    name: 'local-propose_memory',
    description:
      'Offer a fact for the user to save to your persistent memory. This does NOT write anything: it shows the user buttons and only a human click can save it. Use it when someone teaches you something durable — a team convention, a decision, a preference — that would be worth knowing in a future thread. At most one proposal per turn.',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          maxLength: MAX_CONTENT_CHARS,
          description:
            'One self-contained fact, written so it still makes sense years later in a thread nobody remembers. No pronouns, no references to "this thread" or "the above".',
        },
        context: {
          type: 'string',
          maxLength: MAX_CONTEXT_CHARS,
          description: 'Why this is worth keeping, in one short sentence.',
        },
      },
      required: ['content'],
    },
  },
};

export async function handle(args, context = {}) {
  const content = args?.content?.trim();
  if (!content) throw new Error('propose_memory needs the fact to remember.');
  if (content.length > MAX_CONTENT_CHARS) {
    throw new Error(`That fact is ${content.length} characters; propose_memory accepts at most ${MAX_CONTENT_CHARS}. State it more briefly.`);
  }

  if (!context.propose) throw new Error('Memory proposals are not available here.');

  const accepted = context.propose({
    content,
    context: args?.context?.trim().slice(0, MAX_CONTEXT_CHARS) ?? '',
    proposedBy: context.userId ?? '',
  });

  return accepted ? PENDING : ALREADY_PENDING;
}
