import { config } from './config.js';

const BUDGET_EXCEEDED = 'budget_exceeded';

export function isBudgetExceeded(error) {
  if (error?.type === BUDGET_EXCEEDED || error?.error?.type === BUDGET_EXCEEDED) return true;
  return /ExceededBudget|Budget has been exceeded/i.test(error?.message ?? '');
}

export function customerId(slackUserId) {
  return `slack:${slackUserId}`;
}

async function admin(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${config.litellm.adminUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.litellm.masterKey}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const detail = payload?.error?.message ?? payload?.detail ?? text;
    throw new Error(`LiteLLM ${method} ${path} failed (${response.status}): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
  return payload;
}

export async function getCustomer(slackUserId, deps = {}) {
  const call = deps.admin ?? admin;
  try {
    return await call(`/customer/info?end_user_id=${encodeURIComponent(customerId(slackUserId))}`);
  } catch (error) {
    if (/\(400\)|\(404\)/.test(error.message)) return null;
    throw error;
  }
}

export async function createCustomer(slackUserId, maxBudget, deps = {}) {
  const call = deps.admin ?? admin;
  return call('/customer/new', {
    method: 'POST',
    body: {
      user_id: customerId(slackUserId),
      max_budget: maxBudget,
      budget_duration: config.budget.period,
    },
  });
}

export async function setBudget(slackUserId, maxBudget, deps = {}) {
  const call = deps.admin ?? admin;
  const existing = await getCustomer(slackUserId, deps);
  if (!existing) return createCustomer(slackUserId, maxBudget, deps);

  const { budget_id: budgetId } = await call('/budget/new', {
    method: 'POST',
    body: { max_budget: maxBudget, budget_duration: config.budget.period },
  });

  return call('/customer/update', {
    method: 'POST',
    body: { user_id: customerId(slackUserId), budget_id: budgetId },
  });
}

export async function listCustomers(deps = {}) {
  const call = deps.admin ?? admin;
  const customers = await call('/customer/list');
  return (Array.isArray(customers) ? customers : []).map((customer) => ({
    userId: customer.user_id,
    spend: customer.spend ?? 0,
    maxBudget: customer.litellm_budget_table?.max_budget ?? null,
    resetsAt: customer.litellm_budget_table?.budget_reset_at ?? null,
  }));
}

const provisioned = new Set();

export async function ensureBudget(slackUserId, deps = {}) {
  if (provisioned.has(slackUserId)) return;

  const existing = await getCustomer(slackUserId, deps);
  if (!existing) {
    await createCustomer(slackUserId, config.budget.defaultUsd, deps);
  }
  provisioned.add(slackUserId);
}

export function forgetProvisioned() {
  provisioned.clear();
}
