import { test } from 'node:test';
import assert from 'node:assert/strict';
import { threadHistory } from '../src/thread.js';

const BOT = 'U_BOT';

function fakeClient(pages) {
  const calls = [];
  const queue = [...pages];

  return {
    calls,
    conversations: {
      replies: async (args) => {
        calls.push(args);
        return queue.shift() ?? { messages: [] };
      },
    },
  };
}

test('a fresh mention with no thread becomes a single user turn', async () => {
  const client = fakeClient([]);
  const event = { user: 'U_HUMAN', channel: 'C1', ts: '10.0', text: '<@U_BOT> hello' };

  assert.deepEqual(await threadHistory({ client, event, botUserId: BOT, historyLimit: 20 }), [
    { role: 'user', content: '<@U_HUMAN>: hello' },
  ]);
  assert.equal(client.calls.length, 0);
});

test('a mention inside a thread carries the whole thread as history', async () => {
  const client = fakeClient([
    {
      messages: [
        { user: 'U_HUMAN', ts: '1.0', text: 'we should rewrite the scheduler' },
        { user: 'U_OTHER', ts: '2.0', text: 'agreed, the retry loop is the problem' },
        { user: 'U_BOT', bot_id: 'B_BOT', ts: '3.0', text: 'I looked at `scheduler.js` earlier.' },
        { user: 'U_HUMAN', ts: '4.0', text: '<@U_BOT> what does the retry loop do?' },
      ],
    },
  ]);
  const event = { user: 'U_HUMAN', channel: 'C1', ts: '4.0', thread_ts: '1.0', text: '<@U_BOT> what does the retry loop do?' };

  assert.deepEqual(await threadHistory({ client, event, botUserId: BOT, historyLimit: 20 }), [
    { role: 'user', content: '<@U_HUMAN>: we should rewrite the scheduler' },
    { role: 'user', content: '<@U_OTHER>: agreed, the retry loop is the problem' },
    { role: 'assistant', content: 'I looked at `scheduler.js` earlier.' },
    { role: 'user', content: '<@U_HUMAN>: what does the retry loop do?' },
  ]);
});

test('the thinking placeholder never becomes a trailing assistant turn', async () => {
  const client = fakeClient([
    {
      messages: [
        { user: 'U_HUMAN', ts: '1.0', text: 'kicking off' },
        { user: 'U_HUMAN', ts: '2.0', text: '<@U_BOT> status?' },
        { user: 'U_BOT', bot_id: 'B_BOT', ts: '3.0', text: '_thinking…_' },
      ],
    },
  ]);
  const event = { user: 'U_HUMAN', channel: 'C1', ts: '2.0', thread_ts: '1.0', text: '<@U_BOT> status?' };

  const messages = await threadHistory({ client, event, botUserId: BOT, historyLimit: 20 });

  assert.equal(messages.at(-1).role, 'user');
  assert.deepEqual(messages, [
    { role: 'user', content: '<@U_HUMAN>: kicking off' },
    { role: 'user', content: '<@U_HUMAN>: status?' },
  ]);
});

test('a message posted mid-flight by someone else is not appended after the mention', async () => {
  const client = fakeClient([
    {
      messages: [
        { user: 'U_HUMAN', ts: '1.0', text: '<@U_BOT> look at this' },
        { user: 'U_OTHER', ts: '2.0', text: 'wait, ignore that' },
      ],
    },
  ]);
  const event = { user: 'U_HUMAN', channel: 'C1', ts: '1.0', thread_ts: '1.0', text: '<@U_BOT> look at this' };

  assert.deepEqual(await threadHistory({ client, event, botUserId: BOT, historyLimit: 20 }), [
    { role: 'user', content: '<@U_HUMAN>: look at this' },
  ]);
});

test('threads longer than one page are paginated to the end', async () => {
  const page = (start, count) =>
    Array.from({ length: count }, (_, index) => ({
      user: 'U_HUMAN',
      ts: `${start + index}.0`,
      text: `message ${start + index}`,
    }));

  const client = fakeClient([
    { messages: page(1, 200), response_metadata: { next_cursor: 'c1' } },
    { messages: page(201, 60) },
  ]);
  const event = { user: 'U_HUMAN', channel: 'C1', ts: '999.0', thread_ts: '1.0', text: '<@U_BOT> summarise' };

  const messages = await threadHistory({ client, event, botUserId: BOT, historyLimit: 5 });

  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].cursor, 'c1');
  assert.deepEqual(messages, [
    { role: 'user', content: '<@U_HUMAN>: message 1' },
    { role: 'user', content: '<@U_HUMAN>: message 257' },
    { role: 'user', content: '<@U_HUMAN>: message 258' },
    { role: 'user', content: '<@U_HUMAN>: message 259' },
    { role: 'user', content: '<@U_HUMAN>: message 260' },
    { role: 'user', content: '<@U_HUMAN>: summarise' },
  ]);
});
