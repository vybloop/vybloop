import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionSpec, agentInstructions } from '../src/agent-cli.js';
import { runArgv } from '../src/runtime/podman/sessions.js';
import { IMAGE_PLACEHOLDER } from '../src/runtime/podman/sandbox.js';

// The argv the pre-refactor code built (agent-cli.js AGENT_COMMANDS and
// server.js SESSION_COMMANDS at 2ddbfe2), as option -> value pairs: the
// refactor may reorder flags but must not change them.
function flags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (['-v', '--env', '--device', '-w'].includes(argv[i])) out.push(`${argv[i]} ${argv[++i]}`);
  }
  return out.sort();
}
const tail = (argv) => argv.slice(argv.indexOf(IMAGE_PLACEHOLDER));

test('claude agent argv matches the pre-refactor command', () => {
  const caps = { kvm: false };
  const argv = runArgv(sessionSpec('agent', 'demo', caps), '/data/demo/git', caps);
  assert.deepEqual(argv.slice(0, 5), ['podman', 'run', '--rm', '-it', '--init']);
  assert.deepEqual(flags(argv), [
    '--env ANTHROPIC_API_KEY', '--env CLAUDE_CONFIG_DIR=/claudeconfig', '--env COLORTERM=truecolor',
    '--env DISABLE_AUTOUPDATER=1', '--env EDITOR=nano', '--env GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig',
    '--env IS_SANDBOX=1', '--env LOOP_PROJECT_ID=demo', '--env TZ=Europe/Berlin', '--env VISUAL=nano',
    '-v /claudeconfig:/claudeconfig', '-v /data/demo/git:/project', '-v loop-agents:/opt/loop:ro', '-w /project',
  ].sort());
  assert.deepEqual(tail(argv), [
    IMAGE_PLACEHOLDER, 'claude', '--dangerously-skip-permissions',
    '--append-system-prompt', agentInstructions(caps).join(' '),
  ]);
});

test('codex agent argv matches the pre-refactor command', () => {
  const argv = runArgv(sessionSpec('agent', 'cx', {}), '/data/cx/git', {});
  assert.deepEqual(flags(argv), [
    '--env CODEX_HOME=/claudeconfig/codex', '--env COLORTERM=truecolor', '--env EDITOR=nano',
    '--env GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig', '--env IS_SANDBOX=1', '--env LOOP_PROJECT_ID=cx',
    '--env OPENAI_API_KEY', '--env TZ=Europe/Berlin', '--env VISUAL=nano',
    '-v /claudeconfig:/claudeconfig', '-v /data/cx/git:/project', '-v loop-agents:/opt/loop:ro', '-w /project',
  ].sort());
  assert.deepEqual(tail(argv), [IMAGE_PLACEHOLDER, 'codex', '--dangerously-bypass-approvals-and-sandbox']);
});

test('shell argv matches the pre-refactor command', () => {
  const argv = runArgv(sessionSpec('shell', 'demo', {}), '/data/demo/git', {});
  assert.deepEqual(flags(argv), [
    '--env EDITOR=nano', '--env GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig', '--env TZ=Europe/Berlin',
    '--env VISUAL=nano', '-v /claudeconfig:/claudeconfig', '-v /data/demo/git:/project',
    '-v loop-agents:/opt/loop:ro', '-w /project',
  ].sort());
  assert.deepEqual(tail(argv), [IMAGE_PLACEHOLDER, 'bash']);
});

test('KVM adds the instruction to the agent prompt', () => {
  const withKvm = sessionSpec('agent', 'demo', { kvm: true }).argv.at(-1);
  assert.match(withKvm, /\/dev\/kvm is available/);
  assert.doesNotMatch(sessionSpec('agent', 'demo', { kvm: false }).argv.at(-1), /\/dev\/kvm/);
});

test('KVM adds the device to every sandbox', () => {
  for (const type of ['agent', 'shell']) {
    assert.ok(flags(runArgv(sessionSpec(type, 'demo', { kvm: true }), '/r', { kvm: true })).includes('--device /dev/kvm'));
  }
});

test('unknown session types have no spec', () => {
  assert.equal(sessionSpec('logs', 'demo', {}), null);
});
