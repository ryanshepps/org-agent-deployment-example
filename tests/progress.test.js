import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, renderProgress, toolLabel, toolSummary } from '../src/progress.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function recorder() {
  const updates = [];
  return { updates, update: async (text) => void updates.push(text) };
}

test('renderProgress shows a placeholder until something streams', () => {
  assert.equal(renderProgress({}), '_thinking…_');
});

test('renderProgress quotes the tail of the reasoning while the model thinks', () => {
  const reasoning = Array.from({ length: 9 }, (_, index) => `line ${index}`).join('\n');

  assert.equal(
    renderProgress({ reasoning }),
    ['> line 3', '> line 4', '> line 5', '> line 6', '> line 7', '> line 8'].join('\n'),
  );
});

test('renderProgress replaces the reasoning with the answer once the answer starts', () => {
  assert.equal(renderProgress({ reasoning: 'pondering', text: 'The answer is' }), 'The answer is');
});

test('renderProgress keeps tool lines above the reasoning and the answer', () => {
  const state = {
    tools: [{ name: 'orbit_github-orbit_read_file', summary: 'src/user.ts' }],
    reasoning: 'reading it now',
    text: '',
  };

  assert.equal(renderProgress(state), [':hammer_and_wrench: `orbit_read_file` src/user.ts', '> reading it now'].join('\n'));
});

test('renderProgress truncates a long paragraph of reasoning to one readable line', () => {
  const rendered = renderProgress({ reasoning: 'x'.repeat(500) });

  assert.equal(rendered, `> ${'x'.repeat(200)}…`);
});

test('renderProgress keeps the tail when the update would exceed the Slack limit', () => {
  const rendered = renderProgress({ text: 'x'.repeat(4000) });

  assert.equal(rendered.length, 2900);
  assert.ok(rendered.startsWith('…x'));
});

test('toolLabel drops the gateway prefix from the tool name', () => {
  assert.equal(toolLabel({ name: 'orbit_github-orbit_overview', summary: '' }), ':hammer_and_wrench: `orbit_overview`');
});

test('toolSummary picks the first string argument and truncates it', () => {
  assert.equal(toolSummary({ recursive: true, path: 'src/user.ts' }), 'src/user.ts');
  assert.equal(toolSummary({ query: 'a'.repeat(80) }), `${'a'.repeat(60)}…`);
  assert.equal(toolSummary({ limit: 5 }), '');
  assert.equal(toolSummary(undefined), '');
});

test('createProgress coalesces a burst of deltas into a single update', async () => {
  const { updates, update } = recorder();
  const progress = createProgress({ update, intervalMs: 1 });

  for (const character of 'thinking hard') progress.onEvent({ type: 'reasoning', delta: character });
  await tick();

  assert.deepEqual(updates, ['> thinking hard']);
});

test('createProgress leaves the final answer as the last update', async () => {
  const { updates, update } = recorder();
  const progress = createProgress({ update, intervalMs: 1 });

  progress.onEvent({ type: 'reasoning', delta: 'weighing it up' });
  await tick();
  progress.onEvent({ type: 'text', delta: 'Yes.' });
  await progress.finish('Yes, and here is why.');
  await tick();

  assert.deepEqual(updates.at(-1), 'Yes, and here is why.');
  assert.ok(updates.includes('> weighing it up'));
});

test('createProgress cancels a pending update so it cannot land after the answer', async () => {
  const { updates, update } = recorder();
  const progress = createProgress({ update, intervalMs: 50 });

  progress.onEvent({ type: 'reasoning', delta: 'still thinking' });
  await progress.finish('Done.');
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.deepEqual(updates, ['Done.']);
});

test('createProgress drops the preamble text once a tool call starts', async () => {
  const { updates, update } = recorder();
  const progress = createProgress({ update, intervalMs: 1 });

  progress.onEvent({ type: 'text', delta: 'Let me look.' });
  await tick();
  progress.onEvent({ type: 'tool', name: 'orbit_github-orbit_read_file', summary: 'src/user.ts' });
  progress.onEvent({ type: 'reasoning', delta: 'got the file' });
  await tick();

  assert.deepEqual(updates, [
    'Let me look.',
    [':hammer_and_wrench: `orbit_read_file` src/user.ts', '> got the file'].join('\n'),
  ]);
});

test('createProgress skips an update when the render has not changed', async () => {
  const { updates, update } = recorder();
  const progress = createProgress({ update, intervalMs: 1 });

  progress.onEvent({ type: 'text', delta: 'Same' });
  await tick();
  progress.onEvent({ type: 'text', delta: '  ' });
  await tick();

  assert.deepEqual(updates, ['Same']);
});

test('createProgress keeps streaming after a failed Slack update', async () => {
  const updates = [];
  let calls = 0;
  const update = async (text) => {
    calls += 1;
    if (calls === 1) throw new Error('ratelimited');
    updates.push(text);
  };
  const progress = createProgress({ update, intervalMs: 1 });

  progress.onEvent({ type: 'reasoning', delta: 'first' });
  await tick();
  progress.onEvent({ type: 'reasoning', delta: '\nsecond' });
  await tick();
  await progress.finish('final');

  assert.deepEqual(updates, ['> first\n> second', 'final']);
});
