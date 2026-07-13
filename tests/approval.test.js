import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAVE_SHARED, SAVE_USER, DISCARD, ACTION_PATTERN, proposalMessage, resolveProposal } from '../src/approval.js';
import { config } from '../src/config.js';

const CANDIDATE = {
  content: 'Deploys to orbit are gated on the orbit-ci check passing.',
  context: 'Ryan explained the deploy pipeline.',
  proposedBy: 'U_RYAN',
};

function clicked(actionId, { userId = 'U_ALICE', candidate = CANDIDATE } = {}) {
  return {
    actionId,
    value: JSON.stringify(candidate),
    userId,
    channel: 'C_ENG',
    threadTs: '1720000000.000100',
  };
}

function retainSpy(behaviour = async () => ({ id: 'mem-1' })) {
  const saved = [];
  return {
    saved,
    retain: async (args) => {
      saved.push(args);
      return behaviour(args);
    },
  };
}

test('a proposal renders the fact with three buttons, each carrying the whole candidate', () => {
  const message = proposalMessage(CANDIDATE);

  const [section, actions] = message.blocks;
  assert.match(section.text.text, /Remember this\?/);
  assert.match(section.text.text, /> Deploys to orbit are gated on the orbit-ci check passing\./);

  assert.deepEqual(
    actions.elements.map((element) => element.action_id),
    [SAVE_SHARED, SAVE_USER, DISCARD],
  );
  assert.ok(actions.elements.every((element) => JSON.parse(element.value).content === CANDIDATE.content));
  assert.ok(message.text.includes(CANDIDATE.content));
});

test('every button action id matches the pattern app.js listens on', () => {
  for (const actionId of [SAVE_SHARED, SAVE_USER, DISCARD]) {
    assert.match(actionId, ACTION_PATTERN);
  }
});

test('a proposal too large for a Slack button value is refused rather than silently truncated', () => {
  assert.throws(
    () => proposalMessage({ content: 'x'.repeat(2100), context: '', proposedBy: 'U1' }),
    /Slack allows 2000 in a button value/,
  );
});

test('Save for everyone retains to the shared bank with the full provenance trail', async () => {
  const { retain, saved } = retainSpy();

  const message = await resolveProposal(clicked(SAVE_SHARED), { retain });

  assert.deepEqual(saved, [
    {
      bank: config.memory.sharedBank,
      content: CANDIDATE.content,
      context: CANDIDATE.context,
      metadata: {
        slack_user: 'U_ALICE',
        slack_channel: 'C_ENG',
        slack_thread: '1720000000.000100',
        proposed_by: 'U_RYAN',
      },
    },
  ]);
  assert.match(message.text, /Saved for everyone — <@U_ALICE>/);
});

test('Save just for me retains to the clicking user’s own bank, not the proposer’s', async () => {
  const { retain, saved } = retainSpy();

  const message = await resolveProposal(clicked(SAVE_USER, { userId: 'U_ALICE' }), { retain });

  assert.equal(saved[0].bank, 'slack:U_ALICE');
  assert.equal(saved[0].metadata.proposed_by, 'U_RYAN');
  assert.match(message.text, /Saved just for <@U_ALICE>/);
});

test('Discard writes nothing at all', async () => {
  const { retain, saved } = retainSpy();

  const message = await resolveProposal(clicked(DISCARD), { retain });

  assert.deepEqual(saved, []);
  assert.match(message.text, /Not saved — <@U_ALICE> discarded this/);
});

test('every resolution replaces the buttons, so a stale click can do nothing', async () => {
  const { retain } = retainSpy();

  for (const actionId of [SAVE_SHARED, SAVE_USER, DISCARD]) {
    const message = await resolveProposal(clicked(actionId), { retain });
    assert.ok(message.blocks.every((block) => block.type !== 'actions'));
  }
});

test('a failing retain surfaces on the message and keeps the fact readable', async () => {
  const { retain } = retainSpy(async () => {
    throw new Error('Hindsight 500: extraction LLM unavailable');
  });

  const message = await resolveProposal(clicked(SAVE_SHARED), { retain });

  assert.match(message.text, /Couldn't save that — Hindsight 500: extraction LLM unavailable/);
  assert.ok(message.text.includes(CANDIDATE.content));
  assert.ok(message.blocks.every((block) => block.type !== 'actions'));
});

test('two people clicking at once each land on a terminal state — a duplicate memory, never a corruption', async () => {
  const { retain, saved } = retainSpy();

  const [alice, bob] = await Promise.all([
    resolveProposal(clicked(SAVE_SHARED, { userId: 'U_ALICE' }), { retain }),
    resolveProposal(clicked(SAVE_SHARED, { userId: 'U_BOB' }), { retain }),
  ]);

  assert.equal(saved.length, 2);
  assert.ok(saved.every((entry) => entry.bank === config.memory.sharedBank && entry.content === CANDIDATE.content));
  assert.match(alice.text, /Saved for everyone — <@U_ALICE>/);
  assert.match(bob.text, /Saved for everyone — <@U_BOB>/);
});

test('a proposal saved without a context does not send an empty one to Hindsight', async () => {
  const { retain, saved } = retainSpy();

  await resolveProposal(clicked(SAVE_SHARED, { candidate: { content: 'A bare fact.', context: '', proposedBy: 'U1' } }), { retain });

  assert.equal(saved[0].context, undefined);
});
