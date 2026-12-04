import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listRepos, shapeRepos } from '../src/git-auth.js';

const repo = (owner, name, pushed, extra = {}) => ({
  name, full_name: `${owner}/${name}`, owner: { login: owner }, private: false, pushed_at: pushed,
  clone_url: `https://github.com/${owner}/${name}.git`, default_branch: 'main', ...extra,
});

test('repositories: newest push first, narrowed to an owner, in the UI\'s shape', () => {
  const out = shapeRepos([
    repo('me', 'old', '2026-01-01T00:00:00Z'),
    repo('acme', 'site', '2026-03-01T00:00:00Z', { private: true, default_branch: 'trunk' }),
    repo('Me', 'new', '2026-02-01T00:00:00Z'),
  ], 'me');
  assert.deepEqual(out.map(r => r.fullName), ['Me/new', 'me/old']);
  assert.deepEqual(Object.keys(out[0]).sort(), ['cloneUrl', 'defaultBranch', 'description', 'fullName', 'name', 'owner', 'private', 'pushedAt']);
  const all = shapeRepos([repo('me', 'a', null), repo('acme', 'site', '2026-03-01T00:00:00Z', { private: true, default_branch: 'trunk' })]);
  assert.deepEqual(all.map(r => [r.fullName, r.private, r.defaultBranch]), [['acme/site', true, 'trunk'], ['me/a', false, 'main']]);
});

test('repositories with a token: every page, the token sent, GitHub errors explained', async () => {
  process.env.GITHUB_TOKEN = 'ghp_test';
  try {
    const seen = [];
    const page1 = Array.from({ length: 100 }, (_, i) => repo('me', `r${i}`, '2026-01-01T00:00:00Z'));
    const fetchImpl = async (url, init) => {
      seen.push([url, init.headers.Authorization]);
      const body = /&page=1$/.test(url) ? page1 : [repo('me', 'last', '2026-05-01T00:00:00Z')];
      return { ok: true, json: async () => body };
    };
    const { repos } = await listRepos('', { fetchImpl });
    assert.equal(repos.length, 101);
    assert.equal(repos[0].name, 'last');
    assert.equal(seen.length, 2);
    assert.match(seen[0][0], /^https:\/\/api\.github\.com\/user\/repos\?.*per_page=100&page=1$/);
    assert.equal(seen[0][1], 'Bearer ghp_test');
    const failed = await listRepos('', { fetchImpl: async () => ({ ok: false, status: 403 }) });
    assert.match(failed.error, /403/);
  } finally {
    delete process.env.GITHUB_TOKEN;
  }
});
