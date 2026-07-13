import { test } from 'node:test';
import assert from 'node:assert/strict';
import { complete, collectStream, health } from '../src/llm.js';
import { callTool } from '../src/tools/index.js';
import { PENDING, ALREADY_PENDING } from '../src/tools/local/propose-memory.js';
import { config } from '../src/config.js';

const TOOLS = [{ type: 'function', function: { name: 'orbit_github-orbit_read_file', description: '', parameters: {} } }];

function delta(fields) {
  return { choices: [{ delta: fields }] };
}

function textReply(content) {
  return [...content].map((character) => delta({ content: character }));
}

function toolReply(calls) {
  return calls.flatMap((call, index) => {
    const args = JSON.stringify(call.args ?? {});
    return [
      delta({ tool_calls: [{ index, id: call.id ?? `call_${index}`, type: 'function', function: { name: call.name, arguments: '' } }] }),
      delta({ tool_calls: [{ index, function: { arguments: args.slice(0, 3) } }] }),
      delta({ tool_calls: [{ index, function: { arguments: args.slice(3) } }] }),
    ];
  });
}

async function* stream(chunks) {
  for (const chunk of chunks) yield chunk;
}

function scriptedCreate(replies) {
  const seen = [];
  const create = async (body) => {
    seen.push(body);
    return stream(replies[seen.length - 1]);
  };
  return { create, seen };
}

function record() {
  const events = [];
  return { events, onEvent: (event) => events.push(event) };
}

test('complete streams the reply back and returns it when the model asks for no tools', async () => {
  const { create, seen } = scriptedCreate([textReply('  hello  ')]);
  const { events, onEvent } = record();

  const reply = await complete([{ role: 'user', content: 'hi' }], { create, tools: TOOLS, invoke: async () => 'unused', onEvent });

  assert.equal(reply, 'hello');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].stream, true);
  assert.deepEqual(seen[0].stream_options, { include_usage: true });
  assert.equal(seen[0].messages[0].role, 'system');
  assert.deepEqual(seen[0].tools, TOOLS);
  assert.equal(events.map((event) => event.delta).join(''), '  hello  ');
  assert.ok(events.every((event) => event.type === 'text'));
});

test('complete asks for adaptive thinking with a visible summary', async () => {
  const { create, seen } = scriptedCreate([textReply('hi')]);

  await complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'unused' });

  assert.deepEqual(seen[0].thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(seen[0].output_config, { effort: config.litellm.reasoningEffort });
});

test('complete emits reasoning deltas as they stream', async () => {
  const { create } = scriptedCreate([
    [delta({ reasoning_content: 'let me ' }), delta({ reasoning_content: 'think' }), ...textReply('42')],
  ]);
  const { events, onEvent } = record();

  const reply = await complete([{ role: 'user', content: 'answer' }], { create, tools: [], invoke: async () => 'unused', onEvent });

  assert.equal(reply, '42');
  assert.deepEqual(
    events.filter((event) => event.type === 'reasoning').map((event) => event.delta),
    ['let me ', 'think'],
  );
});

test('complete announces each tool call with a summary of its arguments', async () => {
  const { create } = scriptedCreate([
    toolReply([{ id: 'a', name: 'orbit_github-orbit_read_file', args: { path: 'src/user.ts' } }]),
    textReply('done'),
  ]);
  const { events, onEvent } = record();

  await complete([{ role: 'user', content: 'read it' }], { create, tools: TOOLS, invoke: async () => 'contents', onEvent });

  assert.deepEqual(
    events.filter((event) => event.type === 'tool'),
    [{ type: 'tool', name: 'orbit_github-orbit_read_file', summary: 'src/user.ts' }],
  );
});

test('complete feeds signed thinking blocks back into the next request alongside the tool results', async () => {
  const { create, seen } = scriptedCreate([
    [
      delta({ reasoning_content: 'need the file', thinking_blocks: [{ type: 'thinking', thinking: 'need the file' }] }),
      delta({ thinking_blocks: [{ type: 'thinking', thinking: '', signature: 'sig-1' }] }),
      ...toolReply([{ id: 'a', name: 'orbit_github-orbit_read_file', args: { path: 'src/user.ts' } }]),
    ],
    textReply('it is a class'),
  ]);

  const reply = await complete([{ role: 'user', content: 'what is user.ts?' }], {
    create,
    tools: TOOLS,
    invoke: async () => 'export class User {}',
  });

  assert.equal(reply, 'it is a class');

  const assistant = seen.at(-1).messages.find((message) => message.role === 'assistant');
  assert.deepEqual(assistant.thinking_blocks, [{ type: 'thinking', thinking: 'need the file', signature: 'sig-1' }]);
  assert.equal(assistant.reasoning_content, 'need the file');
  assert.deepEqual(seen.at(-1).messages.at(-1), { role: 'tool', tool_call_id: 'a', content: 'export class User {}' });
});

test('complete chains tool calls across steps and feeds results back', async () => {
  const { create, seen } = scriptedCreate([
    toolReply([{ id: 'a', name: 'orbit_github-orbit_search_code', args: { query: 'createUser' } }]),
    toolReply([{ id: 'b', name: 'orbit_github-orbit_read_file', args: { path: 'src/user.ts' } }]),
    textReply('It is defined in `src/user.ts`.'),
  ]);

  const invoked = [];
  const invoke = async (name, args) => {
    invoked.push({ name, args });
    return name.endsWith('search_code') ? 'match: src/user.ts' : '1\texport function createUser() {}';
  };

  const reply = await complete([{ role: 'user', content: 'where is createUser?' }], { create, tools: TOOLS, invoke });

  assert.equal(reply, 'It is defined in `src/user.ts`.');
  assert.deepEqual(invoked, [
    { name: 'orbit_github-orbit_search_code', args: { query: 'createUser' } },
    { name: 'orbit_github-orbit_read_file', args: { path: 'src/user.ts' } },
  ]);

  const final = seen.at(-1).messages;
  assert.deepEqual(
    final.filter((message) => message.role === 'tool'),
    [
      { role: 'tool', tool_call_id: 'a', content: 'match: src/user.ts' },
      { role: 'tool', tool_call_id: 'b', content: '1\texport function createUser() {}' },
    ],
  );
});

test('complete runs parallel tool calls from a single step', async () => {
  const { create, seen } = scriptedCreate([
    toolReply([
      { id: 'a', name: 'orbit_github-orbit_overview' },
      { id: 'b', name: 'orbit_github-orbit_list_issues' },
    ]),
    textReply('done'),
  ]);

  const reply = await complete([{ role: 'user', content: 'summarise' }], {
    create,
    tools: TOOLS,
    invoke: async (name) => `result of ${name}`,
  });

  assert.equal(reply, 'done');
  assert.deepEqual(
    seen.at(-1).messages.filter((message) => message.role === 'tool'),
    [
      { role: 'tool', tool_call_id: 'a', content: 'result of orbit_github-orbit_overview' },
      { role: 'tool', tool_call_id: 'b', content: 'result of orbit_github-orbit_list_issues' },
    ],
  );
});

test('complete hands a failing tool back to the model instead of throwing', async () => {
  const { create, seen } = scriptedCreate([
    toolReply([{ id: 'a', name: 'orbit_github-orbit_read_file', args: { path: 'nope.ts' } }]),
    textReply('That file does not exist.'),
  ]);

  const reply = await complete([{ role: 'user', content: 'read nope.ts' }], {
    create,
    tools: TOOLS,
    invoke: async () => {
      throw new Error('GitHub 404 on /contents/nope.ts');
    },
  });

  assert.equal(reply, 'That file does not exist.');
  assert.deepEqual(seen.at(-1).messages.at(-1), {
    role: 'tool',
    tool_call_id: 'a',
    content: 'Error: GitHub 404 on /contents/nope.ts',
  });
});

test('complete reports malformed tool arguments back to the model', async () => {
  const { create, seen } = scriptedCreate([
    [
      delta({
        tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'orbit_github-orbit_read_file', arguments: '{oops' } }],
      }),
    ],
    textReply('retrying'),
  ]);

  const reply = await complete([{ role: 'user', content: 'read' }], {
    create,
    tools: TOOLS,
    invoke: async () => assert.fail('a tool must not run with unparseable arguments'),
  });

  assert.equal(reply, 'retrying');
  assert.match(seen.at(-1).messages.at(-1).content, /^Error: arguments were not valid JSON: \{oops$/);
});

test('complete stops once the tool loop exceeds maxSteps', async () => {
  const create = async () => stream(toolReply([{ id: 'a', name: 'orbit_github-orbit_overview' }]));

  await assert.rejects(
    complete([{ role: 'user', content: 'loop' }], { create, tools: TOOLS, invoke: async () => 'again', maxSteps: 3 }),
    /still calling tools after 3 steps/,
  );
});

test('complete omits the tools field when the gateway exposes none', async () => {
  const { create, seen } = scriptedCreate([textReply('no tools here')]);

  await complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'unused' });

  assert.ok(!('tools' in seen[0]));
});

test('complete surfaces an empty model reply as an error', async () => {
  const create = async () => stream(textReply('   '));

  await assert.rejects(
    complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'unused' }),
    /streamed neither content nor a tool call/,
  );
});

test('complete explains a reply that was all thinking and no answer', async () => {
  const create = async () =>
    stream([delta({ reasoning_content: 'still pondering' }), { choices: [{ delta: {}, finish_reason: 'length' }] }]);

  await assert.rejects(
    complete([{ role: 'user', content: 'hard one' }], { create, tools: [], invoke: async () => 'unused' }),
    /spent its entire \d+-token budget thinking and never answered/,
  );
});

test('complete keeps a truncated answer rather than discarding it', async () => {
  const create = async () => stream([...textReply('as far as I got'), { choices: [{ delta: {}, finish_reason: 'length' }] }]);

  const reply = await complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'unused' });

  assert.equal(reply, 'as far as I got');
});

test('complete does not echo finish_reason back to the gateway', async () => {
  const { create, seen } = scriptedCreate([
    toolReply([{ id: 'a', name: 'orbit_github-orbit_overview' }]),
    textReply('done'),
  ]);

  await complete([{ role: 'user', content: 'hi' }], { create, tools: TOOLS, invoke: async () => 'ok' });

  const assistant = seen.at(-1).messages.find((message) => message.role === 'assistant');
  assert.ok(!('finish_reason' in assistant));
});

test('collectStream reassembles tool calls split across chunks', async () => {
  const message = await collectStream(
    stream([
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'orbit_github-orbit_', arguments: '{"path":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '"a.ts"}' } }] }),
    ]),
    () => {},
  );

  assert.deepEqual(message.tool_calls, [
    { id: 'a', type: 'function', function: { name: 'orbit_github-orbit_read_file', arguments: '{"path":"a.ts"}' } },
  ]);
  assert.equal(message.content, null);
});

test('collectStream keeps redacted thinking blocks separate from signed ones', async () => {
  const message = await collectStream(
    stream([
      delta({ thinking_blocks: [{ type: 'thinking', thinking: 'a' }] }),
      delta({ thinking_blocks: [{ type: 'thinking', thinking: 'b', signature: 'sig' }] }),
      delta({ thinking_blocks: [{ type: 'redacted_thinking', data: 'encrypted' }] }),
      ...textReply('ok'),
    ]),
    () => {},
  );

  assert.deepEqual(message.thinking_blocks, [
    { type: 'thinking', thinking: 'ab', signature: 'sig' },
    { type: 'redacted_thinking', data: 'encrypted' },
  ]);
});

test('complete hands local tools the Slack context that gateway tools never see', async () => {
  const { create } = scriptedCreate([
    toolReply([{ id: 'a', name: 'local-recall_memory', args: { query: 'deploys' } }]),
    textReply('done'),
  ]);

  const seen = [];
  await complete([{ role: 'user', content: 'why?' }], {
    create,
    tools: TOOLS,
    userId: 'U123ABC',
    channel: 'C_ENG',
    threadTs: '111.222',
    invoke: async (name, args, context) => {
      seen.push(context);
      return 'no memories';
    },
  });

  assert.equal(seen[0].userId, 'U123ABC');
  assert.equal(seen[0].channel, 'C_ENG');
  assert.equal(seen[0].threadTs, '111.222');
  assert.equal(typeof seen[0].propose, 'function');
});

test('the system prompt mandates a recall before answering', () => {
  assert.match(config.bot.systemPrompt, /call `local-recall_memory`/);
  assert.match(config.bot.systemPrompt, /Never assume you have no memory of a topic without checking/);
});

test('proposing a memory writes NOTHING — the approval gate, in executable form', async () => {
  const { create } = scriptedCreate([
    toolReply([
      { id: 'a', name: 'local-propose_memory', args: { content: 'Deploys are gated on orbit-ci.', context: 'Ryan said so.' } },
    ]),
    textReply('I have offered that for saving.'),
  ]);

  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (...args) => {
    requests.push(args);
    throw new Error('a memory proposal must never reach Hindsight');
  };

  const proposed = [];

  try {
    const reply = await complete([{ role: 'user', content: 'deploys are gated on orbit-ci' }], {
      create,
      tools: TOOLS,
      invoke: callTool,
      userId: 'U_RYAN',
      propose: (candidate) => proposed.push(candidate),
    });

    assert.equal(reply, 'I have offered that for saving.');
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.deepEqual(requests, []);
  assert.deepEqual(proposed, [
    { content: 'Deploys are gated on orbit-ci.', context: 'Ryan said so.', proposedBy: 'U_RYAN' },
  ]);
});

test('propose_memory tells the model the fact is only pending, never that it was saved', async () => {
  const result = await callTool(
    'local-propose_memory',
    { content: 'A durable fact.', context: 'why' },
    { userId: 'U1', propose: () => true },
  );

  assert.equal(result, PENDING);
  assert.match(result, /Do not assume it was saved/);
});

test('a second proposal in one turn is dropped, and the model is told so', async () => {
  const { create, seen } = scriptedCreate([
    toolReply([
      { id: 'a', name: 'local-propose_memory', args: { content: 'First fact.' } },
      { id: 'b', name: 'local-propose_memory', args: { content: 'Second fact.' } },
    ]),
    textReply('done'),
  ]);

  const proposed = [];
  const logged = [];

  await complete([{ role: 'user', content: 'two things' }], {
    create,
    tools: TOOLS,
    invoke: callTool,
    userId: 'U1',
    propose: (candidate) => proposed.push(candidate),
    log: (message) => logged.push(message),
  });

  assert.deepEqual(
    proposed.map((candidate) => candidate.content),
    ['First fact.'],
  );

  const results = seen.at(-1).messages.filter((message) => message.role === 'tool');
  assert.equal(results[0].content, PENDING);
  assert.equal(results[1].content, ALREADY_PENDING);
  assert.deepEqual(logged, ['Dropped a second memory proposal in one turn: Second fact.']);
});

test('propose_memory refuses a fact too long to survive a Slack button value', async () => {
  await assert.rejects(
    callTool('local-propose_memory', { content: 'x'.repeat(1201) }, { userId: 'U1', propose: () => true }),
    /propose_memory accepts at most 1200/,
  );
});

test('health reports memory as unreachable instead of taking the boot down', async () => {
  const state = await health({
    models: async () => ({ data: [{ id: 'claude-sonnet-5' }] }),
    tools: async () => [{ function: { name: 'local-recall_memory' } }],
    memory: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8888');
    },
  });

  assert.deepEqual(state.models, ['claude-sonnet-5']);
  assert.deepEqual(state.tools, ['local-recall_memory']);
  assert.deepEqual(state.memory, { error: 'connect ECONNREFUSED 127.0.0.1:8888' });
});

test('health reports the Hindsight version when memory is up', async () => {
  const state = await health({
    models: async () => ({ data: [] }),
    tools: async () => [],
    memory: async () => ({ api_version: '0.8.4', features: { observations: true } }),
  });

  assert.deepEqual(state.memory, { version: '0.8.4' });
});
