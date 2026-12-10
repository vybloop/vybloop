import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

// The Summary view's git side (docs/summary-view.md), on real repos.
const root = mkdtempSync(join(tmpdir(), 'loop-repos-'));
process.env.LOOP_REPOS_ROOT = root;
const data = await import('../src/data.js');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
const repo = id => join(root, id, 'git');

// `demo` (from setup.js): a repo with two commits.
function freshDemo() {
  const cwd = repo('demo');
  execFileSync('rm', ['-rf', join(root, 'demo')]);
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  writeFileSync(join(cwd, 'a.txt'), 'one\n');
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'First');
  writeFileSync(join(cwd, 'a.txt'), 'two\n');
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'Second');
  data.updateConfig({ gitName: 'T', gitEmail: 't@example.com' });
  data.clearChangeSummary('demo');
  return cwd;
}

test('the agent writes the description until the user edits it; a commit clears it', async () => {
  const cwd = freshDemo();
  assert.equal(await data.setAgentSummary('demo', 'Nothing to describe'), null, 'ignored on a clean tree');
  writeFileSync(join(cwd, 'b.txt'), 'new\n');
  assert.equal((await data.setAgentSummary('demo', 'Added b')).text, 'Added b');
  assert.equal((await data.setAgentSummary('demo', 'Added b, better')).text, 'Added b, better');
  data.setUserSummary('demo', 'My words');
  assert.equal(await data.setAgentSummary('demo', 'Agent again'), null);
  assert.deepEqual({ ...data.getChangeSummary('demo'), at: null }, { text: 'My words', edited: true, at: null });

  const res = await data.commitChanges('demo', { message: data.getChangeSummary('demo').text, all: true });
  assert.equal(res.ok, true);
  assert.equal(git(cwd, 'log', '-1', '--format=%s'), 'My words');
  assert.equal(git(cwd, 'status', '--porcelain'), '', 'Save stages everything');
  assert.deepEqual(data.getChangeSummary('demo'), { text: '', edited: false, at: null });
});

test('emptying the description hands it back to the agent', async () => {
  const cwd = freshDemo();
  writeFileSync(join(cwd, 'b.txt'), 'new\n');
  data.setUserSummary('demo', 'Mine');
  data.setUserSummary('demo', '  ');
  assert.equal((await data.setAgentSummary('demo', 'Agent')).text, 'Agent');
});

test('Undo throws away everything since the last commit, but not ignored files', async () => {
  const cwd = freshDemo();
  writeFileSync(join(cwd, '.gitignore'), 'secret.env\n');
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'Ignore');
  writeFileSync(join(cwd, 'a.txt'), 'changed\n');
  writeFileSync(join(cwd, 'new.txt'), 'x\n');
  writeFileSync(join(cwd, 'secret.env'), 'KEY=1\n');
  await data.setAgentSummary('demo', 'Stuff');
  assert.equal((await data.discardChanges('demo')).ok, true);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(existsSync(join(cwd, 'new.txt')), false);
  assert.equal(existsSync(join(cwd, 'secret.env')), true);
  assert.equal(data.getChangeSummary('demo').text, '');
});

test('history lists commits newest first; going back makes the old version an unsaved change', async () => {
  const cwd = freshDemo();
  const h = await data.getHistory('demo', 1);
  assert.equal(h.total, 2);
  assert.deepEqual(h.versions.map(v => v.subject), ['Second']);
  const first = (await data.getHistory('demo')).versions[1];
  assert.equal(first.subject, 'First');

  writeFileSync(join(cwd, 'dirty.txt'), 'x\n');
  assert.equal((await data.restoreVersion('demo', first.sha)).code, 409, 'not over unsaved work');
  execFileSync('rm', [join(cwd, 'dirty.txt')]);
  assert.equal((await data.restoreVersion('demo', 'nothex!')).code, 400);
  assert.equal((await data.restoreVersion('demo', 'f'.repeat(40))).code, 404);

  writeFileSync(join(cwd, 'later.txt'), 'x\n');
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'Later');
  assert.equal((await data.restoreVersion('demo', first.sha)).ok, true);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(cwd, 'later.txt')), false, 'files added since are removed');
  assert.equal(git(cwd, 'log', '-1', '--format=%s'), 'Later', 'no commit made');
  assert.equal(data.getChangeSummary('demo').text, 'Go back to “First”');
});

test('a repo with no commits has no history', async () => {
  const cwd = repo('cx');
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-q');
  assert.deepEqual(await data.getHistory('cx'), { versions: [], total: 0 });
});

test('Sync merges, and leaves a conflict for someone to resolve', async () => {
  const cwd = freshDemo();
  const remote = join(root, 'remote.git');
  execFileSync('rm', ['-rf', remote]);
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  git(cwd, 'push', '-q', '-u', 'origin', 'main');

  // Someone else pushes a change to a.txt.
  const other = join(root, 'other');
  execFileSync('rm', ['-rf', other]);
  git(root, 'clone', '-q', remote, other);
  writeFileSync(join(other, 'a.txt'), 'theirs\n');
  git(other, 'commit', '-q', '-am', 'Theirs'); git(other, 'push', '-q');

  writeFileSync(join(cwd, 'a.txt'), 'ours\n');
  git(cwd, 'commit', '-q', '-am', 'Ours');

  const res = await data.syncProject('demo');
  assert.equal(res.ok, false);
  assert.equal(res.conflict, true);
  const changes = await data.getChanges('demo');
  assert.deepEqual(changes.filter(f => f.conflict).map(f => f.path), ['a.txt']);
  assert.match((await data.syncProject('demo')).error, /merge is in progress/);

  // Resolved and saved: Sync pushes the merge.
  writeFileSync(join(cwd, 'a.txt'), 'both\n');
  assert.equal((await data.commitChanges('demo', { message: 'Merge', all: true })).ok, true);
  assert.equal((await data.syncProject('demo')).ok, true);
  assert.equal(git(cwd, 'rev-list', '--count', '@{u}..HEAD'), '0');
});
