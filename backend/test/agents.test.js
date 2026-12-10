import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readlinkSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sessionSpec, writeAgentConfigs, START_AGENT_SCRIPT, AGENT_INSTRUCTIONS } from '../src/agent-cli.js';
import { writeHookConfigs, memoryNoteScript, notifyScript } from '../src/agent-hooks.js';
import { scripts } from '../src/sandbox-client.js';
import * as data from '../src/data.js';

const temp = () => mkdtempSync(join(tmpdir(), 'loop-agents-'));
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const ID = '0b9c11aa-0000-4000-8000-000000000001';

test('each agent resumes its conversation its own way', () => {
  const argv = id => sessionSpec('agent', id, {}, { resume: ID }).argv.join(' ');
  assert.match(argv('demo'), new RegExp(`^claude .* --resume ${ID}$`, 's'));
  assert.match(argv('cx'), new RegExp(` codex -c check_for_update_on_startup=false resume ${ID} --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust$`));
  assert.match(argv('cp'), new RegExp(` copilot --allow-all --resume=${ID}$`));
  assert.match(argv('ag'), new RegExp(` agy --dangerously-skip-permissions --conversation ${ID}$`));
  for (const [id, cli] of [['demo', 'claude'], ['cx', 'codex'], ['cp', 'copilot'], ['ag', 'antigravity']]) {
    assert.equal(sessionSpec('agent', id).env.LOOP_AGENT_CLI, cli);
    const told = sessionSpec('agent', id, {}, { outOfMemory: true });
    assert.match(JSON.stringify([told.argv, told.env]), /previous one ran out of memory/);
    assert.doesNotMatch(JSON.stringify(sessionSpec('agent', id)), /previous one ran out of memory/);
  }
});

test('a conversation is only resumed by the agent that had it', () => {
  data.setAgentSession('cp', ID, 'codex');
  data.markAgentResume('cp');
  assert.equal(data.takeAgentResume('cp'), null);
  data.setAgentSession('cp', ID, 'copilot');
  data.markAgentResume('cp');
  assert.equal(data.takeAgentResume('cp'), ID);
  assert.equal(data.takeAgentResume('cp'), null);
  // Recorded before Loop kept whose it was: Claude Code's.
  data.setAgentSession('demo', ID);
  data.markAgentResume('demo');
  assert.equal(data.takeAgentResume('demo'), ID);
});

test('agentChosen: instances with projects count as asked; picking answers; it can be asked again', () => {
  assert.equal(data.getConfig().agentChosen, true);
  assert.equal(data.updateConfig({ agentChosen: false }).agentChosen, false);
  assert.equal(data.updateConfig({ gitName: 'x' }).agentChosen, false);
  const c = data.updateConfig({ agentCli: 'antigravity' });
  assert.deepEqual([c.agentCli, c.agentChosen], ['antigravity', true]);
  assert.equal(data.updateConfig({ agentCli: 'nope' }).agentCli, 'claude');
});

test('tips: none for an instance that had projects; kept in order, unknown ones dropped', () => {
  assert.deepEqual(data.getConfig().tips, []);
  assert.deepEqual(data.updateConfig({ tips: ['open', 'nope', 'new'] }).tips, ['new', 'open']);
  assert.deepEqual(data.updateConfig({ gitName: 'y' }).tips, ['new', 'open']);
  assert.deepEqual(data.updateConfig({ tips: [] }).tips, []);
});

test('LOOP_AGENTS: only those are offered, and a project on another runs the default', () => {
  assert.deepEqual(data.offeredAgents(undefined), ['claude', 'codex', 'copilot', 'antigravity']);
  assert.deepEqual(data.offeredAgents(''), data.offeredAgents(undefined));
  assert.throws(() => data.offeredAgents('claude,nope'), /unknown agent "nope"/);
  // Read at start, so in a process of its own.
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    await import('./test/setup.js');
    const d = await import('./src/data.js');
    const start = [d.getAgentCli('ag'), d.getAgentCli('cp'), d.setProjectAgentCli('demo', 'antigravity')];
    console.log('RESULT' + JSON.stringify([...start, d.updateConfig({ agentCli: 'antigravity' }).agentCli, d.getConfig().agents]));
  `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, LOOP_AGENTS: 'copilot, claude,codex' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.split('RESULT')[1]), ['claude', 'copilot', null, 'claude', ['claude', 'codex', 'copilot']]);
});

test('instructions and hooks reach every agent, beside what the user has', () => {
  const root = temp();
  mkdirSync(join(root, 'codex'));
  mkdirSync(join(root, 'gemini/config'), { recursive: true });
  writeFileSync(join(root, 'codex/config.toml'), 'notify = ["bash", "/claudeconfig/loop-notify-done.sh"]\n\nmodel = "x"\n');
  writeFileSync(join(root, 'codex/hooks.json'), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mine"}]}]}}');
  writeFileSync(join(root, 'gemini/config/hooks.json'), '{"mine":{"Stop":[]}}');
  for (let i = 0; i < 2; i++) { writeAgentConfigs({}, root); writeHookConfigs(root); }
  for (const f of ['codex/AGENTS.md', 'copilot/instructions/loop.instructions.md', 'gemini/config/rules/loop.md']) {
    const text = readFileSync(join(root, f), 'utf8');
    for (const line of AGENT_INSTRUCTIONS) assert.ok(text.includes(line), f);
    assert.ok(Buffer.byteLength(text) < 24_000, `${f}: Antigravity cuts rules off at 24 KB`);
  }
  assert.equal(readFileSync(join(root, 'codex/config.toml'), 'utf8'), 'model = "x"\n');
  const codex = json(join(root, 'codex/hooks.json')).hooks;
  assert.equal(codex.Stop.length, 2);
  assert.equal(codex.Stop[0].hooks[0].command, 'mine');
  assert.deepEqual(Object.keys(json(join(root, 'copilot/hooks/loop.json')).hooks), ['UserPromptSubmit', 'Stop', 'PostToolUse']);
  assert.deepEqual(Object.keys(json(join(root, 'gemini/config/hooks.json'))), ['mine', 'loop-turns', 'loop-memory']);
  // Not JSON (comments, half written): never overwritten.
  writeFileSync(join(root, 'gemini/config/hooks.json'), '{ // mine\n}');
  writeHookConfigs(root);
  assert.equal(readFileSync(join(root, 'gemini/config/hooks.json'), 'utf8'), '{ // mine\n}');
});

test('the memory note and turn hooks answer in each agent\'s format', () => {
  const dir = temp();
  writeFileSync(join(dir, 'loop-api.js'), scripts.API_CLIENT);
  const note = join(dir, 'note');
  const run = (script, cli) => spawnSync('sh', ['-c', script.replace('/claudeconfig/loop-api.js', join(dir, 'loop-api.js'))],
    { input: '{}', env: { PATH: process.env.PATH, LOOP_MEMORY_NOTE: note, LOOP_AGENT_CLI: cli }, encoding: 'utf8' }).stdout.trim();
  const told = cli => { writeFileSync(note, 'why\n'); return JSON.parse(run(memoryNoteScript(), cli)); };
  assert.deepEqual(told('copilot'), { additionalContext: 'why' });
  assert.deepEqual(told('antigravity'), { injectSteps: [{ systemMessage: { systemMessage: 'why' } }] });
  assert.deepEqual(told('codex'), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'why' } });
  assert.deepEqual(['copilot', 'antigravity'].map(c => run(memoryNoteScript(), c)), ['', '{}']);
  assert.deepEqual(['codex', 'copilot', 'antigravity'].map(c => run(notifyScript('agent-done'), c)), ['', '', '{"decision":"stop"}']);
});

test('the start script: the note, Antigravity\'s directory and settings, and a missing CLI', () => {
  const dir = temp();
  const [home, config, agents] = ['home', 'config', 'agents'].map(d => { mkdirSync(join(dir, d)); return join(dir, d); });
  mkdirSync(join(agents, 'bin'));
  mkdirSync(join(home, '.gemini'));
  writeFileSync(join(dir, 'start.sh'), START_AGENT_SCRIPT);
  const run = (args, env = {}) => spawnSync('sh', [join(dir, 'start.sh'), ...args], {
    input: '', encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, LOOP_CONFIG_DIR: config, LOOP_AGENTS_DIR: agents, LOOP_MEMORY_NOTE: join(dir, 'note'), ...env },
  });
  assert.match(run(['agy']).stdout, /agy isn't installed/);
  writeFileSync(join(agents, 'bin/agy'), '#!/bin/sh\necho "ran $* [$LOOP_START_NOTE]"\n');
  chmodSync(join(agents, 'bin/agy'), 0o755);
  const settings = join(config, 'gemini/antigravity-cli/settings.json');

  const r = run(['agy', '--conversation', 'a b'], { GEMINI_API_KEY: 'k', LOOP_START_NOTE: 'it ran out' });
  assert.equal(r.stdout, 'ran --conversation a b []\n', r.stderr);
  assert.equal(readFileSync(join(dir, 'note'), 'utf8'), 'it ran out\n');
  assert.equal(readlinkSync(join(home, '.gemini')), join(config, 'gemini'));
  assert.ok(existsSync(join(home, '.gemini.image')));
  assert.deepEqual(json(settings), { trustedWorkspaces: ['/project'], modelProvider: 'gemini' });
  // The key was taken away: with modelProvider left, it wouldn't start.
  run(['agy']);
  assert.deepEqual(json(settings), { trustedWorkspaces: ['/project'] });
});

test('the start script signs Codex in with a device code only when it has no login', () => {
  const dir = temp();
  const agents = join(dir, 'agents');
  mkdirSync(join(agents, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'start.sh'), START_AGENT_SCRIPT);
  const signedIn = join(dir, 'signed-in');
  // `login status` fails until `login --device-auth` has run, as Codex's does.
  writeFileSync(join(agents, 'bin/codex'), `#!/bin/sh
if [ "$1 $2" = "login status" ]; then [ -e ${signedIn} ]; exit; fi
if [ "$1 $2" = "login --device-auth" ]; then echo "device login"; [ -z "$FAIL" ] && touch ${signedIn}; exit; fi
echo "ran $*"
`);
  chmodSync(join(agents, 'bin/codex'), 0o755);
  const run = (env = {}) => spawnSync('sh', [join(dir, 'start.sh'), 'codex', 'resume', 'x'], {
    input: '', encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, LOOP_CONFIG_DIR: dir, LOOP_AGENTS_DIR: agents, ...env },
  }).stdout;

  // With an API key there's nothing to sign in to.
  assert.equal(run({ OPENAI_API_KEY: 'k' }), 'ran resume x\n');
  // A failed sign-in says what to try, and Codex starts anyway.
  assert.match(run({ FAIL: '1' }), /^device login\nSigning in with a device code failed.*\nran resume x\n$/);
  assert.equal(run(), 'device login\nran resume x\n');
  assert.equal(run(), 'ran resume x\n');
});
