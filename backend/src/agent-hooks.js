// Agent hooks, for every agent CLI: they tell Loop when an agent finishes a
// turn or picks up a prompt, and tell the agent what the memory guard stopped.
// The scripts report over the sandbox API (sandbox-api.js) through loop-api.js,
// which knows the agent from LOOP_AGENT_CLI (agent-cli.js) and answers in its
// format.
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { API_CLIENT_PATH } from './sandbox-client.js';

const CONFIG = '/claudeconfig';
const HOOK_SCRIPT_PATH = `${CONFIG}/loop-notify-done.sh`;
const START_SCRIPT_PATH = `${CONFIG}/loop-notify-start.sh`;
const MEMORY_SCRIPT_PATH = `${CONFIG}/loop-memory-note.sh`;
// Left behind by Loop versions that took these events over a Unix socket.
const OLD_SOCKET_PATH = '/claudeconfig/loop-events.sock';

export function notifyScript(event) {
  return `#!/bin/sh
exec node ${API_CLIENT_PATH} event ${event}
`;
}

// After every tool call: if the memory guard (sandbox/loop-memory.cjs) stopped
// a program, tell the agent why. Nearly always there's no note, and then it
// starts nothing. (Antigravity wants an answer from every hook.)
export function memoryNoteScript() {
  return `#!/bin/sh
if [ ! -s "\${LOOP_MEMORY_NOTE:-/tmp/loop-memory-note}" ]; then
  [ "$LOOP_AGENT_CLI" != antigravity ] || echo '{}'
  exit 0
fi
exec node ${API_CLIENT_PATH} memory-note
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

// A JSON file the user or the CLI may have written to as well. null: it's there
// but can't be read as JSON, so leave it alone.
export function readJson(path) {
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

const command = script => ({ type: 'command', command: `bash ${script}` });

// Where each CLI looks for the user's hooks, below `root` (/claudeconfig).
export function writeHookConfigs(root = CONFIG) {
  // Claude Code and Codex: the same format, in files the user may add to.
  // Both: a command whose program was stopped may fail or not.
  for (const [file, events] of [
    ['settings.json', ['PostToolUse', 'PostToolUseFailure']],
    ['codex/hooks.json', ['PostToolUse']],
  ]) {
    const path = join(root, file);
    const settings = readJson(path) ?? (file === 'settings.json' ? {} : null);
    if (!settings) { console.error(`[agent-hooks] ${path} isn't valid JSON; left as it is`); continue; }
    settings.hooks ??= {};
    mergeHook(settings, 'Stop', HOOK_SCRIPT_PATH, 'loop-notify-done');
    mergeHook(settings, 'UserPromptSubmit', START_SCRIPT_PATH, 'loop-notify-start');
    for (const event of events) mergeHook(settings, event, MEMORY_SCRIPT_PATH, 'loop-memory-note');
    writeJson(path, settings);
  }

  // Copilot reads every file in hooks/, so this one is Loop's. Under these
  // event names the input has Claude Code's fields. A command that exits
  // non-zero is a PostToolUse too.
  writeJson(join(root, 'copilot/hooks/loop.json'), {
    version: 1,
    hooks: {
      UserPromptSubmit: [command(START_SCRIPT_PATH)],
      Stop: [command(HOOK_SCRIPT_PATH)],
      PostToolUse: [command(MEMORY_SCRIPT_PATH)],
    },
  });

  // Antigravity: named groups in one file. It has no hook for a prompt, and
  // one after a tool call can't tell the agent anything; the one before each
  // model call does for both.
  const path = join(root, 'gemini/config/hooks.json');
  const hooks = readJson(path);
  if (!hooks) console.error(`[agent-hooks] ${path} isn't valid JSON; left as it is`);
  else {
    writeJson(path, {
      ...hooks,
      'loop-turns': { PreInvocation: [command(START_SCRIPT_PATH)], Stop: [command(HOOK_SCRIPT_PATH)] },
      'loop-memory': { PreInvocation: [command(MEMORY_SCRIPT_PATH)] },
    });
  }
}

export function installAgentHooks() {
  // agent-done: the turn finished; agent-start: the agent picked up a prompt
  // and is working.
  writeFileSync(HOOK_SCRIPT_PATH, notifyScript('agent-done'), { mode: 0o755 });
  writeFileSync(START_SCRIPT_PATH, notifyScript('agent-start'), { mode: 0o755 });
  writeFileSync(MEMORY_SCRIPT_PATH, memoryNoteScript(), { mode: 0o755 });
  writeHookConfigs();
  rmSync(OLD_SOCKET_PATH, { force: true });
}
