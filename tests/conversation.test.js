import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripMentions, toChatMessages } from '../src/conversation.js';

test('stripMentions removes every mention when no bot is named', () => {
  assert.equal(stripMentions('<@U123ABC> hello   there'), 'hello there');
  assert.equal(stripMentions('hey <@W99Z> and <@U1> ping'), 'hey and ping');
  assert.equal(stripMentions('<@U123ABC>'), '');
  assert.equal(stripMentions(), '');
});

test('stripMentions removes only the bot, keeping mentions of other people', () => {
  assert.equal(stripMentions('<@U_BOT> ask <@U_HUMAN> about it', 'U_BOT'), 'ask <@U_HUMAN> about it');
  assert.equal(stripMentions('<@U_BOT|colombus> hi', 'U_BOT'), 'hi');
  assert.equal(stripMentions('<@U_BOT>', 'U_BOT'), '');
});

test('toChatMessages maps the bot to assistant and labels every other speaker', () => {
  const messages = [
    { user: 'U_HUMAN', ts: '1', text: '<@U_BOT> what is 2+2?' },
    { user: 'U_BOT', bot_id: 'B_BOT', ts: '2', text: '4' },
    { user: 'U_OTHER', ts: '3', text: 'thanks' },
  ];

  assert.deepEqual(toChatMessages(messages, 'U_BOT', 20), [
    { role: 'user', content: '<@U_HUMAN>: what is 2+2?' },
    { role: 'assistant', content: '4' },
    { role: 'user', content: '<@U_OTHER>: thanks' },
  ]);
});

test('toChatMessages treats other apps as users, not as the assistant', () => {
  const messages = [
    { bot_id: 'B_DEPLOYBOT', ts: '1', subtype: 'bot_message', text: 'deploy finished' },
    { user: 'U_HUMAN', ts: '2', text: '<@U_BOT> did it work?' },
  ];

  assert.deepEqual(toChatMessages(messages, 'U_BOT', 20), [
    { role: 'user', content: '<@B_DEPLOYBOT>: deploy finished' },
    { role: 'user', content: '<@U_HUMAN>: did it work?' },
  ]);
});

test('toChatMessages drops channel events and empty text', () => {
  const messages = [
    { user: 'U_HUMAN', ts: '1', subtype: 'channel_join', text: 'joined' },
    { user: 'U_HUMAN', ts: '2', text: '<@U_BOT>' },
    { user: 'U_HUMAN', ts: '3', text: 'one' },
  ];

  assert.deepEqual(toChatMessages(messages, 'U_BOT', 20), [{ role: 'user', content: '<@U_HUMAN>: one' }]);
});

test('toChatMessages keeps the thread parent when the window cuts past it', () => {
  const messages = [
    { user: 'U_HUMAN', ts: '1', text: 'the topic' },
    { user: 'U_HUMAN', ts: '2', text: 'one' },
    { user: 'U_HUMAN', ts: '3', text: 'two' },
  ];

  assert.deepEqual(toChatMessages(messages, 'U_BOT', 1), [
    { role: 'user', content: '<@U_HUMAN>: the topic' },
    { role: 'user', content: '<@U_HUMAN>: two' },
  ]);
});

test('toChatMessages never trims away the final turn', () => {
  const messages = Array.from({ length: 49 }, (_, index) => ({
    user: index % 2 === 0 ? 'U_HUMAN' : 'U_BOT',
    bot_id: index % 2 === 0 ? undefined : 'B_BOT',
    ts: String(index),
    text: `message ${index}`,
  }));

  const turns = toChatMessages(messages, 'U_BOT', 20);

  assert.equal(turns.at(-1).role, 'user');
  assert.equal(turns.at(-1).content, '<@U_HUMAN>: message 48');
  assert.equal(turns.at(0).content, '<@U_HUMAN>: message 0');
  assert.equal(turns.length, 21);
});
