'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AppServerClient, Controller, fixture } = require('./helpers.cjs');
const { RelayBroker } = require('../relay/broker.cjs');
const { PRESET_ID, TOOL_NAME } = require('../relay/constants.cjs');

function setupBroker(f, header, stateDir, relayOverrides = {}) {
  const config = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    sandbox: 'workspace-write',
    networkAccess: true,
    relay: { enabled: true, waitSliceMs: 80, stateDir, ...relayOverrides },
  };
  const broker = new RelayBroker({
    config,
    baseConfig: config,
    deps: { AppServerClient, Controller },
    logger: null,
    ctx: {
      get(name) {
        if (name === 'sessions') return { get: (id) => id === header.id ? { header } : undefined };
        return undefined;
      },
      on() { return () => {}; },
    },
  });
  return broker;
}

function userMsg(id, text) {
  return { id, role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text }] };
}

function execOf(id) {
  return {
    agent: { id },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
  };
}

test('broker drives a real stdio app-server child thread to completion and repeats on the same thread', async (t) => {
  const f = fixture();
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const header = {
    id: 'relay-child-live',
    parentSession: 'lead-live',
    cwd: f.cwd,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
  };
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => {
    broker.dispose();
    process.env.CODEX_HOME = oldCodexHome;
  });

  const msgs = [userMsg('m-1', JSON.stringify({ mode: 'output' }))];
  let first;
  for (let i = 0; i < 20; i += 1) {
    const r = await broker.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
    if (r.status !== 'running') { first = r; break; }
  }
  assert.ok(first, 'first turn must complete');
  assert.equal(first.status, 'completed');
  assert.equal(first.text, 'output complete');
  const threadId = first.threadId;
  assert.ok(threadId.startsWith('thread-'));

  // Same message id is deduplicated: an idle poll returns finalText without a new turn.
  const dedup = await broker.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
  assert.equal(dedup.status, 'completed');
  assert.equal(broker.getState(header.id).turnsOnThread, 1);

  // Identical text with a NEW message id is a distinct instruction and starts a second turn on the SAME thread.
  msgs.push(userMsg('m-2', JSON.stringify({ mode: 'output' })));
  let second;
  for (let i = 0; i < 20; i += 1) {
    const r = await broker.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
    if (r.status !== 'running') { second = r; break; }
  }
  assert.ok(second);
  assert.equal(second.threadId, threadId);
  assert.equal(broker.getState(header.id).turnsOnThread, 2);

  // Cold restart: new broker + new app-server client resume the SAME persisted Codex thread.
  broker.dispose();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const broker2 = setupBroker(f, header, stateDir, { waitSliceMs: 100 });
  t.after(() => broker2.dispose());
  assert.equal(broker2.getState(header.id).threadId, threadId);
  msgs.push(userMsg('m-3', 'continue after process restart'));
  let third;
  for (let i = 0; i < 30; i += 1) {
    const r = await broker2.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
    if (r.status !== 'running') { third = r; break; }
  }
  assert.ok(third);
  assert.equal(third.threadId, threadId);
  assert.equal(third.text, 'mock completed');

  const transcript = fs.readFileSync(path.join(f.codexHome, 'rpc.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(transcript.filter((m) => m.method === 'thread/start').length, 1, 'only one Codex thread is ever created');
  assert.ok(transcript.filter((m) => m.method === 'thread/resume').length >= 1, 'restart resumed the existing thread');
  for (const m of transcript.filter((m) => m.method === 'turn/start')) {
    assert.equal(m.params.sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(m.params.sandboxPolicy.writableRoots, [f.cwd]);
  }
});

test('broker steers new lead input into an in-progress Codex turn instead of starting a parallel turn', async (t) => {
  const f = fixture();
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const header = {
    id: 'relay-child-steer',
    parentSession: 'lead-live',
    cwd: f.cwd,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
  };
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 60 });
  t.after(() => {
    broker.dispose();
    process.env.CODEX_HOME = oldCodexHome;
  });

  const msgs = [userMsg('s-1', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
  assert.equal(first.status, 'running');

  msgs.push(userMsg('s-2', 'steer instruction after hold'));
  let result;
  for (let i = 0; i < 30; i += 1) {
    const r = await broker.step({ sessionId: header.id, messages: msgs, exec: execOf(header.id) });
    if (r.status !== 'running') { result = r; break; }
  }
  assert.ok(result);
  assert.equal(result.status, 'completed');
  assert.equal(result.threadId, first.threadId);
  assert.match(result.text, /steer instruction after hold/);
  assert.equal(broker.getState(header.id).turnsOnThread, 1, 'steer keeps a single Codex turn');

  const transcript = fs.readFileSync(path.join(f.codexHome, 'rpc.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(transcript.filter((m) => m.method === 'turn/steer').length, 1);
});

test('aborting a relay tool signal interrupts the Codex turn without hanging', async (t) => {
  const f = fixture();
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const header = {
    id: 'relay-child-abort',
    parentSession: 'lead-live',
    cwd: f.cwd,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
  };
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 5000 });
  t.after(() => {
    broker.dispose();
    process.env.CODEX_HOME = oldCodexHome;
  });

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error('cancelled by test')), 150).unref?.();
  const result = await broker.step({
    sessionId: header.id,
    messages: [userMsg('a-1', JSON.stringify({ mode: 'hold' }))],
    exec: { ...execOf(header.id), signal: ctrl.signal },
  });
  assert.equal(result.status, 'aborted');
  assert.equal(broker.getState(header.id).activeTurnId, null);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const transcript = fs.readFileSync(path.join(f.codexHome, 'rpc.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(transcript.filter((m) => m.method === 'turn/interrupt').length >= 1, 'cancel must send turn/interrupt');
});

test('broker rejects steps when a hidden DSH tool is visible to the child', async (t) => {
  const f = fixture();
  const header = {
    id: 'relay-child-tools',
    parentSession: 'lead-live',
    cwd: f.cwd,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
  };
  const broker = setupBroker(f, header, path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  await assert.rejects(
    () => broker.step({
      sessionId: header.id,
      messages: [userMsg('t-1', 'hello')],
      exec: { agent: { id: header.id } },
      visibleTools: [TOOL_NAME, 'read'],
      hiddenToolsVisible: { read: true },
    }),
    /hidden tool/,
  );
  assert.equal(broker.getState(header.id).threadId, null, 'no Codex thread created when tool isolation fails');
});
