#!/usr/bin/env node
// Would these projects' stacks run under the k8s runtime? Runs every repo in a
// Loop data directory through the compose parser and the k8s translator and
// prints one line per project: OK (with any warnings) or the reason it can't.
//
//   node scripts/compose-corpus.js <data-dir> [--json]
//
// Reads only; nothing is built or started. Not part of `npm test`, because the
// corpus is a real instance's private data, never committed.
import { readdirSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { composeModel } from '../src/runtime/k8s/compose-config.js';
import { translateStack } from '../src/runtime/k8s/compose.js';

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
const [dataDir, flag] = process.argv.slice(2);
if (!dataDir) {
  console.error('usage: compose-corpus.js <data-dir> [--json]');
  process.exit(2);
}

const results = [];
for (const id of readdirSync(dataDir).sort()) {
  const repo = resolve(dataDir, id, 'git');
  if (!COMPOSE_FILES.some(f => existsSync(join(repo, f)))) continue;
  try {
    const model = await composeModel(repo, id, { HOST_PORT: '24000' });
    const plan = translateStack(model, {
      projectId: id, instance: 'corpus', repoPath: repo, hostRepoPath: repo,
      volumeRoot: `/state/volumes/${id}`, registry: 'registry/loop/corpus',
      caps: { kvm: true, gpu: true, gpuCount: 1, userns: true }, hostNetwork: false,
    });
    results.push({ id, ok: true, warnings: plan.warnings, services: plan.pod.spec.containers.length });
  } catch (err) {
    results.push({ id, ok: false, error: err.message });
  }
}

if (flag === '--json') {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const r of results) {
    console.log(r.ok ? `OK    ${r.id}${r.warnings.length ? `  (${r.warnings.join('; ')})` : ''}` : `FAIL  ${r.id}: ${r.error}`);
  }
  const bad = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - bad}/${results.length} translate; ${bad} need a change or an opt-in.`);
}
