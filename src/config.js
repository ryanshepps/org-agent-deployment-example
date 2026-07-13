import 'dotenv/config';

const REQUIRED = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length > 0) {
  throw new Error(`Missing required environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
}

const litellmPort = Number(process.env.LITELLM_PORT ?? 4000);
const litellmUrl = process.env.LITELLM_BASE_URL ?? `http://localhost:${litellmPort}`;

const hindsightPort = Number(process.env.HINDSIGHT_PORT ?? 8888);
const hindsightUrl = process.env.HINDSIGHT_BASE_URL ?? `http://localhost:${hindsightPort}`;

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

const reasoningEffort = (process.env.LITELLM_REASONING_EFFORT ?? 'medium').toLowerCase();
const maxTokens = Number(process.env.LITELLM_MAX_TOKENS ?? 64000);

if (!REASONING_EFFORTS.includes(reasoningEffort)) {
  throw new Error(`LITELLM_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(', ')} — got "${reasoningEffort}".`);
}

export const config = {
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    streamIntervalMs: Number(process.env.SLACK_STREAM_INTERVAL_MS ?? 900),
  },
  litellm: {
    baseUrl: `${litellmUrl.replace(/\/+$/, '')}/v1`,
    mcpUrl: `${litellmUrl.replace(/\/+$/, '')}/mcp/`,
    adminUrl: litellmUrl.replace(/\/+$/, ''),
    apiKey: process.env.LITELLM_MASTER_KEY ?? 'sk-not-needed',
    masterKey: process.env.LITELLM_MASTER_KEY ?? 'sk-not-needed',
    model: process.env.LITELLM_MODEL ?? 'claude-sonnet-5',
    maxTokens,
    maxToolSteps: Number(process.env.LITELLM_MAX_TOOL_STEPS ?? 8),
    reasoningEffort,
  },
  budget: {
    defaultUsd: Number(process.env.BUDGET_DEFAULT_USD ?? 5),
    period: process.env.BUDGET_PERIOD ?? '30d',
  },
  github: {
    appId: process.env.GITHUB_APP_ID,
    installationId: process.env.GITHUB_INSTALLATION_ID,
    privateKeyPath: process.env.GITHUB_PRIVATE_KEY_PATH,
    owner: process.env.GITHUB_OWNER ?? 'Lasting-Software',
    repo: process.env.GITHUB_REPO ?? 'orbit',
  },
  mcp: {
    port: Number(process.env.MCP_PORT ?? 8790),
  },
  memory: {
    baseUrl: hindsightUrl.replace(/\/+$/, ''),
    sharedBank: process.env.MEMORY_SHARED_BANK ?? 'colombus',
    recallLimit: Number(process.env.MEMORY_RECALL_LIMIT ?? 8),
    minScore: Number(process.env.MEMORY_MIN_SCORE ?? 0.01),
    timeoutMs: Number(process.env.MEMORY_TIMEOUT_MS ?? 2000),
  },
  bot: {
    systemPrompt:
      process.env.BOT_SYSTEM_PROMPT ??
      [
        'You are Colombus, a helpful assistant living in a Slack workspace.',
        'You have read-only tools for the Lasting-Software/orbit GitHub repository.',
        'When you are asked anything about that repository, use the tools to read the actual code before answering — never guess or answer from memory.',
        'Chain tools as needed: search or list directories to locate files, then read them.',
        'Ground every claim in what you read, and cite the file paths (and line numbers when useful) you relied on.',
        'If the tools cannot find something, say so plainly instead of inventing an answer.',
        'Before answering, call `local-recall_memory`. You have been taught things you will not otherwise remember. Never assume you have no memory of a topic without checking. Prefer what the GitHub tools show about current code over what memory says — memory can be stale.',
        'When someone teaches you something durable — a team convention, a decision, a preference — call `local-propose_memory` to offer it for saving. That tool writes nothing: it asks the human, and only their click saves it. Never claim you have remembered something; say you have offered it for saving. Propose at most one fact per turn.',
        'You see a Slack thread as a transcript: each human turn is prefixed with the speaker as `<@U123>:`. That prefix identifies who is talking — never write it yourself, and never repeat it in your reply.',
        'The last turn is the message addressed to you; earlier turns are context. Refer to people as <@U123> when you need to address them.',
        'Keep replies concise and use Slack mrkdwn (*bold*, _italic_, `code`) rather than full Markdown. Never use headings.',
      ].join(' '),
    historyLimit: Number(process.env.BOT_HISTORY_LIMIT ?? 20),
  },
};
