// Git credential broker. Git operations (in Loop's own process AND inside the
// sandboxes) authenticate to GitHub via a credential helper instead of a token
// baked into the remote URL. The helper asks for fresh credentials per
// request, so short-lived GitHub App installation tokens are always current.
//
// One helper, two routes: in a sandbox (LOOP_API_URL and LOOP_SANDBOX_TOKEN
// set) it hands over to loop-api.js, i.e. the sandbox API; in Loop's own
// container it asks this broker over a Unix socket in Loop's /tmp, which no
// sandbox can see.
import { createServer } from 'net';
import { writeFileSync, chmodSync, unlinkSync, existsSync, rmSync } from 'fs';
import { execFileSync } from 'child_process';
import { getCredentialForOwner } from './git-auth.js';
import { API_CLIENT_PATH } from './sandbox-client.js';

const SOCKET_PATH = '/tmp/loop-git-credential.sock';
// Where older Loop versions put the socket: on the volume shared with every
// sandbox. Removed at startup.
const OLD_SOCKET_PATH = '/claudeconfig/loop-git-credential.sock';
const HELPER_PATH = '/claudeconfig/loop-git-credential.js';
// Shared global gitconfig, pointed at by GIT_CONFIG_GLOBAL in both the backend
// process and the sandboxes.
export const GIT_CONFIG_PATH = '/claudeconfig/gitconfig';

// Node credential helper. Reads git's key=value request on stdin, derives the
// repo owner from the path, and asks the broker for a credential.
const HELPER_SCRIPT = `#!/usr/bin/env node
const net = require('net');
if (process.argv[2] !== 'get') process.exit(0); // only handle credential lookups
if (process.env.LOOP_API_URL && process.env.LOOP_SANDBOX_TOKEN) {
  const r = require('child_process').spawnSync(process.execPath, ['${API_CLIENT_PATH}', 'git-credential', 'get'],
    { stdio: 'inherit' });
  process.exit(r.status || 0);
}
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  const fields = {};
  for (const line of input.split('\\n')) {
    const i = line.indexOf('=');
    if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const owner = (fields.path || '').split('/')[0] || '';
  const req = JSON.stringify({ host: fields.host || '', owner }) + '\\n';
  const client = net.createConnection('${SOCKET_PATH}', () => client.write(req));
  let buf = '';
  client.on('data', d => { buf += d; });
  client.on('end', () => {
    try {
      const cred = JSON.parse(buf);
      if (cred && cred.username) {
        process.stdout.write('username=' + cred.username + '\\n');
        process.stdout.write('password=' + (cred.password || '') + '\\n');
      }
    } catch {}
    process.exit(0);
  });
  client.on('error', () => process.exit(0));
});
`;

function install() {
  writeFileSync(HELPER_PATH, HELPER_SCRIPT, { mode: 0o755 });
  // Merge into the shared gitconfig (don't overwrite — identity lives here too).
  execFileSync('git', ['config', '--file', GIT_CONFIG_PATH, 'credential.helper', `!node ${HELPER_PATH}`]);
  // useHttpPath gives the helper the repo path, so it can tell which owner/install.
  execFileSync('git', ['config', '--file', GIT_CONFIG_PATH, 'credential.useHttpPath', 'true']);
  // Interactive git (commit without -m, rebase -i) needs an editor; the inner
  // containers ship nano and nothing else, and neither they nor the backend set
  // $EDITOR for git to fall back on. Setting it here covers both, since they
  // share this file via GIT_CONFIG_GLOBAL.
  execFileSync('git', ['config', '--file', GIT_CONFIG_PATH, 'core.editor', 'nano']);
  // Loop and the sandboxes run as host root, while repos carried over from the
  // Docker setup are owned by its poduser (uid 1001). Git refuses to work in a
  // repo owned by someone else ("dubious ownership"), which would break every
  // git operation there. Each sandbox only sees its own repo, so trusting all
  // is safe here.
  execFileSync('git', ['config', '--file', GIT_CONFIG_PATH, '--replace-all', 'safe.directory', '*']);
  try { chmodSync(GIT_CONFIG_PATH, 0o666); } catch {}
}

export function startCredentialBroker() {
  try {
    install();
  } catch (err) {
    console.error('[git-cred] failed to install helper:', err.message);
  }

  rmSync(OLD_SOCKET_PATH, { force: true });
  if (existsSync(SOCKET_PATH)) {
    try { unlinkSync(SOCKET_PATH); } catch {}
  }

  const server = createServer((socket) => {
    let buf = '';
    socket.on('data', async (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl < 0) return; // one newline-terminated request per connection
      const line = buf.slice(0, nl);
      buf = '';
      let owner = '';
      try { owner = JSON.parse(line).owner || ''; } catch {}
      let cred = null;
      try {
        cred = await getCredentialForOwner(owner);
      } catch (e) {
        console.error('[git-cred] lookup failed:', e.message);
      }
      socket.end(JSON.stringify(cred || {}));
    });
    socket.on('error', () => {});
  });

  server.listen(SOCKET_PATH, () => {
    // Only Loop's own git (same user) connects.
    try { chmodSync(SOCKET_PATH, 0o600); } catch {}
    console.log('[git-cred] listening on', SOCKET_PATH);
  });

  server.on('error', (err) => {
    console.error('[git-cred] server error:', err.message);
  });

  return server;
}
