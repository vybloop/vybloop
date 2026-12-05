import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentInstructions, extraInstructions, AGENT_INSTRUCTIONS } from '../src/agent-cli.js';

test('LOOP_AGENT_INSTRUCTIONS: one instruction per non-empty line, after Loop\'s', () => {
  assert.deepEqual(extraInstructions({}), []);
  assert.deepEqual(extraInstructions({ LOOP_AGENT_INSTRUCTIONS: ' one \n\n two\n' }), ['one', 'two']);
  const all = agentInstructions({ kvm: true }, { LOOP_AGENT_INSTRUCTIONS: 'Cookies: __Host- only.' });
  assert.deepEqual(all.slice(0, AGENT_INSTRUCTIONS.length), AGENT_INSTRUCTIONS);
  assert.match(all.at(-2), /kvm/);
  assert.equal(all.at(-1), 'Cookies: __Host- only.');
  assert.deepEqual(agentInstructions({}, {}), AGENT_INSTRUCTIONS);
});
