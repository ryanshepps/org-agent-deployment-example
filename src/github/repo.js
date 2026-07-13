import { installationToken } from './auth.js';
import { config } from '../config.js';

const MAX_FILE_BYTES = 120_000;
const API = 'https://api.github.com';

async function gh(path, { searchParams, accept = 'application/vnd.github+json' } = {}) {
  const url = new URL(path.startsWith('http') ? path : `${API}${path}`);
  if (searchParams) {
    for (const [key, value] of Object.entries(searchParams)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${await installationToken()}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (!response.ok) {
    throw new Error(`GitHub ${response.status} on ${url.pathname}: ${(await response.text()).slice(0, 300)}`);
  }
  return accept.includes('raw') ? response.text() : response.json();
}

function repoPath(suffix) {
  return `/repos/${config.github.owner}/${config.github.repo}${suffix}`;
}

export async function overview() {
  const [repo, languages] = await Promise.all([gh(repoPath('')), gh(repoPath('/languages'))]);
  let readme = '';
  try {
    readme = await gh(repoPath('/readme'), { accept: 'application/vnd.github.raw' });
  } catch {
    readme = '(no README)';
  }

  return {
    full_name: repo.full_name,
    description: repo.description,
    default_branch: repo.default_branch,
    visibility: repo.visibility,
    pushed_at: repo.pushed_at,
    open_issues: repo.open_issues_count,
    languages,
    readme: readme.slice(0, 8_000),
  };
}

export async function listDirectory({ path = '', ref }) {
  const entries = await gh(repoPath(`/contents/${encodeURI(path)}`), { searchParams: { ref } });
  if (!Array.isArray(entries)) {
    return [{ name: entries.name, path: entries.path, type: entries.type, size: entries.size }];
  }
  return entries
    .map((entry) => ({ name: entry.name, path: entry.path, type: entry.type, size: entry.size }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

export async function readFile({ path, ref, start_line, end_line }) {
  const raw = await gh(repoPath(`/contents/${encodeURI(path)}`), {
    searchParams: { ref },
    accept: 'application/vnd.github.raw',
  });

  const lines = raw.split('\n');
  const from = start_line ? Math.max(1, start_line) : 1;
  const to = end_line ? Math.min(lines.length, end_line) : lines.length;
  const selected = lines.slice(from - 1, to);

  const numbered = selected.map((line, index) => `${from + index}\t${line}`).join('\n');
  const truncated = numbered.length > MAX_FILE_BYTES;

  return {
    path,
    total_lines: lines.length,
    shown: `${from}-${to}`,
    truncated,
    content: truncated ? `${numbered.slice(0, MAX_FILE_BYTES)}\n… (truncated)` : numbered,
  };
}

export async function searchCode({ query, limit = 15 }) {
  const scoped = `${query} repo:${config.github.owner}/${config.github.repo}`;
  const result = await gh('/search/code', {
    searchParams: { q: scoped, per_page: Math.min(limit, 30) },
    accept: 'application/vnd.github.text-match+json',
  });

  return {
    total: result.total_count,
    matches: (result.items ?? []).map((item) => ({
      path: item.path,
      fragments: (item.text_matches ?? []).map((match) => match.fragment.trim().slice(0, 400)),
    })),
  };
}

export async function listCommits({ path, limit = 10 }) {
  const commits = await gh(repoPath('/commits'), { searchParams: { path, per_page: Math.min(limit, 30) } });
  return commits.map((commit) => ({
    sha: commit.sha.slice(0, 8),
    author: commit.commit.author?.name,
    date: commit.commit.author?.date,
    message: commit.commit.message.split('\n')[0],
  }));
}

export async function listPullRequests({ state = 'open', limit = 10 }) {
  const pulls = await gh(repoPath('/pulls'), { searchParams: { state, per_page: Math.min(limit, 30) } });
  return pulls.map((pull) => ({
    number: pull.number,
    title: pull.title,
    state: pull.state,
    author: pull.user?.login,
    created_at: pull.created_at,
    url: pull.html_url,
  }));
}

export async function listIssues({ state = 'open', limit = 10 }) {
  const issues = await gh(repoPath('/issues'), { searchParams: { state, per_page: Math.min(limit, 30) } });
  return issues
    .filter((issue) => !issue.pull_request)
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      state: issue.state,
      author: issue.user?.login,
      created_at: issue.created_at,
      url: issue.html_url,
    }));
}
