// Runs the reference compose parser (`docker compose config --format json`) on a
// repo and returns the normalized model compose.js translates. No daemon is
// involved: DOCKER_HOST points nowhere, so nothing can reach one by accident.
import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';

const execFileAsync = promisify(execFile);

// The standalone `docker-compose` binary (Loop's image ships it), else the
// Docker CLI plugin. LOOP_COMPOSE_BIN overrides, e.g. "docker compose".
function composeCommand() {
  if (process.env.LOOP_COMPOSE_BIN) return process.env.LOOP_COMPOSE_BIN.split(' ');
  for (const dir of (process.env.PATH || '').split(':')) {
    if (dir && existsSync(`${dir}/docker-compose`)) return ['docker-compose'];
  }
  return ['docker', 'compose'];
}

// env: what compose interpolates the file with (data.js composeEnv: HOST_PORT…).
export async function composeModel(repoPath, projectId, env = {}) {
  const [bin, ...pre] = composeCommand();
  try {
    const { stdout } = await execFileAsync(bin, [...pre, '-p', projectId, 'config', '--format', 'json'], {
      cwd: repoPath,
      env: { ...process.env, ...env, DOCKER_HOST: 'unix:///nonexistent/docker.sock' },
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (err) {
    const msg = (err.stderr || err.message || '').trim().split('\n').filter(Boolean).pop() || 'compose config failed';
    throw Object.assign(new Error(`The compose file could not be read: ${msg}`), { status: 422 });
  }
}
