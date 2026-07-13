import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { complete } from '../src/llm.js';
import { customerId, isBudgetExceeded, ensureBudget, setBudget, listCustomers, forgetProvisioned } from '../src/budget.js';

async function* stream(chunks) {
  for (const chunk of chunks) yield chunk;
}

function textReply(content) {
  return stream([{ choices: [{ delta: { content } }] }]);
}

function toolReply(name) {
  return stream([
    {
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name, arguments: '{}' } }] } }],
    },
  ]);
}

function stubAdmin(routes) {
  const seen = [];
  const admin = async (path, options = {}) => {
    seen.push({ path, method: options.method ?? 'GET', body: options.body });
    const handler = routes[`${options.method ?? 'GET'} ${path.split('?')[0]}`];
    if (!handler) throw new Error(`unstubbed route: ${options.method ?? 'GET'} ${path}`);
    return handler(path, options.body);
  };
  return { admin, seen };
}

beforeEach(() => forgetProvisioned());

test('a Slack user id becomes a namespaced LiteLLM customer id', () => {
  assert.equal(customerId('U123ABC'), 'slack:U123ABC');
});

test('complete attributes the call to the Slack user and tags the spend log', async () => {
  const seen = [];
  const create = async (body) => {
    seen.push(body);
    return textReply('hi');
  };

  await complete([{ role: 'user', content: 'hi' }], {
    create,
    tools: [],
    invoke: async () => 'unused',
    userId: 'U123ABC',
    channel: 'C999',
    threadTs: '1700000000.1',
  });

  assert.equal(seen[0].user, 'slack:U123ABC');
  assert.deepEqual(seen[0].metadata, {
    spend_logs_metadata: { slack_user: 'U123ABC', slack_channel: 'C999', slack_thread: '1700000000.1' },
  });
});

test('complete attributes every step of a tool loop, not just the first', async () => {
  const seen = [];
  const create = async (body) => {
    seen.push(body);
    return seen.length === 1 ? toolReply('orbit_github-orbit_overview') : textReply('done');
  };

  await complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'ok', userId: 'U123ABC' });

  assert.equal(seen.length, 2);
  assert.ok(seen.every((body) => body.user === 'slack:U123ABC'));
});

test('complete omits attribution when there is no Slack user', async () => {
  const seen = [];
  const create = async (body) => {
    seen.push(body);
    return textReply('hi');
  };

  await complete([{ role: 'user', content: 'hi' }], { create, tools: [], invoke: async () => 'unused' });

  assert.ok(!('user' in seen[0]));
  assert.ok(!('metadata' in seen[0]));
});

test('ensureBudget provisions an unknown user with the default cap', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => {
      throw new Error('LiteLLM GET /customer/info failed (400): End User Id=slack:U1 does not exist');
    },
    'POST /customer/new': (_path, body) => ({ user_id: body.user_id }),
  });

  await ensureBudget('U1', { admin });

  assert.deepEqual(seen.at(-1), {
    path: '/customer/new',
    method: 'POST',
    body: { user_id: 'slack:U1', max_budget: 5, budget_duration: '30d' },
  });
});

test('ensureBudget leaves an existing budget untouched', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => ({ user_id: 'slack:U1', spend: 3, litellm_budget_table: { max_budget: 25 } }),
  });

  await ensureBudget('U1', { admin });

  assert.deepEqual(
    seen.map((call) => call.method),
    ['GET'],
  );
});

test('ensureBudget only hits the gateway once per user', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => ({ user_id: 'slack:U1', litellm_budget_table: { max_budget: 25 } }),
  });

  await ensureBudget('U1', { admin });
  await ensureBudget('U1', { admin });
  await ensureBudget('U1', { admin });

  assert.equal(seen.length, 1);
});

test('setBudget re-links an existing user to a fresh budget row', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => ({ user_id: 'slack:U1', litellm_budget_table: { max_budget: 5 } }),
    'POST /budget/new': () => ({ budget_id: 'budget-abc' }),
    'POST /customer/update': (_path, body) => body,
  });

  await setBudget('U1', 25, { admin });

  assert.deepEqual(seen.at(-2), {
    path: '/budget/new',
    method: 'POST',
    body: { max_budget: 25, budget_duration: '30d' },
  });
  assert.deepEqual(seen.at(-1), {
    path: '/customer/update',
    method: 'POST',
    body: { user_id: 'slack:U1', budget_id: 'budget-abc' },
  });
});

test('setBudget never sends max_budget to /customer/update — the gateway unlinks the budget when it does', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => ({ user_id: 'slack:U1', litellm_budget_table: { max_budget: 5 } }),
    'POST /budget/new': () => ({ budget_id: 'budget-abc' }),
    'POST /customer/update': (_path, body) => body,
  });

  await setBudget('U1', 25, { admin });

  const update = seen.find((call) => call.path === '/customer/update');
  assert.ok(!('max_budget' in update.body));
});

test('setBudget creates a user who has never spent anything', async () => {
  const { admin, seen } = stubAdmin({
    'GET /customer/info': () => {
      throw new Error('LiteLLM GET /customer/info failed (400): does not exist');
    },
    'POST /customer/new': (_path, body) => body,
  });

  await setBudget('U2', 10, { admin });

  assert.equal(seen.at(-1).path, '/customer/new');
  assert.equal(seen.at(-1).body.max_budget, 10);
});

test('listCustomers reports spend against each cap', async () => {
  const { admin } = stubAdmin({
    'GET /customer/list': () => [
      { user_id: 'slack:U1', spend: 1.5, litellm_budget_table: { max_budget: 5, budget_reset_at: '2026-08-01T00:00:00Z' } },
      { user_id: 'slack:U2', spend: 0.25, litellm_budget_table: null },
    ],
  });

  assert.deepEqual(await listCustomers({ admin }), [
    { userId: 'slack:U1', spend: 1.5, maxBudget: 5, resetsAt: '2026-08-01T00:00:00Z' },
    { userId: 'slack:U2', spend: 0.25, maxBudget: null, resetsAt: null },
  ]);
});

test('isBudgetExceeded recognises what the gateway actually returns', () => {
  assert.ok(isBudgetExceeded({ type: 'budget_exceeded' }));
  assert.ok(isBudgetExceeded({ error: { type: 'budget_exceeded' } }));
  assert.ok(
    isBudgetExceeded({
      message: '429 ExceededBudget: End User=slack:U1 over budget. Spend=8.9e-05, Budget=1e-06',
    }),
  );
  assert.ok(isBudgetExceeded({ message: 'Budget has been exceeded! Current cost: 5.1, Max budget: 5.0' }));

  assert.ok(!isBudgetExceeded({ message: 'connect ECONNREFUSED 127.0.0.1:4000' }));
  assert.ok(!isBudgetExceeded({ type: 'invalid_request_error' }));
});
