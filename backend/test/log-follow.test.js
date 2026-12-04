import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A fake kubectl: `logs` prints a line and exits (the stream ending),
// `get pod` answers from a phase file (missing = the pod is gone).
const dir = mkdtempSync(join(tmpdir(), 'loop-logs-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const phase = join(dir, 'phase');
writeFileSync(join(dir, 'kubectl'), `#!/bin/sh
case " $* " in
  *" logs "*) echo "[pod/x/web] hello"; exit 0 ;;
  *" get "*) [ -f ${phase} ] || { echo 'Error from server (NotFound): pods "x" not found' >&2; exit 1; }
             printf '{"status":{"phase":"%s"}}' "$(cat ${phase})" ;;
esac
`);
chmodSync(join(dir, 'kubectl'), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
const { followPodLogs } = await import('../src/runtime/k8s/stacks.js');

test('a log stream that ends restarts while the pod runs, and ends when it is gone', async () => {
  writeFileSync(phase, 'Running');
  const lines = [];
  const ended = new Promise(resolve => {
    const f = followPodLogs('release-x', null, { onLine: l => lines.push(l), onEnd: resolve });
    // After the first stream ends and is restarted, the pod goes away.
    setTimeout(() => rmSync(phase, { force: true }), 2500);
    after(() => f.stop());
  });
  const why = await ended;
  assert.match(why, /exit code 0/);
  assert.ok(lines.filter(l => l === 'web | hello').length >= 2, `restarted at least once: ${JSON.stringify(lines)}`);
});
