import { HindsightClient, createClient, createConfig, sdk } from '@vectorize-io/hindsight-client';
import { config } from './config.js';

export const MAX_CONTENT_CHARS = 1200;
export const MAX_CONTEXT_CHARS = 300;

export function sharedBank() {
  return config.memory.sharedBank;
}

export function userBank(slackUserId) {
  return `slack:${slackUserId}`;
}

let hindsight = null;
let generated = null;

function client() {
  hindsight ??= new HindsightClient({ baseUrl: config.memory.baseUrl });
  return hindsight;
}

function raw() {
  generated ??= createClient(createConfig({ baseUrl: config.memory.baseUrl }));
  return generated;
}

async function unwrap(result) {
  const { data, error, response } = await result;
  if (error !== undefined) {
    const detail = typeof error === 'string' ? error : JSON.stringify(error);
    throw new Error(`Hindsight ${response?.status ?? '???'}: ${detail}`);
  }
  return data;
}

async function withTimeout(timeoutMs, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Memory recall timed out after ${timeoutMs}ms.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function recallBank(bank, query, recall, { timeoutMs, minScore }) {
  const response = await withTimeout(timeoutMs, (signal) =>
    recall(bank.id, query, {
      signal,
      preferObservations: true,
      minScores: { final: minScore },
    }),
  );

  return (response?.results ?? []).map((result) => ({
    origin: bank.origin,
    text: result.text,
    score: result.scores?.final ?? 0,
  }));
}

export async function recallFor({ userId, query }, deps = {}) {
  const recall = deps.recall ?? ((bank, text, options) => client().recall(bank, text, options));
  const timeoutMs = deps.timeoutMs ?? config.memory.timeoutMs;
  const limit = deps.limit ?? config.memory.recallLimit;
  const minScore = deps.minScore ?? config.memory.minScore;

  const banks = [
    { id: sharedBank(), origin: 'everyone' },
    { id: userBank(userId), origin: `<@${userId}>` },
  ];

  const settled = await Promise.allSettled(banks.map((bank) => recallBank(bank, query, recall, { timeoutMs, minScore })));
  const survivors = settled.filter((outcome) => outcome.status === 'fulfilled');

  if (survivors.length === 0) {
    throw new Error(`Could not reach memory: ${settled[0].reason.message}`);
  }

  const memories = survivors
    .flatMap((outcome) => outcome.value)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  if (memories.length === 0) return 'No memories found for that query.';

  return memories.map((memory) => `[${memory.origin}] ${memory.text}`).join('\n');
}

export async function retain({ bank, content, context, metadata }, deps = {}) {
  const save = deps.retain ?? ((id, text, options) => client().retain(id, text, options));

  return save(bank, content, {
    ...(context ? { context } : {}),
    ...(metadata ? { metadata } : {}),
  });
}

export async function health(deps = {}) {
  const version = deps.getVersion ?? (() => client().getVersion());
  return version();
}

export async function listBanks(deps = {}) {
  const call = deps.listBanks ?? (() => unwrap(sdk.listBanks({ client: raw() })));
  const response = await call();

  return (response?.banks ?? []).map((bank) => ({
    bankId: bank.bank_id,
    facts: bank.fact_count ?? 0,
    updatedAt: bank.updated_at ?? null,
  }));
}

export async function listMemories(bank, deps = {}) {
  const call = deps.listMemories ?? ((id, options) => client().listMemories(id, options));
  const response = await call(bank, { limit: deps.limit ?? 100, state: 'valid' });

  return {
    total: response?.total ?? 0,
    items: (response?.items ?? []).map((item) => ({
      id: item.id,
      text: item.text,
      type: item.fact_type ?? null,
      createdAt: item.date ?? null,
    })),
  };
}

export async function getMemory(bank, memoryId, deps = {}) {
  const call = deps.getMemory ?? ((id, memory) => unwrap(sdk.getMemory({ client: raw(), path: { bank_id: id, memory_id: memory } })));
  return call(bank, memoryId);
}

export async function forgetMemory(bank, memoryId, deps = {}) {
  const call =
    deps.updateMemory ??
    ((id, memory) =>
      unwrap(
        sdk.updateMemory({
          client: raw(),
          path: { bank_id: id, memory_id: memory },
          body: { state: 'invalidated', reason: 'Forgotten via npm run memory -- forget' },
        }),
      ));

  return call(bank, memoryId);
}

export async function clearBank(bank, deps = {}) {
  const call = deps.clearBank ?? ((id) => unwrap(sdk.clearBankMemories({ client: raw(), path: { bank_id: id } })));
  return call(bank);
}
