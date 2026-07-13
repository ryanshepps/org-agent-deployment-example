const ANY_MENTION = /<@[UW][A-Z0-9_]+(?:\|[^>]*)?>/g;

const SYSTEM_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
  'tombstone',
]);

export function stripMentions(text = '', botUserId) {
  const pattern = botUserId ? new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, 'g') : ANY_MENTION;
  return text.replace(pattern, '').replace(/\s+/g, ' ').trim();
}

function speaker(message) {
  return message.user ?? message.bot_id ?? 'unknown';
}

function isConversational(message) {
  return typeof message.text === 'string' && !SYSTEM_SUBTYPES.has(message.subtype);
}

function withParent(messages, limit) {
  const window = messages.slice(-limit);
  const [parent] = messages;
  return parent && window[0] !== parent ? [parent, ...window] : window;
}

export function toChatMessages(slackMessages, botUserId, historyLimit) {
  const turns = slackMessages
    .filter(isConversational)
    .map((message) => ({
      role: message.user === botUserId ? 'assistant' : 'user',
      content: stripMentions(message.text, botUserId),
      from: speaker(message),
    }))
    .filter((turn) => turn.content.length > 0);

  return withParent(turns, Math.max(1, historyLimit)).map(({ role, content, from }) => ({
    role,
    content: role === 'assistant' ? content : `<@${from}>: ${content}`,
  }));
}
