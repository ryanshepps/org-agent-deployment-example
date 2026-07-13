import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sharedBank, userBank, recallFor, retain } from '../src/memory.js';
import { config } from '../src/config.js';

function hit(text, score) {
  return { id: text, text, scores: { final: score } };
}

function banksReturning(byBank) {
  const asked = [];
  const recall = async (bank, query, options) => {
    asked.push({ bank, query, options });
    const result = byBank[bank];
    if (result instanceof Error) throw result;
    return { results: result ?? [] };
  };
  return { recall, asked };
}

test('the shared bank is configured and a personal bank is the LiteLLM customer id', () => {
  assert.equal(sharedBank(), config.memory.sharedBank);
  assert.equal(userBank('U123ABC'), 'slack:U123ABC');
});

test('recallFor queries the shared and personal banks in parallel and tags each memory with its origin', async () => {
  const { recall, asked } = banksReturning({
    colombus: [hit('Deploys to orbit are gated on the orbit-ci check passing.', 0.9)],
    'slack:U123ABC': [hit('Prefers terse replies with no preamble.', 0.7)],
  });

  const text = await recallFor({ userId: 'U123ABC', query: 'deploys' }, { recall });

  assert.equal(
    text,
    '[everyone] Deploys to orbit are gated on the orbit-ci check passing.\n[<@U123ABC>] Prefers terse replies with no preamble.',
  );
  assert.deepEqual(
    asked.map(({ bank, query }) => ({ bank, query })),
    [
      { bank: 'colombus', query: 'deploys' },
      { bank: 'slack:U123ABC', query: 'deploys' },
    ],
  );
});

test('recallFor lets an observation supersede the raw fact it was built from, so a memory is never returned twice', async () => {
  const { recall, asked } = banksReturning({ colombus: [], 'slack:U1': [] });

  await recallFor({ userId: 'U1', query: 'q' }, { recall });

  assert.ok(
    asked.every((call) => call.options.preferObservations === true),
    'both banks must be recalled with preferObservations, or Hindsight returns each fact twice — once raw, once consolidated',
  );
});

test('recallFor imposes a relevance floor, so an unrelated question recalls nothing rather than everything', async () => {
  const { recall, asked } = banksReturning({ colombus: [], 'slack:U1': [] });

  await recallFor({ userId: 'U1', query: 'the mating habits of the axolotl' }, { recall, minScore: 0.25 });

  assert.ok(
    asked.every((call) => call.options.minScores.final === 0.25),
    'without a score floor Hindsight ranks but never filters, so every memory in the bank comes back regardless of the query',
  );
});

test('recallFor merges both banks and ranks them together by score', async () => {
  const { recall } = banksReturning({
    colombus: [hit('shared low', 0.1), hit('shared high', 0.9)],
    'slack:U123ABC': [hit('personal middle', 0.5)],
  });

  const text = await recallFor({ userId: 'U123ABC', query: 'anything' }, { recall });

  assert.deepEqual(text.split('\n'), [
    '[everyone] shared high',
    '[<@U123ABC>] personal middle',
    '[everyone] shared low',
  ]);
});

test('recallFor truncates to the recall limit, keeping the highest-scoring memories', async () => {
  const { recall } = banksReturning({
    colombus: [hit('first', 0.9), hit('second', 0.8), hit('third', 0.7)],
    'slack:U1': [hit('fourth', 0.6)],
  });

  const text = await recallFor({ userId: 'U1', query: 'q' }, { recall, limit: 2 });

  assert.deepEqual(text.split('\n'), ['[everyone] first', '[everyone] second']);
});

test('recallFor still returns the surviving bank when the other one fails', async () => {
  const { recall } = banksReturning({
    colombus: new Error('Hindsight 500: bank is on fire'),
    'slack:U1': [hit('personal memory survived', 0.4)],
  });

  const text = await recallFor({ userId: 'U1', query: 'q' }, { recall });

  assert.equal(text, '[<@U1>] personal memory survived');
});

test('recallFor throws when every bank fails, so the model is told memory is unavailable', async () => {
  const { recall } = banksReturning({
    colombus: new Error('Hindsight 503: unavailable'),
    'slack:U1': new Error('Hindsight 503: unavailable'),
  });

  await assert.rejects(recallFor({ userId: 'U1', query: 'q' }, { recall }), /Could not reach memory: Hindsight 503: unavailable/);
});

test('recallFor gives up on a bank that hangs past the timeout', async () => {
  const recall = (bank, query, { signal }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ results: [] }), 5_000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      });
    });

  await assert.rejects(
    recallFor({ userId: 'U1', query: 'q' }, { recall, timeoutMs: 10 }),
    /Could not reach memory: Memory recall timed out after 10ms\./,
  );
});

test('recallFor reports an empty result explicitly rather than as an empty string', async () => {
  const { recall } = banksReturning({ colombus: [], 'slack:U1': [] });

  assert.equal(await recallFor({ userId: 'U1', query: 'q' }, { recall }), 'No memories found for that query.');
});

test('recallFor tolerates a bank returning no results field at all', async () => {
  const recall = async () => ({});

  assert.equal(await recallFor({ userId: 'U1', query: 'q' }, { recall }), 'No memories found for that query.');
});

test('retain passes the bank, content, context and metadata straight through to Hindsight', async () => {
  const saved = [];
  const spy = async (bank, content, options) => saved.push({ bank, content, options });

  await retain(
    {
      bank: 'colombus',
      content: 'Deploys are gated on orbit-ci.',
      context: 'Ryan explained the deploy pipeline.',
      metadata: { slack_user: 'U123ABC' },
    },
    { retain: spy },
  );

  assert.deepEqual(saved, [
    {
      bank: 'colombus',
      content: 'Deploys are gated on orbit-ci.',
      options: { context: 'Ryan explained the deploy pipeline.', metadata: { slack_user: 'U123ABC' } },
    },
  ]);
});

test('retain omits an absent context rather than sending an empty one', async () => {
  const saved = [];
  const spy = async (bank, content, options) => saved.push(options);

  await retain({ bank: 'colombus', content: 'A fact.', metadata: { slack_user: 'U1' } }, { retain: spy });

  assert.deepEqual(saved, [{ metadata: { slack_user: 'U1' } }]);
});
