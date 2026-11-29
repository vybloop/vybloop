// The agent CLIs under podman: the `loop-agents` volume, mounted read-only into
// every sandbox at /opt/loop (see ../../agent-toolchain.js).
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { BASE_IMAGE } from './sandbox.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = join(__dirname, '../../../inner-container/install-agents.sh');

export const AGENTS_VOLUME = 'loop-agents';

// Mount for every sandbox container. Read-only: Claude Code's auto-updater must
// not rewrite a toolchain shared by every running sandbox (it is disabled via
// DISABLE_AUTOUPDATER too).
export const AGENTS_MOUNT = ['-v', `${AGENTS_VOLUME}:/opt/loop:ro`];

// Versions of the current install ({ id, claude, codex, node }), or null when
// nothing is installed yet. Read straight from the volume on this side.
export async function agentVersions() {
  try {
    const { stdout } = await execFileAsync('podman', [
      'volume', 'inspect', AGENTS_VOLUME, '--format', '{{.Mountpoint}}',
    ], { timeout: 30_000 });
    return JSON.parse(readFileSync(join(stdout.trim(), 'current/versions.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Run install-agents.sh in a throwaway sandbox with the volume writable.
// Resolves to the new versions.
export async function installAgents() {
  const { stdout } = await execFileAsync('podman', [
    'run', '--rm',
    '-v', `${AGENTS_VOLUME}:/opt/loop`,
    '-v', `${INSTALL_SCRIPT}:/install-agents.sh:ro`,
    BASE_IMAGE, 'sh', '/install-agents.sh',
  ], { timeout: 900_000, maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(stdout.trim().split('\n').pop());
}
