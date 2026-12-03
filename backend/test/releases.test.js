import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { getHostPort, getReleasePort, getAppAccess, setAppAccess, saveRelease, getReleases } from '../src/data.js';
import { exportCommit } from '../src/releases.js';
import { translateStack, stackService } from '../src/runtime/k8s/compose.js';
import { appUrls } from '../src/app-urls.js';
import { storageMounter } from '../src/runtime/k8s/instance.js';

test('a release gets its own port, distinct from the dev stack\'s', () => {
  const release = getReleasePort('demo');
  assert.ok(release);
  assert.notEqual(release, getHostPort('demo'));
  assert.equal(getReleasePort('demo'), release, 'stable');
});

test('app access: private by default, validated, per kind', () => {
  assert.deepEqual(getAppAccess('demo', 'release'), { public: false, allowed: [] });
  assert.match(setAppAccess('demo', 'release', { allowed: ['not-an-email'] }).error, /not an email/);
  assert.match(setAppAccess('demo', 'prod', {}).error, /unknown kind/);
  const set = setAppAccess('demo', 'release', { public: false, allowed: [' Ann@Example.com', 'ann@example.com', 'bo@example.org'] });
  assert.deepEqual(set, { public: false, allowed: ['ann@example.com', 'bo@example.org'] });
  assert.deepEqual(getAppAccess('demo', 'dev'), { public: false, allowed: [] }, 'dev is separate');
  setAppAccess('demo', 'dev', { public: true });
  assert.equal(getAppAccess('demo', 'dev').public, true);
});

test('release records are numbered, newest first', () => {
  const a = saveRelease('cx', { commit: 'a'.repeat(40), status: 'deploying' });
  const b = saveRelease('cx', { commit: 'b'.repeat(40), status: 'deploying' });
  assert.deepEqual([a.n, b.n], [1, 2]);
  saveRelease('cx', { n: 1, status: 'failed', error: 'boom' });
  assert.deepEqual(getReleases('cx').map(r => [r.n, r.status]), [[2, 'deploying'], [1, 'failed']]);
});

test('a commit is exported without git metadata or uncommitted work', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'loop-rel-repo-'));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'compose.yml'), 'services: {}\n');
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one']);
  const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD']).toString().trim();
  writeFileSync(join(repo, 'compose.yml'), 'services: { dirty: {} }\n');
  writeFileSync(join(repo, 'scratch.txt'), 'x');

  const dir = join(mkdtempSync(join(tmpdir(), 'loop-rel-')), '1');
  await exportCommit(repo, commit, dir);
  assert.deepEqual(readdirSync(dir).sort(), ['compose.yml']);
  assert.equal(readFileSync(join(dir, 'compose.yml'), 'utf8'), 'services: {}\n');
  assert.ok(!existsSync(join(dir, '.git')));
  await assert.rejects(exportCommit(repo, 'HEAD; rm -rf /', dir), /not a commit id/);
  await assert.rejects(exportCommit(repo, 'f'.repeat(40), dir));
});

test('a release pod and Service are told apart from the dev stack\'s', () => {
  const model = { name: 'demo', services: { web: { image: 'nginx', ports: [{ target: 80, published: '24100', protocol: 'tcp' }] } } };
  const ctx = {
    projectId: 'demo', instance: 'test', repoPath: '/data/demo/release/3', volumeDir: '/state/release-volumes/demo',
    mount: storageMounter({ hostDataRoot: '/srv/data', hostStateRoot: '/srv/state' }), registry: 'r/loop/test', caps: {}, hostNetwork: false,
  };
  const dev = translateStack(model, ctx).pod;
  const rel = translateStack(model, { ...ctx, podName: 'release-demo', stack: 'release', annotations: { 'loop.release': '3' } }).pod;
  assert.equal(rel.metadata.name, 'release-demo');
  assert.equal(rel.metadata.annotations['loop.release'], '3');
  assert.equal(dev.metadata.labels['loop.stack'], 'dev');
  assert.equal(rel.metadata.labels['loop.stack'], 'release');
  const svc = stackService(rel, { access: { public: false, allowed: ['ann@example.com', 'bo@example.org'] } });
  assert.equal(svc.metadata.labels['loop.published'], 'release');
  assert.equal(svc.spec.selector['loop.stack'], 'release');
  assert.deepEqual(svc.metadata.annotations, { 'loop.app/access': 'private', 'loop.app/allowed': 'ann@example.com,bo@example.org' });
  assert.equal(stackService(dev).metadata.annotations, undefined);
});

test('release URLs use their own template', () => {
  const ports = [{ containerPort: 80, protocol: 'tcp' }];
  process.env.LOOP_APP_URL_TEMPLATE = 'https://dev-{project}.apps.test';
  process.env.LOOP_RELEASE_URL_TEMPLATE = 'https://{project}.apps.test';
  try {
    assert.equal(appUrls('demo', ports)[0].url, 'https://dev-demo.apps.test');
    assert.equal(appUrls('demo', ports, { kind: 'release' })[0].url, 'https://demo.apps.test');
  } finally {
    delete process.env.LOOP_APP_URL_TEMPLATE;
    delete process.env.LOOP_RELEASE_URL_TEMPLATE;
  }
});
