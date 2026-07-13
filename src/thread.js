import { config } from './config.js';
import { toChatMessages } from './conversation.js';

const PAGE_SIZE = 200;
const MAX_MESSAGES = 1000;

async function fetchThread({ client, channel, threadTs }) {
  const messages = [];
  let cursor;

  do {
    const page = await client.conversations.replies({
      channel,
      ts: threadTs,
      limit: PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    messages.push(...(page.messages ?? []));
    cursor = page.response_metadata?.next_cursor || null;
  } while (cursor && messages.length < MAX_MESSAGES);

  return messages;
}

export async function threadHistory({ client, event, botUserId, historyLimit = config.bot.historyLimit }) {
  if (!event.thread_ts) return toChatMessages([event], botUserId, historyLimit);

  const thread = await fetchThread({ client, channel: event.channel, threadTs: event.thread_ts });
  const earlier = thread.filter((message) => message.ts < event.ts);
  return toChatMessages([...earlier, event], botUserId, historyLimit);
}
