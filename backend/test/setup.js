// Imported first by every test: point data.js at an empty throwaway database
// (never a real instance's data/projects.json) before anything loads it.
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'loop-test-'));
process.env.LOOP_DB_PATH = join(dir, 'projects.json');
process.env.LOOP_BUILD_LOGS_ROOT = join(dir, 'build-logs');
process.env.LOOP_SHARED_FILES_ROOT = join(dir, 'shared-files');
writeFileSync(process.env.LOOP_DB_PATH, JSON.stringify({
  config: { timezone: 'Europe/Berlin', agentCli: 'claude' },
  projects: [{ id: 'demo', name: 'demo' }, { id: 'cx', name: 'cx', agentCli: 'codex' },
    { id: 'cp', name: 'cp', agentCli: 'copilot' }, { id: 'ag', name: 'ag', agentCli: 'antigravity' }],
}));
