import { sharedBank, userBank, retain } from './memory.js';

export const SAVE_SHARED = 'memory_save_shared';
export const SAVE_USER = 'memory_save_user';
export const DISCARD = 'memory_discard';

export const ACTION_PATTERN = /^memory_(save_shared|save_user|discard)$/;

const SLACK_VALUE_LIMIT = 2000;

function button(text, actionId, value, style) {
  return {
    type: 'button',
    action_id: actionId,
    text: { type: 'plain_text', text },
    value,
    ...(style ? { style } : {}),
  };
}

function quote(content) {
  return content
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

export function proposalMessage(candidate) {
  const value = JSON.stringify(candidate);
  if (value.length > SLACK_VALUE_LIMIT) {
    throw new Error(`Proposal payload is ${value.length} characters; Slack allows ${SLACK_VALUE_LIMIT} in a button value.`);
  }

  const body = [`:brain: *Remember this?*`, quote(candidate.content), ...(candidate.context ? [`_${candidate.context}_`] : [])].join('\n');

  return {
    text: `Remember this? ${candidate.content}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body } },
      {
        type: 'actions',
        elements: [
          button('Save for everyone', SAVE_SHARED, value, 'primary'),
          button('Save just for me', SAVE_USER, value),
          button('Discard', DISCARD, value, 'danger'),
        ],
      },
    ],
  };
}

function terminal(text) {
  return { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] };
}

export async function resolveProposal({ actionId, value, userId, channel, threadTs }, deps = {}) {
  const save = deps.retain ?? retain;
  const candidate = JSON.parse(value);
  const quoted = quote(candidate.content);

  if (actionId === DISCARD) {
    return terminal(`:wastebasket: Not saved — <@${userId}> discarded this.\n${quoted}`);
  }

  const shared = actionId === SAVE_SHARED;
  const bank = shared ? sharedBank() : userBank(userId);

  try {
    await save({
      bank,
      content: candidate.content,
      context: candidate.context || undefined,
      metadata: {
        slack_user: userId,
        ...(channel ? { slack_channel: channel } : {}),
        ...(threadTs ? { slack_thread: threadTs } : {}),
        ...(candidate.proposedBy ? { proposed_by: candidate.proposedBy } : {}),
      },
    });
  } catch (error) {
    return terminal(`:warning: Couldn't save that — ${error.message}\n${quoted}`);
  }

  return terminal(
    shared
      ? `:white_check_mark: Saved for everyone — <@${userId}>\n${quoted}`
      : `:white_check_mark: Saved just for <@${userId}>\n${quoted}`,
  );
}
