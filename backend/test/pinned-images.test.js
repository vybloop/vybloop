// What Loop's images are built from is pinned: a moving tag would change
// between two builds of the same commit, and never reach an image whose tag
// is a hash of its Dockerfile's directory (claude-inner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('every base image has a digest, or an exact version', () => {
  for (const path of ['inner-container/Dockerfile', 'k8s/loop.Dockerfile']) {
    const froms = [...read(path).matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1]);
    assert.ok(froms.length, path);
    for (const ref of froms.filter(r => r !== 'scratch' && !r.includes('${'))) {
      assert.match(ref, /@sha256:[0-9a-f]{64}$|:v\d+\.\d+\.\d+$/, `${path}: ${ref}`);
    }
  }
});

test('one BuildKit version everywhere: the client, the daemon, the installer', () => {
  const versions = ['k8s/loop.Dockerfile', 'k8s/shared/buildkit.yaml', 'backend/src/runtime/k8s/buildkit.js', 'install.sh']
    .flatMap(path => {
      const found = [...read(path).matchAll(/buildkit(?::|\/releases\/download\/|-)(v\d+\.\d+\.\d+)/g)].map(m => m[1]);
      assert.ok(found.length, path);
      return found;
    });
  assert.equal(new Set(versions).size, 1, versions.join(', '));
});
