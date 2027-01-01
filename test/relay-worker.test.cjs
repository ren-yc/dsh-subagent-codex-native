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

function execOf(id, signal) {
  return {
    agent: { id },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
    ...(signal ? { signal } : {}),
  };
}

function writeControl(f, value) {
  fs.writeFileSync(path.join(f.codexHome, 'control.json'), JSON.stringify(value));
}

function readTranscript(f) {
  const p = path.join(f.codexHome, 'rpc.jsonl');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function driveUntilSettled(broker, id, msgs, max = 40) {
  for (let i = 0; i < max; i += 1) {
    const r = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    if (r.status !== 'running' && r.status !== 'uncertain') return r;
  }
  throw new Error('child did not settle within max steps');
}

function makeHeader(id, cwd) {
  return {
    id,
    parentSession: 'lead-live',
    cwd,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
  };
}

function withCodexHome(t, f) {
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  t.after(() => { process.env.CODEX_HOME = oldCodexHome; });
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

  // Scenario 1: cancel before turn/start is sent -> turn must NOT start and no
  // orphan Codex turn is left running (so no turn/interrupt is required either).
  const earlyCtrl = new AbortController();
  earlyCtrl.abort(new Error('cancelled before start'));
  const early = await broker.step({
    sessionId: header.id,
    messages: [userMsg('a-0', JSON.stringify({ mode: 'hold' }))],
    exec: { ...execOf(header.id), signal: earlyCtrl.signal },
  });
  assert.equal(early.status, 'aborted');
  const beforeTranscript = readTranscript(f);
  assert.equal(beforeTranscript.filter((m) => m.method === 'turn/start').length, 0, 'no turn started after pre-start cancel');

  // Scenario 2: turn is already running on Codex, then signal aborts mid-wait ->
  // Codex turn/interrupt MUST be sent and turn settles to interrupted.
  const ctrl = new AbortController();
  const stepPromise = broker.step({
    sessionId: header.id,
    messages: [userMsg('a-1', JSON.stringify({ mode: 'hold' }))],
    exec: { ...execOf(header.id), signal: ctrl.signal },
  });
  // Abort only once turn/start has been sent and the turn is inProgress on the mock server.
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const st = broker.getState(header.id);
    const tid = st?.threadId;
    const cst = tid && st.runtime ? st.runtime.controller.threads.get(tid) : null;
    if (cst?.status === 'inProgress' && cst.activeTurnId) {
      setTimeout(() => ctrl.abort(new Error('cancelled by test')), 40).unref?.();
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const result = await stepPromise;
  assert.equal(result.status, 'aborted');
  assert.equal(broker.getState(header.id).activeTurnId, null);
  await broker.getState(header.id).pendingInterruptPromise;
  await new Promise((resolve) => setTimeout(resolve, 250));
  const transcript = fs.readFileSync(path.join(f.codexHome, 'rpc.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1, 'one turn started and then interrupted');
  assert.ok(transcript.filter((m) => m.method === 'turn/interrupt').length >= 1, 'cancel of a running Codex turn must send turn/interrupt');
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

test('steer completion race delivers unsubmitted lead message as a new turn on the same thread', async (t) => {
  for (const behavior of ['complete_then_reject', 'complete_then_drop_response']) {
    const f = fixture();
    withCodexHome(t, f);
    const id = `relay-race-${behavior}`;
    const header = makeHeader(id, f.cwd);
    const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 150, rpcTimeoutMs: 300 });
    t.after(() => broker.dispose());

    const msgs = [userMsg('race-1', JSON.stringify({ mode: 'hold' }))];
    const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    assert.equal(first.status, 'running');

    writeControl(f, { steerBehavior: behavior, completeText: 'original finished' });
    msgs.push(userMsg('race-2', 'URGENT_LEAD_FOLLOWUP_AFTER_COMPLETION'));
    const result = await driveUntilSettled(broker, id, msgs);
    assert.equal(result.status, 'completed', `behavior=${behavior}`);
    assert.equal(result.threadId, first.threadId, 'no new thread is created on completion race');

    const transcript = readTranscript(f);
    const steerCalls = transcript.filter((m) => m.method === 'turn/steer');
    const startCalls = transcript.filter((m) => m.method === 'turn/start');
    assert.ok(steerCalls.length >= 1 && steerCalls.length <= 2, `steer attempted cleanly (behavior=${behavior}, count=${steerCalls.length})`);
    assert.equal(startCalls.length, 2, 'exactly one follow-up turn/start was needed');
    const followUpStart = startCalls[1];
    assert.match(followUpStart.params.input[0].text, /URGENT_LEAD_FOLLOWUP_AFTER_COMPLETION/);
    assert.ok(followUpStart.params.clientUserMessageId, 'turn/start carries stable clientUserMessageId');
    assert.equal(broker.getState(id).processedIds.has('race-2'), true);
    writeControl(f, {});
    broker.dispose();
  }
});

test('lost steer response where server DID apply steer is reconciled without duplicate delivery', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-steer-lost-applied';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 120, rpcTimeoutMs: 250 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('ls-1', JSON.stringify({ mode: 'hold' }))];
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });

  // Server applies steer, completes the turn, but never replies -> client times out.
  writeControl(f, { steerBehavior: 'drop_response', rpcTimeoutMs: 250 });
  msgs.push(userMsg('ls-2', 'LOST_STEER_BUT_APPLIED'));
  const r1 = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.notEqual(r1.status, 'aborted');
  assert.equal(r1.status === 'completed' || r1.status === 'running' || r1.status === 'uncertain', true);
  writeControl(f, {});

  const result = await driveUntilSettled(broker, id, msgs);
  assert.equal(result.status, 'completed');
  assert.match(result.text, /LOST_STEER_BUT_APPLIED/);

  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/steer').length, 1, 'steer RPC sent exactly once — never resent blindly');
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1, 'no fallback turn started for an applied steer');
});

test('lost steer response where server did NOT deliver is reconciled and delivered via new turn exactly once', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-steer-lost-undelivered';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 120, rpcTimeoutMs: 250 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('nu-1', JSON.stringify({ mode: 'hold' }))];
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });

  // Steer response is dropped AND turn ends without our message (never delivered).
  writeControl(f, { steerBehavior: 'complete_then_drop_response' });
  msgs.push(userMsg('nu-2', 'UNDELIVERED_STEER_MUST_SURVIVE'));
  const result = await driveUntilSettled(broker, id, msgs);
  writeControl(f, {});
  assert.equal(result.status, 'completed');
  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/steer').length, 1);
  const starts = transcript.filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2, 'one new turn started for the undelivered message');
  assert.match(starts[1].params.input[0].text, /UNDELIVERED_STEER_MUST_SURVIVE/);
});

test('uncertain steer (target turn still running, ack lost, no item visible) never blind-resends and reports uncertain', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-steer-uncertain';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 80, rpcTimeoutMs: 200 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('uc-1', JSON.stringify({ mode: 'hold' }))];
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });

  // Steer never reaches turn items and never replies -> client times out while turn stays inProgress.
  writeControl(f, { steerBehavior: 'hang_no_delivery', rpcTimeoutMs: 200 });
  msgs.push(userMsg('uc-2', 'MAYBE_DELIVERED_UNKNOWN'));
  const r1 = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(r1.status, 'uncertain');
  // Next step also reconciles (turn still running, clientId not found -> still uncertain), never sends another steer.
  const r2 = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(r2.status, 'uncertain');
  assert.equal(broker.getState(id).processedIds.has('uc-2'), true, 'unconfirmed message stays marked so it is not blindly resent');
  assert.equal(readTranscript(f).filter((m) => m.method === 'turn/steer').length, 1, 'steer sent only once');

  // Now simulate the delayed steer eventually arriving at the server with our clientId:
  const pendingClientId = broker.getState(id).inflightOp?.clientId;
  assert.ok(pendingClientId, 'inflightOp retained while uncertain');
  writeControl(f, { noDefaultSteerComplete: true });
  await broker.getState(id).runtime.controller.client.call('turn/steer', {
    threadId: broker.getState(id).threadId,
    expectedTurnId: broker.getState(id).lastTurnId,
    input: [{ type: 'text', text: 'MAYBE_DELIVERED_UNKNOWN', text_elements: [] }],
    clientUserMessageId: pendingClientId,
  }, 5000);
  writeControl(f, { noDefaultSteerComplete: true });
  const r3 = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.notEqual(r3.status, 'uncertain', 'once server shows clientId, uncertain state reconciles to confirmed');
  assert.equal(broker.getState(id).inflightOp, undefined);
});

test('lost turn/start response is reconciled by clientUserMessageId instead of starting a duplicate turn', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-start-lost';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 100, rpcTimeoutMs: 250 });
  t.after(() => broker.dispose());

  writeControl(f, { dropStartResponse: true });
  // dropStartResponse prevents reply, so Controller times out after rpcTimeoutMs -> reconcileInflightOp finds clientId.
  const msgs = [userMsg('st-1', JSON.stringify({ mode: 'hold' }))];
  const r1 = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.notEqual(r1.status, 'failed');
  writeControl(f, {});
  assert.ok(r1.threadId, 'thread binding preserved');
  assert.equal(broker.getState(id).turnsOnThread, 1, 'only one turn started despite lost response');
  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1, 'turn/start never resent blindly');
});

test('abort during in-flight steer/turn interrupts Codex, stays aborted, and next fresh message can continue cleanly', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-abort-race';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 4000, rpcTimeoutMs: 1000 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('ab-1', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(first.status, 'running');
  const tid = first.threadId;

  // Start a step that would block for up to 4s, then fire abortChild (as interrupt_agent / turn/end aborted does).
  const p = broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  setTimeout(() => { void broker.abortChild(id, 'interrupt_agent test'); }, 60).unref?.();
  const r = await p;
  assert.equal(r.status, 'aborted');
  assert.equal(broker.getState(id).phase, 'aborted');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(broker.getState(id).phase, 'aborted', 'aborted state is never overwritten by a late RPC completion');

  // Fresh instruction after interrupt continues on the SAME Codex thread (not a new thread, not stuck).
  msgs.push(userMsg('ab-2', 'fresh instruction after interrupt'));
  const next = await driveUntilSettled(broker, id, msgs);
  assert.equal(next.status, 'completed');
  assert.equal(next.threadId, tid, 'continues on same Codex thread after abort');
  const transcriptAfter = readTranscript(f);
  const followUpStarts = transcriptAfter.filter((m) => m.method === 'turn/start');
  assert.equal(followUpStarts.length, 2, 'post-abort instruction started a second turn');
  assert.match(followUpStarts[1].params.input[0].text, /fresh instruction after interrupt/);
  assert.equal(followUpStarts[1].params.threadId, tid, 'second turn started on the SAME Codex thread');
});

test('corrupt stateDir snapshot for a child fails closed instead of silently starting a new thread', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-corrupt-snap';
  const header = makeHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const b1 = setupBroker(f, header, stateDir, { waitSliceMs: 80 });
  const first = await driveUntilSettled(b1, id, [userMsg('cs-1', 'first task')]);
  assert.equal(first.status, 'completed');
  b1.dispose();
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Corrupt the snapshot file on disk.
  fs.writeFileSync(path.join(stateDir, `${id}.json`), '{not valid json', 'utf8');
  const b2 = setupBroker(f, header, stateDir, { waitSliceMs: 80 });
  t.after(() => b2.dispose());
  await assert.rejects(
    () => b2.step({ sessionId: id, messages: [userMsg('cs-2', 'should not silently restart thread')], exec: execOf(id) }),
    /corrupt/,
  );
  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'thread/start').length, 1, 'no replacement thread created');
});

test('conflicting threadId between persisted snapshot and Session plugin record is rejected', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-conflict-binding';
  const header = makeHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const fakeRecordApi = {
    appendPluginRecord(session, type, data) {
      session.events.push({ type, data, seq: session.events.length, ignorable: true });
    },
  };
  const events = [];
  const sessionObj = { header, events, readEvents: async () => events };
  const config = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    sandbox: 'workspace-write',
    relay: { enabled: true, stateDir, waitSliceMs: 60 },
  };
  const ctx = { get: (n) => (n === 'sessions' ? { get: (sid) => (sid === id ? sessionObj : undefined) } : undefined), on: () => () => {} };
  const b1 = new RelayBroker({ config, baseConfig: config, deps: { AppServerClient, Controller }, ctx, recordApi: fakeRecordApi });
  t.after(() => b1.dispose());
  const first = await driveUntilSettled(b1, id, [userMsg('cf-1', 'first')]);
  assert.ok(first.threadId);
  // Give async session append chain time to settle.
  await b1.store.appendChain;

  // Write a conflicting snapshot on disk (different threadId, higher revision).
  const snapFile = path.join(stateDir, `${id}.json`);
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  snap.threadId = 'thread-DIFFERENT';
  fs.writeFileSync(snapFile, JSON.stringify(snap), 'utf8');

  const b2 = new RelayBroker({ config, baseConfig: config, deps: { AppServerClient, Controller }, ctx, recordApi: fakeRecordApi });
  t.after(() => b2.dispose());
  await assert.rejects(
    () => b2.step({ sessionId: id, messages: [userMsg('cf-2', 'after restart')], exec: execOf(id) }),
    /conflicting Codex thread bindings/,
  );
});

test('consecutive lead messages (including identical text with distinct ids) are delivered in exact order without loss or duplication', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-order-burst';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 80 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('b-0', JSON.stringify({ mode: 'hold' }))];
  writeControl(f, { noDefaultSteerComplete: true });
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });

  // Rapid-fire burst from lead while first turn is still inProgress.
  msgs.push(
    userMsg('b-1', 'PART_A'),
    userMsg('b-2', 'SAME_TEXT'),
    userMsg('b-3', 'SAME_TEXT'),
    userMsg('b-4', 'PART_Z'),
  );
  // Single step steers all four into the active turn in order.
  writeControl(f, { steerReplyPrefix: 'BURST_ACK:' });
  const r = await driveUntilSettled(broker, id, msgs);
  assert.equal(r.status, 'completed');

  const transcript = readTranscript(f);
  const steers = transcript.filter((m) => m.method === 'turn/steer');
  assert.equal(steers.length, 1, 'all pending messages submitted together in one steer');
  assert.equal(steers[0].params.input[0].text, 'PART_A\n\nSAME_TEXT\n\nSAME_TEXT\n\nPART_Z', 'exact DSH inbox order preserved');
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1);

  // Idle re-poll does not resend any of them.
  const idle = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(idle.status, 'completed');
  assert.equal(readTranscript(f).filter((m) => m.method === 'turn/steer').length, 1);
  assert.equal(readTranscript(f).filter((m) => m.method === 'turn/start').length, 1);
});

test('multiple relay children on one broker stay isolated and never cross-steer', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const h1 = makeHeader('relay-iso-1', f.cwd);
  const h2 = makeHeader('relay-iso-2', f.cwd);
  const broker = new RelayBroker({
    config: {
      codexBin: process.execPath,
      launcher: process.execPath,
      launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
      fixedVersion: '0.179.0',
      workspaceRoots: [f.cwd],
      sandbox: 'workspace-write',
      relay: { enabled: true, waitSliceMs: 80, stateDir: path.join(f.root, 'state') },
    },
    baseConfig: { workspaceRoots: [f.cwd], sandbox: 'workspace-write', codexBin: process.execPath },
    deps: { AppServerClient, Controller },
    ctx: {
      get(name) {
        if (name === 'sessions') {
          return { get: (sid) => (sid === h1.id ? { header: h1 } : sid === h2.id ? { header: h2 } : undefined) };
        }
        return undefined;
      },
      on() { return () => {}; },
    },
  });
  withCodexHome(t, f);
  t.after(() => broker.dispose());

  const m1 = [userMsg('iso-1-a', JSON.stringify({ mode: 'hold' }))];
  const m2 = [userMsg('iso-2-a', JSON.stringify({ mode: 'hold' }))];
  const r1 = await broker.step({ sessionId: h1.id, messages: m1, exec: execOf(h1.id) });
  const r2 = await broker.step({ sessionId: h2.id, messages: m2, exec: execOf(h2.id) });
  assert.equal(r1.status, 'running');
  assert.equal(r2.status, 'running');
  assert.notEqual(r1.threadId, r2.threadId, 'each child binds a distinct Codex thread');

  m1.push(userMsg('iso-1-b', 'ONLY_FOR_CHILD_ONE'));
  m2.push(userMsg('iso-2-b', 'ONLY_FOR_CHILD_TWO'));
  writeControl(f, { steerReplyPrefix: '' });
  await broker.step({ sessionId: h1.id, messages: m1, exec: execOf(h1.id) });
  await broker.step({ sessionId: h2.id, messages: m2, exec: execOf(h2.id) });

  const transcript = readTranscript(f);
  const steer1 = transcript.filter((m) => m.method === 'turn/steer' && m.params.threadId === r1.threadId);
  const steer2 = transcript.filter((m) => m.method === 'turn/steer' && m.params.threadId === r2.threadId);
  assert.equal(steer1.length, 1);
  assert.match(steer1[0].params.input[0].text, /ONLY_FOR_CHILD_ONE/);
  assert.doesNotMatch(steer1[0].params.input[0].text, /ONLY_FOR_CHILD_TWO/);
  assert.equal(steer2.length, 1);
  assert.match(steer2[0].params.input[0].text, /ONLY_FOR_CHILD_TWO/);
});

test('cancellation between relay tool calls (signal aborted before next step) interrupts active Codex turn and settles cleanly', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-gap-abort';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 80 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('g-1', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(first.status, 'running');

  // Simulate lead interrupt_agent arriving while child is between relay tool calls
  // (adapter is about to call stream or next step receives an aborted signal).
  const ctrl = new AbortController();
  ctrl.abort(new Error('user pressed stop'));
  const r = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id, ctrl.signal) });
  assert.equal(r.status, 'aborted');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(broker.getState(id).activeTurnId, null);
  assert.equal(broker.getState(id).phase, 'aborted');
  const interrupts = readTranscript(f).filter((m) => m.method === 'turn/interrupt');
  assert.ok(interrupts.length >= 1, 'Codex turn/interrupt sent even though signal was aborted before step');
  assert.equal(interrupts[0].params.threadId, first.threadId);
});

test('thread binding survives stateDir deletion via Session plugin records (no replacement thread)', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-session-record-bind';
  const header = makeHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const sessionEvents = [];
  const sessionObj = { header, readEvents: async () => sessionEvents, seq: 0 };
  // Simulate session plugin record store.
  const recordApi = {
    appendPluginRecord(session, type, data) {
      sessionEvents.push({ type, data, seq: sessionEvents.length, ignorable: true });
      session.seq = sessionEvents.length;
    },
  };
  const config = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    sandbox: 'workspace-write',
    relay: { enabled: true, waitSliceMs: 80, stateDir },
  };
  const makeB = (sb) => new RelayBroker({
    config: { ...config, sandbox: sb || 'workspace-write' },
    baseConfig: { ...config, sandbox: sb || 'workspace-write' },
    deps: { AppServerClient, Controller },
    ctx: { get: (n) => (n === 'sessions' ? { get: (sid) => (sid === id ? sessionObj : undefined) } : undefined), on: () => () => {} },
    recordApi,
  });

  const b1 = makeB('workspace-write');
  t.after(() => b1.dispose());
  const first = await driveUntilSettled(b1, id, [userMsg('sr-1', 'first instruction')]);
  assert.equal(first.status, 'completed');
  const tid = first.threadId;
  await b1.store.appendChain;
  b1.dispose();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Delete the entire stateDir (simulates snapshot loss on host machine wipe).
  fs.rmSync(stateDir, { recursive: true, force: true });

  // New broker with tightened sandbox = read-only must resume the SAME threadId from Session record.
  const b2 = makeB('read-only');
  t.after(() => b2.dispose());
  const second = await driveUntilSettled(b2, id, [userMsg('sr-1', 'first instruction'), userMsg('sr-2', 'follow up after stateDir wipe with tighter sandbox')]);
  assert.equal(second.status, 'completed');
  assert.equal(second.threadId, tid, 'resumed original threadId from Session plugin record even after stateDir wipe');

  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'thread/start').length, 1, 'never created a second Codex thread');
  assert.ok(transcript.filter((m) => m.method === 'thread/resume').length >= 1, 'performed thread/resume');
  const lastStart = transcript.filter((m) => m.method === 'turn/start').at(-1);
  assert.equal(lastStart.params.sandboxPolicy.type, 'readOnly', 'tightened sandbox takes effect after cold recovery');
});

test('rollout missing on resume fails closed and never silently starts a new thread', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-missing-rollout';
  const header = makeHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const b1 = setupBroker(f, header, stateDir, { waitSliceMs: 80 });
  t.after(() => b1.dispose());
  const first = await driveUntilSettled(b1, id, [userMsg('mr-1', 'do work')]);
  assert.equal(first.status, 'completed');
  b1.dispose();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Simulate missing rollout on server resume.
  writeControl(f, { missingRollout: true });
  const b2 = setupBroker(f, header, stateDir, { waitSliceMs: 80 });
  t.after(() => b2.dispose());
  await assert.rejects(
    () => b2.step({ sessionId: id, messages: [userMsg('mr-1', 'do work'), userMsg('mr-2', 'continue')], exec: execOf(id) }),
    /no rollout found|cannot be resumed/,
  );
  assert.equal(readTranscript(f).filter((m) => m.method === 'thread/start').length, 1, 'missing rollout never replaced by a fresh thread');
});

test('app-server process crash during turn is reported without hanging and next turn resumes same thread', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-crash-recover';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 2500 });
  t.after(() => broker.dispose());

  const r = await broker.step({
    sessionId: id,
    messages: [userMsg('cr-1', JSON.stringify({ mode: 'crash' }))],
    exec: execOf(id),
  });
  assert.ok(['failed', 'aborted', 'uncertain', 'completed'].includes(r.status) || r.status === 'running', `crash step returned cleanly: ${r.status}`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const tid = broker.getState(id).threadId;
  assert.ok(tid);

  const after = await driveUntilSettled(broker, id, [
    userMsg('cr-1', JSON.stringify({ mode: 'crash' })),
    userMsg('cr-2', 'continue after app-server crash'),
  ]);
  assert.equal(after.status, 'completed');
  assert.equal(after.threadId, tid, 'after crash recovery continues on the same Codex thread id');
});

test('cross-process resume never forks a new thread when adapter noteAdapterCall runs before hydrateState', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-cross-process-exact';
  const header = makeHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const sessionEvents = [];
  const sessionObj = { header, readEvents: async () => sessionEvents, seq: 0 };
  const recordApi = {
    appendPluginRecord(session, type, data) {
      sessionEvents.push({ type, data, seq: sessionEvents.length, ignorable: true });
      session.seq = sessionEvents.length;
    },
  };
  const baseCfg = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    sandbox: 'workspace-write',
    relay: { enabled: true, waitSliceMs: 80, stateDir },
  };
  const makeB = () => new RelayBroker({
    config: baseCfg,
    baseConfig: baseCfg,
    deps: { AppServerClient, Controller },
    ctx: { get: (n) => (n === 'sessions' ? { get: (sid) => (sid === id ? sessionObj : undefined) } : undefined), on: () => () => {} },
    recordApi,
  });

  // Process 1: create session, send initial instruction, complete.
  const b1 = makeB();
  t.after(() => b1.dispose());
  b1.noteAdapterCall(id, { toolNames: [TOOL_NAME], messageCount: 1, lastRole: 'user', header });
  const msgs1 = [userMsg('cp-m1', 'SECRET_SEED_PHRASE_ZEBRA_42')];
  const r1 = await driveUntilSettled(b1, id, msgs1);
  assert.equal(r1.status, 'completed');
  const originalThread = r1.threadId;
  await b1.store.appendChain;
  b1.dispose();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Wipe stateDir snapshots so recovery relies SOLELY on Session plugin records.
  fs.rmSync(stateDir, { recursive: true, force: true });
  // Also append a stray legacy unbound plugin record at the tail (worst-case ordering from older builds).
  sessionEvents.push({ type: 'plugin:dsh-subagent-codex-native/relay-state', seq: sessionEvents.length, ignorable: true, data: { version: 1, sessionId: id, revision: 99, threadId: null, processedIds: [], phase: 'idle' } });

  // Process 2: fresh broker. Adapter calls noteAdapterCall BEFORE step (creating unbound in-memory state).
  const b2 = makeB();
  t.after(() => b2.dispose());
  b2.noteAdapterCall(id, { toolNames: [TOOL_NAME], messageCount: 2, lastRole: 'user', header });
  assert.equal(b2.getState(id).threadId, null, 'in-memory state starts unbound before hydrateState');

  // Session deriveMessages equivalent: contains BOTH old user message cp-m1 and new quiz cp-m2.
  const msgs2 = [userMsg('cp-m1', 'SECRET_SEED_PHRASE_ZEBRA_42'), userMsg('cp-m2', 'What was the token?')];
  const r2 = await driveUntilSettled(b2, id, msgs2);
  assert.equal(r2.status, 'completed');
  assert.equal(r2.threadId, originalThread, 'MUST resume original Codex thread, never fork a new one');
  assert.equal(b2.getState(id).processedIds.has('cp-m1'), true, 'historical message id stays marked processed');
  assert.equal(b2.getState(id).processedIds.has('cp-m2'), true, 'new quiz message id marked processed');

  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'thread/start').length, 1, 'exactly one Codex thread ever created');
  const starts = transcript.filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2, 'only one new turn started for the quiz');
  assert.doesNotMatch(starts[1].params.input[0].text, /SECRET_SEED_PHRASE_ZEBRA_42/, 'historical prompt must NEVER be replayed into the new turn');
  assert.match(starts[1].params.input[0].text, /What was the token\?/);
});

test('abort during an unconfirmed steer never re-ignites pre-stop undelivered work, while post-stop messages run', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stop-no-reignite';
  const header = makeHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 80, rpcTimeoutMs: 200 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('nr-1', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(first.status, 'running');
  const tid = first.threadId;

  // Steer never lands on server and response times out -> uncertain.
  writeControl(f, { steerBehavior: 'hang_no_delivery', rpcTimeoutMs: 200 });
  msgs.push(userMsg('nr-2', 'PRE_STOP_STEER_THAT_MUST_NOT_RESTART'));
  const rUncertain = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(rUncertain.status, 'uncertain');

  // User presses Stop while uncertain steer is outstanding, and target turn finishes on server as interrupted.
  await broker.abortChild(id, 'user pressed stop');
  // Simulate target turn terminated on server without our steer item:
  writeControl(f, {});

  // Next relay step before any new message: must NOT start a new turn for 'PRE_STOP_STEER...'.
  const rAfterStop = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.notEqual(rAfterStop.status, 'running', 'pre-stop undelivered work must not start a new running turn');
  const steersAfter = readTranscript(f).filter((m) => m.method === 'turn/steer');
  const startsAfter = readTranscript(f).filter((m) => m.method === 'turn/start');
  assert.equal(steersAfter.length, 1, 'pre-stop steer never resent');
  assert.equal(startsAfter.length, 1, 'pre-stop undelivered steer must NOT trigger a compensating turn/start after Stop');

  // A NEW message arriving after Stop DOES run on the same Codex thread.
  msgs.push(userMsg('nr-3', 'POST_STOP_FRESH_INSTRUCTION'));
  const rNew = await driveUntilSettled(broker, id, msgs);
  assert.equal(rNew.status, 'completed');
  assert.equal(rNew.threadId, tid, 'post-stop message continues original Codex thread');
  const startsFinal = readTranscript(f).filter((m) => m.method === 'turn/start');
  assert.equal(startsFinal.length, 2, 'exactly one new turn started for the post-stop message');
  assert.match(startsFinal[1].params.input[0].text, /POST_STOP_FRESH_INSTRUCTION/);
  assert.doesNotMatch(startsFinal[1].params.input[0].text, /PRE_STOP_STEER_THAT_MUST_NOT_RESTART/);
});
