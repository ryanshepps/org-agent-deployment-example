import OpenAI from 'openai';
import { config } from './config.js';
import { listTools, callTool } from './tools/index.js';
import { customerId } from './budget.js';
import { toolSummary } from './progress.js';
import { health as memoryHealth } from './memory.js';

const client = new OpenAI({
  baseURL: config.litellm.baseUrl,
  apiKey: config.litellm.apiKey,
});

function parseArguments(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function runToolCall(call, invoke, context) {
  const args = parseArguments(call.function?.arguments);
  if (args === null) {
    return { role: 'tool', tool_call_id: call.id, content: `Error: arguments were not valid JSON: ${call.function?.arguments}` };
  }

  try {
    return { role: 'tool', tool_call_id: call.id, content: await invoke(call.function.name, args, context) };
  } catch (error) {
    return { role: 'tool', tool_call_id: call.id, content: `Error: ${error.message}` };
  }
}

function toolContext({ userId, channel, threadTs, propose, log = console.warn }) {
  let offered = 0;

  return {
    userId,
    channel,
    threadTs,
    propose: (candidate) => {
      offered += 1;
      if (offered > 1) {
        log(`Dropped a second memory proposal in one turn: ${candidate.content}`);
        return false;
      }
      propose?.(candidate);
      return true;
    },
  };
}

function attribution({ userId, channel, threadTs }) {
  if (!userId) return {};

  return {
    user: customerId(userId),
    metadata: {
      spend_logs_metadata: {
        slack_user: userId,
        ...(channel ? { slack_channel: channel } : {}),
        ...(threadTs ? { slack_thread: threadTs } : {}),
      },
    },
  };
}

function reasoning() {
  const effort = config.litellm.reasoningEffort;
  if (effort === 'none') return { thinking: { type: 'disabled' } };

  return {
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort },
  };
}

function mergeToolCall(calls, delta) {
  const index = delta.index ?? calls.length;
  const call = (calls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
  if (delta.id) call.id = delta.id;
  if (delta.function?.name) call.function.name += delta.function.name;
  if (delta.function?.arguments) call.function.arguments += delta.function.arguments;
}

function mergeThinkingBlock(blocks, delta) {
  const open = blocks.at(-1);
  if (!open || open.type !== delta.type || open.signature) {
    blocks.push({ ...delta, ...(delta.type === 'thinking' ? { thinking: delta.thinking ?? '' } : {}) });
    return;
  }

  if (delta.thinking) open.thinking += delta.thinking;
  if (delta.signature) open.signature = delta.signature;
}

export async function collectStream(stream, onEvent) {
  const toolCalls = [];
  const thinkingBlocks = [];
  let content = '';
  let reasoningContent = '';
  let finishReason = null;

  for await (const chunk of stream) {
    finishReason = chunk.choices?.[0]?.finish_reason ?? finishReason;

    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.reasoning_content) {
      reasoningContent += delta.reasoning_content;
      onEvent({ type: 'reasoning', delta: delta.reasoning_content });
    }

    if (delta.content) {
      content += delta.content;
      onEvent({ type: 'text', delta: delta.content });
    }

    for (const block of delta.thinking_blocks ?? []) mergeThinkingBlock(thinkingBlocks, block);
    for (const call of delta.tool_calls ?? []) mergeToolCall(toolCalls, call);
  }

  const calls = toolCalls.filter(Boolean);

  return {
    role: 'assistant',
    content: content || null,
    finish_reason: finishReason,
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(thinkingBlocks.length > 0 ? { thinking_blocks: thinkingBlocks } : {}),
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
  };
}

export async function complete(messages, deps = {}) {
  const create = deps.create ?? ((body) => client.chat.completions.create(body));
  const invoke = deps.invoke ?? callTool;
  const tools = deps.tools ?? (await listTools());
  const maxSteps = deps.maxSteps ?? config.litellm.maxToolSteps;
  const onEvent = deps.onEvent ?? (() => {});
  const caller = attribution(deps);
  const context = toolContext(deps);

  const conversation = [{ role: 'system', content: config.bot.systemPrompt }, ...messages];

  for (let step = 0; step < maxSteps; step += 1) {
    const stream = await create({
      model: config.litellm.model,
      max_tokens: config.litellm.maxTokens,
      messages: conversation,
      stream: true,
      stream_options: { include_usage: true },
      ...reasoning(),
      ...caller,
      ...(tools.length > 0 ? { tools } : {}),
    });

    const { finish_reason: finishReason, ...message } = await collectStream(stream, onEvent);

    if (!message.tool_calls) {
      const text = message.content?.trim();
      if (text) return text;

      throw new Error(
        finishReason === 'length'
          ? `The model spent its entire ${config.litellm.maxTokens}-token budget thinking and never answered. Raise LITELLM_MAX_TOKENS, or lower LITELLM_REASONING_EFFORT.`
          : 'LiteLLM streamed neither content nor a tool call.',
      );
    }

    for (const call of message.tool_calls) {
      onEvent({ type: 'tool', name: call.function.name, summary: toolSummary(parseArguments(call.function.arguments)) });
    }

    conversation.push(message);
    conversation.push(...(await Promise.all(message.tool_calls.map((call) => runToolCall(call, invoke, context)))));
  }

  throw new Error(`The model was still calling tools after ${maxSteps} steps.`);
}

export async function health(deps = {}) {
  const models = deps.models ?? (() => client.models.list());
  const tools = deps.tools ?? listTools;
  const memory = deps.memory ?? memoryHealth;

  const [modelList, toolList, memoryState] = await Promise.all([
    models(),
    tools(),
    memory().then(
      (info) => ({ version: info?.api_version ?? 'unknown' }),
      (error) => ({ error: error.message }),
    ),
  ]);

  return {
    models: modelList.data.map((model) => model.id),
    tools: toolList.map((tool) => tool.function.name),
    memory: memoryState,
  };
}
