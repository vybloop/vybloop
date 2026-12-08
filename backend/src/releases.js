// Releases: a project's deployed app, apart from the dev stack the agent works
// on. Deploying takes a commit (the repo's HEAD, so uncommitted work is never
// deployed), exports its files to /data/<id>/release/<n> (a plain export, no
// git metadata: a worktree would tie the dev repo to a path the sandbox can't
// see), adds the release env as its .env, and has the runtime build and run it
// (runtime.releaseUp). One live release per project; rollback redeploys an
// earlier commit. Workstreams don't deploy: they merge into the project first.
//
// The release env lives at /data/<id>/release.env, outside the repo and every
// sandbox mount. It starts as a copy of the dev repo's .env.
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'fs';
import { join } from 'path';
import { runtime } from './runtime/index.js';
import { getReleases, saveRelease, getAppAccess } from './data.js';
import { startBuildCapture, getOrCreateBuffer } from './log-manager.js';
import { openBuildLog, releaseBuildLog } from './build-logs.js';
import { appUrls } from './app-urls.js';
import { appDomains, withDomains } from './app-domains.js';

const execFileAsync = promisify(execFile);
const MAX_ENV_BYTES = 256 * 1024;
const KEEP_DIRS = 3; // release directories kept besides the live one, for rollback
const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const repoDir = id => `/data/${id}/git`;
const releaseRoot = id => `/data/${id}/release`;
const releaseDir = (id, n) => join(releaseRoot(id), String(n));
const envPath = id => `/data/${id}/release.env`;
export const releaseLogKey = id => `${id}#release`;

const deploying = new Map(); // id -> release n
export const anyDeploying = () => deploying.size > 0;
let onChange = () => {};

// Called once at startup: changes are reported through `notify(id)`; a deploy
// cut short by a Loop restart is marked failed.
export function initReleases({ projectIds, notify }) {
  onChange = notify;
  for (const id of projectIds) {
    for (const r of getReleases(id)) {
      if (r.status === 'deploying') saveRelease(id, { n: r.n, status: 'failed', error: 'interrupted by a Loop restart' });
    }
  }
}

export function getReleaseEnv(id) {
  if (existsSync(envPath(id))) return readFileSync(envPath(id), 'utf8');
  const devEnv = join(repoDir(id), '.env');
  const seed = existsSync(devEnv) ? readFileSync(devEnv, 'utf8') : '';
  setReleaseEnv(id, seed);
  return seed;
}

export function setReleaseEnv(id, text) {
  if (typeof text !== 'string') throw Object.assign(new Error('env must be text'), { status: 400 });
  if (Buffer.byteLength(text) > MAX_ENV_BYTES) throw Object.assign(new Error('env is too large'), { status: 413 });
  mkdirSync(`/data/${id}`, { recursive: true });
  writeFileSync(envPath(id), text, { mode: 0o600 });
}

async function git(id, ...args) {
  return (await execFileAsync('git', ['-C', repoDir(id), ...args], { timeout: 30_000 })).stdout.trim();
}

// What a deploy would take: the repo's HEAD, and whether there's uncommitted
// work it would leave out.
export async function deployCandidate(id) {
  let commit;
  try {
    commit = await git(id, 'rev-parse', 'HEAD');
  } catch {
    return { commit: null };
  }
  const [subject, status] = await Promise.all([
    git(id, 'log', '-1', '--format=%s', commit).catch(() => ''),
    git(id, 'status', '--porcelain').catch(() => ''),
  ]);
  return { commit, subject, dirty: status.length > 0 };
}

// Write commit's files (no .git) into dir, replacing what was there.
export async function exportCommit(repo, commit, dir) {
  if (!COMMIT_RE.test(commit)) throw new Error(`not a commit id: ${commit}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // git archive | tar -x, checking both ends.
  const run = (cmd, args) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    proc.stderr.on('data', d => { err += d; });
    const done = new Promise((resolve, reject) => {
      proc.on('error', reject);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error(err.trim() || `${cmd} exited with ${code}`)));
    });
    return { proc, done };
  };
  const archive = run('git', ['-C', repo, 'archive', '--format=tar', commit]);
  const untar = run('tar', ['-x', '-C', dir]);
  archive.proc.stdout.pipe(untar.proc.stdin);
  archive.proc.stdin.end();
  return Promise.all([archive.done, untar.done]).then(() => {});
}

// Start a deploy of HEAD, or of release `from`'s commit (rollback, or starting
// a stopped release again). Resolves once the release is recorded; the build
// and start continue in the background (see the release log).
export async function deployRelease(id, { from } = {}) {
  if (deploying.has(id)) throw Object.assign(new Error('a deploy is already in progress'), { status: 409 });
  let commit, subject;
  if (from != null) {
    const src = getReleases(id).find(r => r.n === Number(from));
    if (!src) throw Object.assign(new Error(`no release ${from}`), { status: 404 });
    ({ commit, subject } = src);
  } else {
    ({ commit, subject } = await deployCandidate(id));
    if (!commit) throw Object.assign(new Error('nothing to deploy: the repository has no commits yet'), { status: 409 });
  }
  const rec = saveRelease(id, {
    commit, subject, createdAt: new Date().toISOString(), status: 'deploying',
    ...(from != null ? { from: Number(from) } : {}),
  });
  deploying.set(id, rec.n);
  onChange(id);
  run(id, rec).finally(() => {
    deploying.delete(id);
    onChange(id);
  });
  return rec;
}

async function run(id, rec) {
  const buf = startBuildCapture(releaseLogKey(id), openBuildLog(id, 'release', rec.n));
  const dir = releaseDir(id, rec.n);
  buf.add(`[loop] Deploying release ${rec.n}: ${rec.commit.slice(0, 12)} ${rec.subject || ''}`);
  try {
    await exportCommit(repoDir(id), rec.commit, dir);
    const env = getReleaseEnv(id);
    if (env.trim()) writeFileSync(join(dir, '.env'), env, { mode: 0o600 });
    await runtime.releaseUp(id, dir, rec.n, buf);
    saveRelease(id, { n: rec.n, status: 'deployed', liveAt: new Date().toISOString() });
    buf.add(`[loop] Release ${rec.n} is live`);
    pruneDirs(id, rec.n);
  } catch (err) {
    const why = err.userMessage ?? err.message;
    if (err.userMessage) console.error(`[release] ${id} release ${rec.n} failed:`, err.message);
    saveRelease(id, { n: rec.n, status: 'failed', error: why });
    buf.add(`[loop] Release ${rec.n} failed: ${why}`);
  } finally {
    buf.endBuild();
  }
}

// Keep the new release's directory and the newest few others.
function pruneDirs(id, live) {
  let dirs;
  try { dirs = readdirSync(releaseRoot(id)).map(Number).filter(Number.isInteger); } catch { return; }
  const keep = new Set([live, ...dirs.filter(n => n !== live).sort((a, b) => b - a).slice(0, KEEP_DIRS)]);
  for (const n of dirs) if (!keep.has(n)) rmSync(releaseDir(id, n), { recursive: true, force: true });
}

export async function stopRelease(id) {
  await runtime.releaseDown(id);
  onChange(id);
}

// Everything the UI shows about a project's releases.
export async function releaseSummary(id) {
  const releases = getReleases(id);
  const [{ state, release }, ports, candidate, domains] = await Promise.all([
    runtime.releaseState(id).catch(() => ({ state: 'unknown', release: null })),
    runtime.releasePorts(id).catch(() => []),
    deployCandidate(id),
    // Its custom domains (app-domains.js), if this Loop has a domains service.
    appDomains ? appDomains.forProject(id).catch(() => []) : [],
  ]);
  return {
    releases,
    // The release the running pod is, if any; the newest deployed one is what
    // "Start" brings back after a stop.
    live: release,
    lastDeployed: releases.find(r => r.status === 'deployed')?.n ?? null,
    deploying: deploying.get(id) ?? null,
    state,
    // The first port's URL is its first routed custom domain, if any.
    ports: withDomains(appUrls(id, ports, { kind: 'release' }), domains),
    domains,
    candidate,
    access: getAppAccess(id, 'release'),
  };
}

// The last deploy's output since Loop started: [{ time, service, msg }].
export function releaseLog(id) {
  return getOrCreateBuffer(releaseLogKey(id)).snapshot();
}

// Release n's build output: [{ time, msg }], or null when it isn't kept.
export function releaseBuild(id, n) {
  return releaseBuildLog(id, n);
}
