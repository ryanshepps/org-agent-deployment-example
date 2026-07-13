import pkg from '@slack/bolt';
import { config } from './config.js';
import { complete, health } from './llm.js';
import { stripMentions } from './conversation.js';
import { threadHistory } from './thread.js';
import { ensureBudget, isBudgetExceeded } from './budget.js';
import { createProgress } from './progress.js';
import { ACTION_PATTERN, proposalMessage, resolveProposal } from './approval.js';

const { App, LogLevel } = pkg;

const app = new App({
  token: config.slack.botToken,
  appToken: config.slack.appToken,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

async function respond({ event, client, botUserId }) {
  const prompt = stripMentions(event.text, botUserId);
  if (!prompt) return;

  const threadTs = event.thread_ts ?? event.ts;
  const placeholder = await client.chat.postMessage({
    channel: event.channel,
    thread_ts: threadTs,
    text: '_thinking…_',
  });

  const progress = createProgress({
    update: (text) => client.chat.update({ channel: event.channel, ts: placeholder.ts, text }),
  });

  let proposal = null;

  try {
    await ensureBudget(event.user);

    const messages = await threadHistory({ client, event, botUserId });
    const reply = await complete(messages, {
      userId: event.user,
      channel: event.channel,
      threadTs,
      onEvent: progress.onEvent,
      propose: (candidate) => {
        proposal = candidate;
      },
      log: (message) => app.logger.info(message),
    });

    await progress.finish(reply);
  } catch (error) {
    app.logger.error(error);
    await progress.finish(
      isBudgetExceeded(error)
        ? `:coin: You have used your AI budget for this period. Ask an admin to raise it with \`npm run budget -- set ${event.user} <usd>\`.`
        : `:warning: LiteLLM call failed: \`${error.message}\``,
    );
    return;
  }

  if (!proposal) return;

  try {
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: threadTs,
      ...proposalMessage(proposal),
    });
  } catch (error) {
    app.logger.error(error);
  }
}

app.event('app_mention', async ({ event, client, context }) => {
  await respond({ event, client, botUserId: context.botUserId });
});

app.event('message', async ({ event, client, context }) => {
  if (event.channel_type !== 'im') return;
  if (event.bot_id || event.subtype) return;
  await respond({ event, client, botUserId: context.botUserId });
});

app.action(ACTION_PATTERN, async ({ ack, body, action, client }) => {
  await ack();

  const message = await resolveProposal({
    actionId: action.action_id,
    value: action.value,
    userId: body.user.id,
    channel: body.channel.id,
    threadTs: body.message.thread_ts ?? body.message.ts,
  });

  await client.chat.update({ channel: body.channel.id, ts: body.message.ts, ...message });
});

app.error(async (error) => {
  app.logger.error(error);
});

const { models, tools, memory } = await health();
app.logger.info(
  `LiteLLM reachable at ${config.litellm.baseUrl} — ${models.length} model(s), ${tools.length} tool(s): ${tools.join(', ') || 'none'}`,
);
app.logger.info(
  memory.error
    ? `Memory unreachable at ${config.memory.baseUrl} — ${memory.error}. Colombus will answer without it.`
    : `Hindsight reachable at ${config.memory.baseUrl} — v${memory.version}, shared bank "${config.memory.sharedBank}".`,
);

await app.start();
app.logger.info(`Colombus is running. Routing "${config.litellm.model}" through LiteLLM.`);
