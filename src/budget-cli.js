import { config } from './config.js';
import { getCustomer, setBudget, listCustomers } from './budget.js';

function usd(amount) {
  return `$${Number(amount ?? 0).toFixed(4)}`;
}

function describe(customer) {
  const cap = customer.maxBudget === null ? 'no cap' : usd(customer.maxBudget);
  const resets = customer.resetsAt ? ` — resets ${new Date(customer.resetsAt).toISOString().slice(0, 10)}` : '';
  return `${customer.userId.padEnd(24)} ${usd(customer.spend).padStart(10)} / ${cap}${resets}`;
}

async function list() {
  const customers = await listCustomers();
  if (customers.length === 0) {
    console.log('No Slack users have spent anything yet.');
    return;
  }
  customers
    .sort((a, b) => b.spend - a.spend)
    .forEach((customer) => console.log(describe(customer)));
}

async function show(slackUserId) {
  const customer = await getCustomer(slackUserId);
  if (!customer) {
    console.log(`${slackUserId} has no budget yet — defaults to ${usd(config.budget.defaultUsd)} on first use.`);
    return;
  }
  console.log(
    describe({
      userId: customer.user_id,
      spend: customer.spend,
      maxBudget: customer.litellm_budget_table?.max_budget ?? null,
      resetsAt: customer.litellm_budget_table?.budget_reset_at ?? null,
    }),
  );
}

async function set(slackUserId, amount) {
  const maxBudget = Number(amount);
  if (!Number.isFinite(maxBudget) || maxBudget < 0) {
    throw new Error(`Not a valid budget: ${amount}`);
  }
  await setBudget(slackUserId, maxBudget);
  console.log(`${slackUserId} may now spend ${usd(maxBudget)} per ${config.budget.period}.`);
}

const [command, ...args] = process.argv.slice(2);

const commands = {
  list: () => list(),
  show: () => show(args[0]),
  set: () => set(args[0], args[1]),
};

if (!commands[command] || (command !== 'list' && !args[0])) {
  console.error('Usage:\n  npm run budget -- list\n  npm run budget -- show U123ABC\n  npm run budget -- set U123ABC 25');
  process.exit(1);
}

try {
  await commands[command]();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
