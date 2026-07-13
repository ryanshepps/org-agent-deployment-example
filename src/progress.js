import { config } from './config.js';

const PROGRESS_CHAR_LIMIT = 2900;
const REASONING_LINES = 6;
const REASONING_LINE_CHARS = 200;
const TOOL_LINES = 5;
const PLACEHOLDER = '_thinking…_';

export function toolLabel({ name, summary }) {
  const short = name.split('-').at(-1);
  return `:hammer_and_wrench: \`${short}\`${summary ? ` ${summary}` : ''}`;
}

export function toolSummary(args) {
  const value = Object.values(args ?? {}).find((entry) => typeof entry === 'string' && entry.trim());
  if (!value) return '';
  const single = value.replace(/\s+/g, ' ').trim();
  return single.length > 60 ? `${single.slice(0, 60)}…` : single;
}

function quotedTail(reasoning) {
  return reasoning
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-REASONING_LINES)
    .map((line) => (line.length > REASONING_LINE_CHARS ? `${line.slice(0, REASONING_LINE_CHARS)}…` : line))
    .map((line) => `> ${line}`);
}

function clampTail(text) {
  return text.length <= PROGRESS_CHAR_LIMIT ? text : `…${text.slice(-(PROGRESS_CHAR_LIMIT - 1))}`;
}

export function renderProgress({ tools = [], reasoning = '', text = '' }) {
  const answer = text.trim();
  const lines = [
    ...tools.slice(-TOOL_LINES).map(toolLabel),
    ...(answer ? [answer] : quotedTail(reasoning)),
  ];
  return lines.length > 0 ? clampTail(lines.join('\n')) : PLACEHOLDER;
}

export function createProgress({ update, intervalMs = config.slack.streamIntervalMs }) {
  const state = { tools: [], reasoning: '', text: '' };
  let timer = null;
  let rendered = PLACEHOLDER;
  let queue = Promise.resolve();

  const enqueue = (text) => {
    if (text === rendered) return queue;
    rendered = text;
    queue = queue.catch(() => {}).then(() => update(text));
    return queue;
  };

  const flush = () => {
    timer = null;
    enqueue(renderProgress(state)).catch(() => {});
  };

  const onEvent = (event) => {
    if (event.type === 'reasoning') state.reasoning += event.delta;
    else if (event.type === 'text') state.text += event.delta;
    else if (event.type === 'tool') {
      state.tools.push({ name: event.name, summary: event.summary });
      state.text = '';
    }

    timer ??= setTimeout(flush, intervalMs);
  };

  const finish = async (text) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    await queue.catch(() => {});
    await enqueue(text);
  };

  return { onEvent, finish };
}
