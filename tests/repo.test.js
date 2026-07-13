import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { listDirectory, readFile, searchCode } from '../src/github/repo.js';

const realFetch = globalThis.fetch;
let responses;

function stub(matcher, body, { text = false } = {}) {
  responses.push({ matcher, body, text });
}

beforeEach(() => {
  responses = [];
  globalThis.fetch = async (url) => {
    const href = url.toString();

    if (href.includes('/access_tokens')) {
      return new Response(
        JSON.stringify({ token: 'ghs_test', expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
        { status: 200 },
      );
    }

    const match = responses.find((entry) => href.includes(entry.matcher));
    if (!match) return new Response('not stubbed', { status: 404 });

    return new Response(match.text ? match.body : JSON.stringify(match.body), { status: 200 });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('listDirectory puts directories first, then sorts by name', async () => {
  stub('/contents/', [
    { name: 'README.md', path: 'README.md', type: 'file', size: 10 },
    { name: 'packages', path: 'packages', type: 'dir', size: 0 },
    { name: 'apps', path: 'apps', type: 'dir', size: 0 },
  ]);

  const entries = await listDirectory({ path: '' });
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['apps', 'packages', 'README.md'],
  );
});

test('listDirectory wraps a single file response in an array', async () => {
  stub('/contents/', { name: 'package.json', path: 'package.json', type: 'file', size: 42 });

  const entries = await listDirectory({ path: 'package.json' });
  assert.deepEqual(entries, [{ name: 'package.json', path: 'package.json', type: 'file', size: 42 }]);
});

test('readFile numbers lines and honours start_line/end_line', async () => {
  stub('/contents/', 'alpha\nbravo\ncharlie\ndelta', { text: true });

  const result = await readFile({ path: 'x.txt', start_line: 2, end_line: 3 });
  assert.equal(result.total_lines, 4);
  assert.equal(result.shown, '2-3');
  assert.equal(result.truncated, false);
  assert.equal(result.content, '2\tbravo\n3\tcharlie');
});

test('readFile clamps an end_line beyond the end of the file', async () => {
  stub('/contents/', 'one\ntwo', { text: true });

  const result = await readFile({ path: 'x.txt', start_line: 1, end_line: 999 });
  assert.equal(result.shown, '1-2');
  assert.equal(result.content, '1\tone\n2\ttwo');
});

test('searchCode scopes the query to the configured repo', async () => {
  let seen;
  globalThis.fetch = async (url) => {
    const href = url.toString();
    if (href.includes('/access_tokens')) {
      return new Response(
        JSON.stringify({ token: 'ghs_test', expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
        { status: 200 },
      );
    }
    seen = new URL(href);
    return new Response(JSON.stringify({ total_count: 1, items: [{ path: 'a.ts', text_matches: [{ fragment: ' hit ' }] }] }), {
      status: 200,
    });
  };

  const result = await searchCode({ query: 'createUser' });
  assert.match(seen.searchParams.get('q'), /createUser repo:Lasting-Software\/orbit/);
  assert.deepEqual(result.matches, [{ path: 'a.ts', fragments: ['hit'] }]);
});
