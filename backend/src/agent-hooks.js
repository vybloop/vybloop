// Agent hooks: Claude Code's Stop / UserPromptSubmit and Codex's notify, which
// tell Loop when an agent finishes a turn or picks up a prompt. The scripts
// report over the sandbox API (sandbox-api.js) through loop-api.js.
import { readFileSync, writeFileSync, rmSync, existsSync } from 'fs';
import { API_CLIENT_PATH } from './sandbox-client.js';

const HOOK_SCRIPT_PATH = '/claudeconfig/loop-notify-done.sh';
const START_SCRIPT_PATH = '/claudeconfig/loop-notify-start.sh';
const SETTINGS_PATH = '/claudeconfig/settings.json';
// Left behind by Loop versions that took these events over a Unix socket.
const OLD_SOCKET_PATH = '/claudeconfig/loop-events.sock';

export function notifyScript(event) {
  return `#!/bin/sh
exec node ${API_CLIENT_PATH} event ${event}
`;
}

// Replace an existing loop hook (matched by script name) or append one.
function mergeHook(settings, hookName, scriptPath, marker) {
  const hookEntry = { hooks: [{ type: 'command', command: `bash ${scriptPath}` }] };
  const entries = settings.hooks[hookName] ?? [];
  const idx = entries.findIndex(h => h.hooks?.some(e => e.command?.includes(marker)));
  if (idx >= 0) entries[idx] = hookEntry;
  else entries.push(hookEntry);
  settings.hooks[hookName] = entries;
}

export function installAgentHooks() {
  // Stop -> agent-done (the turn finished); UserPromptSubmit -> agent-start
  // (the agent picked up a prompt and is working). Codex only has the former.
  writeFileSync(HOOK_SCRIPT_PATH, notifyScript('agent-done'), { mode: 0o755 });
  writeFileSync(START_SCRIPT_PATH, notifyScript('agent-start'), { mode: 0o755 });

  let settings = {};
  if (existsSync(SETTINGS_PATH)) {
    try { settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')); } catch {}
  }
  if (!settings.hooks) settings.hooks = {};
  mergeHook(settings, 'Stop', HOOK_SCRIPT_PATH, 'loop-notify-done');
  mergeHook(settings, 'UserPromptSubmit', START_SCRIPT_PATH, 'loop-notify-start');
  writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));

  rmSync(OLD_SOCKET_PATH, { force: true });
}
