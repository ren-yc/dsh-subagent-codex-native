'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { cleanTaskText, contentText, selectAgentInputs } = require('../relay/input.cjs');

const guidance = 'Your final answer is delivered automatically if your '
  + 'parent is still online. Include the result and relevant evidence in that answer; the parent does not '
  + 'receive your full transcript, tool output, or reasoning. If your last action is a message to your '
  + 'parent, the completion notice omits your final answer; include the result and relevant evidence in that message.';
const attribution = 'Agent lead sent a message: ';
const nl = String.fromCharCode(10);
const crlf = String.fromCharCode(13, 10);
const tab = String.fromCharCode(9);
const textBlock = (text) => ({ type: 'text', text });
const relaySource = { kind: 'agent-message', form: 'relay', senderSessionId: 'lead-session' };
const message = (content, source = relaySource, id = 'task') => ({ id, role: 'user', source, content });

test('relay task text preserves whitespace, indentation, tabs and line endings', () => {
  const bodies = [
    ['  def task():', '    if True:', '        return "a  b"', '  '].join(nl),
    ['', 'items:', '  - name: test', '    value: "a  b"', '', '', ''].join(nl),
    ['build:', tab + 'printf "a  b"', tab + tab + 'second-command', ''].join(nl),
    [' ' + tab + 'first', '', '', '  second', tab + ' '].join(crlf),
  ];
  for (const body of bodies) {
    assert.equal(cleanTaskText(body), body);
    assert.equal(selectAgentInputs([message([textBlock(body)], { kind: 'user' })])[0].text, body);
    assert.equal(selectAgentInputs([message([textBlock(attribution), textBlock(body), textBlock(guidance)])])[0].text, body);
  }
  assert.deepEqual(selectAgentInputs([message([textBlock(' ' + tab + crlf + nl)])]), []);
});

test('relay task wrapper removal preserves each body block and uses one joining newline', () => {
  const body = [textBlock('  first  '), textBlock(tab + 'second' + crlf), textBlock(nl + nl + 'third' + nl)];
  const input = message([textBlock(attribution), ...body, textBlock(guidance)]);
  assert.equal(selectAgentInputs([input])[0].text, contentText(body));
});

test('relay task wrapper literals inside the task remain unchanged', () => {
  for (const literal of [attribution, guidance, attribution + nl + guidance]) {
    const input = message([textBlock(attribution), textBlock(literal), textBlock(guidance)]);
    assert.equal(selectAgentInputs([input])[0].text, literal);
    assert.equal(selectAgentInputs([message([textBlock(literal)])])[0].text, literal);
  }
  const doubled = [textBlock(attribution), textBlock(attribution), textBlock('body'), textBlock(guidance), textBlock(guidance)];
  assert.equal(selectAgentInputs([message(doubled)])[0].text, contentText(doubled.slice(1, -1)));
});

test('relay task messages retain wrappers when metadata or standalone structure is missing', () => {
  const wrapped = [textBlock(attribution), textBlock('  body' + nl + nl + nl), textBlock(guidance)];
  for (const source of [undefined, { kind: 'user' }, { kind: 'agent-message' },
    { kind: 'agent-message', form: 'relay' }, { kind: 'agent-message', senderSessionId: 'lead-session' },
    { kind: 'agent-message', form: 'notice', senderSessionId: 'lead-session' },
    { kind: 'agent-message', form: 'relay', senderSessionId: '' }]) {
    const input = { id: 'task', role: 'user', content: wrapped, source };
    assert.equal(selectAgentInputs([input])[0].text, contentText(wrapped));
  }
  const merged = [textBlock(contentText(wrapped))];
  assert.equal(selectAgentInputs([message(merged)])[0].text, contentText(merged));
  const unknown = [textBlock('Agent lead sent a message:' + nl), ...wrapped.slice(1)];
  assert.equal(selectAgentInputs([message(unknown)])[0].text, contentText(unknown));
});

test('relay follow-up task removes attribution once and preserves guidance literals', () => {
  const first = message([textBlock(attribution), textBlock('first'), textBlock(guidance)]);
  const second = message([textBlock(attribution), textBlock('  follow-up' + tab), textBlock(guidance)], relaySource, 'follow-up');
  const inputs = selectAgentInputs([first, second]);
  assert.deepEqual(inputs.map((input) => input.text), ['first', '  follow-up' + tab + nl + guidance]);
  const humanFirst = message([textBlock('human')], { kind: 'user' });
  assert.equal(selectAgentInputs([humanFirst, second])[1].text, '  follow-up' + tab + nl + guidance);
});

test('relay task extraction matches installed DSH initial and follow-up message builders', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate installed DSH continuation messages');
    return;
  }
  for (const install of installs) {
    const anchor = createRequire(path.join(install, 'package.json'));
    const subagentEntry = anchor.resolve('@deepseek-ai/dsh-subagent');
    const builderPath = path.join(path.dirname(subagentEntry), 'types', 'continuation-messages.js');
    const { createAgentMessage, withResultDeliveryGuidance } = await import(pathToFileURL(builderPath).href);
    const sender = { id: 'lead-session' };
    const body = ' ' + nl + '  items:' + crlf + tab + 'value: "a  b"' + crlf + crlf + nl;
    const task = createAgentMessage(sender, 'lead', [textBlock(body)]);
    const initial = { ...task, content: withResultDeliveryGuidance([...task.content]) };
    const followUp = createAgentMessage(sender, 'lead', [textBlock(body), textBlock(guidance)]);
    const inputs = selectAgentInputs([initial, followUp]);
    assert.equal(inputs[0].text, body);
    assert.equal(inputs[1].text, body + nl + guidance);
  }
});
