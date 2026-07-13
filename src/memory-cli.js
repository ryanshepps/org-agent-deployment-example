import { config } from './config.js';
import { listBanks, listMemories, getMemory, forgetMemory, clearBank } from './memory.js';

function day(timestamp) {
  return timestamp ? new Date(timestamp).toISOString().slice(0, 10) : '—';
}

function oneLine(text, width = 90) {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim();
  return single.length > width ? `${single.slice(0, width)}…` : single;
}

async function banks() {
  const all = await listBanks();
  if (all.length === 0) {
    console.log(`No banks yet. The shared bank "${config.memory.sharedBank}" appears once something is saved to it.`);
    return;
  }

  all
    .sort((a, b) => b.facts - a.facts)
    .forEach((bank) => console.log(`${bank.bankId.padEnd(24)} ${String(bank.facts).padStart(5)} fact(s)   updated ${day(bank.updatedAt)}`));
}

async function memories(bank) {
  const { total, items } = await listMemories(bank);
  if (items.length === 0) {
    console.log(`${bank} holds no memories.`);
    return;
  }

  console.log(`${bank} — ${total} memory/memories\n`);
  items.forEach((item) =>
    console.log(`${item.id}  ${day(item.createdAt)}  ${(item.type ?? '').padEnd(11)}  ${oneLine(item.text)}`),
  );
}

async function show(bank, memoryId) {
  console.log(JSON.stringify(await getMemory(bank, memoryId), null, 2));
}

async function forget(bank, memoryId) {
  try {
    await forgetMemory(bank, memoryId);
  } catch (error) {
    if (/only world\/experience facts can be curated/i.test(error.message)) {
      throw new Error(
        `${memoryId} is an observation. Hindsight derives observations from source facts and regenerates them, so forgetting one achieves nothing — forget the source fact instead and the observation goes with it. \`npm run memory -- list ${bank}\` shows the type of each memory.`,
      );
    }
    throw error;
  }

  console.log(`Invalidated ${memoryId} in ${bank}. It is excluded from recall; the Hindsight UI can revert it.`);
}

async function clear(bank) {
  await clearBank(bank);
  console.log(`Cleared every memory in ${bank}.`);
}

const [command, ...args] = process.argv.slice(2);

const commands = {
  list: () => (args[0] ? memories(args[0]) : banks()),
  show: () => show(args[0], args[1]),
  forget: () => forget(args[0], args[1]),
  clear: () => clear(args[0]),
};

const arity = { list: 0, show: 2, forget: 2, clear: 1 };

if (!commands[command] || args.filter(Boolean).length < arity[command]) {
  console.error(
    [
      'Usage:',
      '  npm run memory -- list                          every bank, with fact counts',
      '  npm run memory -- list colombus                 memories in one bank',
      '  npm run memory -- show colombus <memory-id>',
      '  npm run memory -- forget colombus <memory-id>   invalidate one memory (reversible in the UI)',
      '  npm run memory -- clear slack:U123ABC           delete every memory in a bank',
      '',
      'Hindsight scopes memories by bank, so show/forget need the bank the memory lives in.',
    ].join('\n'),
  );
  process.exit(1);
}

try {
  await commands[command]();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
