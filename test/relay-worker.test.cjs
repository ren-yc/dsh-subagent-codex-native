'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { AppServerClient, Controller, fixture, relayHeader, relayConfig, relayBroker,
  testProcessIdentity, userMsg, writeControl, readTranscript, withCodexHome, until } = require('./helpers.cjs');
const { RelayBroker } = require('../relay/broker.cjs');
const realProcessIdentity = require('../relay/process-identity.cjs');
const { TOOL_NAME } = require('../relay/constants.cjs');
const { sessionPersistenceFixture } = require('./session-persistence.cjs');

function setupBroker(f, header, stateDir, relayOverrides = {}) {
  const config = relayConfig(f, { waitSliceMs: 80, stateDir, ...relayOverrides }, { networkAccess: true });
  const session = { id: header.id, header };
  const agent = { id: header.id, session, ctx: { get: () => undefined } };
  return relayBroker(config, {
    logger: null,
    ctx: {
      get(name) {
        if (name === 'sessions') return { get: (id) => id === header.id ? session : undefined };
        if (name === 'agents') return { get: (id) => id === header.id ? agent : undefined };
        return undefined;
      },
      on() { return () => {}; },
    },
  });
}

test('Session abort listener observes disposal rejection after a held child lock', async (t) => {
  const f = fixture();
  const header = relayHeader('event-abort-disposal', f.cwd);
  const events = new Map();
  const persistence = sessionPersistenceFixture(header);
  persistence.ctx.on = (name, callback) => { events.set(name, callback); return () => events.delete(name); };
  const diagnostics = [];
  const broker = new RelayBroker({ config: { workspaceRoots: [f.cwd], workerEnv: f.workerEnv, relay: {} },
    ctx: persistence.ctx, recordApi: persistence.recordApi, logger: { warn: (message) => diagnostics.push(message) } });
  t.after(() => broker.dispose());
  const held = deferred();
  const entered = deferred();
  t.after(held.resolve);
  const lock = broker.withChildLock(header.id, async () => { entered.resolve(); await held.promise; });
  await entered.promise;
  events.get('session/event')(persistence.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
  broker.dispose();
  held.resolve();
  await lock;
  // Let the discarded event task and Node's unhandled-rejection checkpoint run.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(diagnostics, []);
});

test('Session abort listener reports unexpected failures rather than discarding them', async (t) => {
  const f = fixture();
  const header = relayHeader('event-abort-error', f.cwd);
  const events = new Map();
  const persistence = sessionPersistenceFixture(header);
  persistence.ctx.on = (name, callback) => { events.set(name, callback); return () => events.delete(name); };
  const diagnostics = [];
  const broker = new RelayBroker({ config: { workspaceRoots: [f.cwd], workerEnv: f.workerEnv, relay: {} },
    ctx: persistence.ctx, recordApi: persistence.recordApi, logger: { warn: (message) => diagnostics.push(message) } });
  t.after(() => broker.dispose());
  broker.abortChild = async () => { throw new Error('unexpected abort failure'); };
  events.get('session/event')(persistence.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /Session abort failed.*unexpected abort failure/);
});

test('disposal fences pending cold recovery without cancellation writes or false worker results', async (t) => {
  for (const storage of ['session-only', 'dual']) {
    for (const gateAt of ['session', 'history']) {
      await t.test(storage + ' pending ' + gateAt, async (st) => {
        const f = fixture();
        const id = 'disposed-recovery-child';
        const header = relayHeader(id, f.cwd);
        const persistence = sessionPersistenceFixture(header);
        const stateDir = storage === 'dual' ? path.join(f.root, 'state') : undefined;
        const config = { codexBin: process.execPath, launcher: process.execPath,
          launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], fixedVersion: '0.179.0',
          workspaceRoots: [f.cwd], workerEnv: f.workerEnv, sandbox: 'workspace-write',
          relay: { enabled: true, stateDir, waitSliceMs: 20 } };
        const make = () => new RelayBroker({ config, ctx: persistence.ctx, recordApi: persistence.recordApi,
          deps: { AppServerClient, Controller, processIdentity: testProcessIdentity } });
        const threadId = 'thread-existing';
        fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify({ nextThread: 2, nextTurn: 3,
          threads: { [threadId]: { id: threadId, cwd: f.cwd, turns: [
            { id: 'turn-old', status: 'completed', items: [{ id: 'old-answer', type: 'agentMessage', text: 'STALE RESULT' }] },
            { id: 'turn-current', status: 'completed', items: [{ id: 'new-answer', type: 'agentMessage', text: 'CURRENT RESULT' }] },
          ] } } }));
        const seed = make();
        const state = seed.ensureSession(id);
        Object.assign(state, { loadedFromStore: true, threadId, durableBound: true, phase: 'completed',
          lastTurnId: 'turn-old', finalTurnId: 'turn-old', finalText: 'STALE RESULT',
          processedIds: new Set(['seed-input']), processedCount: 1, turnsOnThread: 2 });
        await seed.persistDurable(state);
        await seed.store.appendChain;
        seed.dispose();
        const old = make();
        st.after(() => old.dispose());
        let entered, release;
        const started = new Promise((resolve) => { entered = resolve; });
        const gate = new Promise((resolve) => { release = resolve; });
        st.after(release);
        let gated = false;
        const pause = async (work) => {
          const result = await work();
          if (!gated) { gated = true; entered(); await gate; }
          return result;
        };
        if (gateAt === 'session') {
          const read = old.store.readSessionEvents.bind(old.store);
          old.store.readSessionEvents = (...args) => pause(() => read(...args));
        } else {
          const runtime = old.ensureRuntime(id);
          const call = runtime.client.call.bind(runtime.client);
          runtime.client.call = (method, ...args) => method === 'thread/turns/list'
            ? pause(() => call(method, ...args)) : call(method, ...args);
        }
        const messages = [userMsg('seed-input', 'already processed')];
        old.nextToolCall(id);
        const pending = old.step({ sessionId: id, messages, exec: { agent: persistence.agent } });
        const rejected = assert.rejects(pending, /disposed/);
        await started;
        const oldRuntime = old.getState(id).runtime;
        old.dispose();
        const controllerState = oldRuntime && JSON.stringify([...oldRuntime.controller.threads]);
        const stopped = old.getState(id);
        const before = JSON.stringify({ phase: stopped.phase, threadId: stopped.threadId, lastTurnId: stopped.lastTurnId,
          cancelled: [...stopped.cancelledInputIds], result: stopped.lastResult, loaded: stopped.loadedFromStore });
        const replacement = make();
        st.after(() => replacement.dispose());
        const result = await replacement.step({ sessionId: id, messages, exec: { agent: persistence.agent } });
        assert.equal(result.status, 'completed');
        assert.equal(result.turnId, 'turn-current');
        assert.equal(result.text, 'CURRENT RESULT');
        await replacement.store.appendChain;
        const events = JSON.stringify(persistence.session.events);
        const snapshot = stateDir && fs.readFileSync(path.join(stateDir, id + '.json'), 'utf8');
        release();
        await rejected;
        await old.store.appendChain.catch(() => {});
        await old.store.cancellationAppendChain.catch(() => {});
        assert.equal(JSON.stringify(persistence.session.events), events);
        if (stateDir) assert.equal(fs.readFileSync(path.join(stateDir, id + '.json'), 'utf8'), snapshot);
        assert.equal(JSON.stringify({ phase: stopped.phase, threadId: stopped.threadId, lastTurnId: stopped.lastTurnId,
          cancelled: [...stopped.cancelledInputIds], result: stopped.lastResult, loaded: stopped.loadedFromStore }), before);
        assert.equal(stopped.adapterCallReceipt.finished, undefined);
        assert.equal(old.adapterSnapshot(id), undefined);
        if (oldRuntime) assert.equal(JSON.stringify([...oldRuntime.controller.threads]), controllerState);
        assert.equal(replacement.getState(id).cancelledInputIds.size, 0);
        assert.deepEqual(readTranscript(f).filter((m) => ['thread/start', 'turn/start', 'turn/steer'].includes(m.method)), []);
      });
    }
  }
});

test('disposal prevents queued Session state and cancellation mirrors from appending or updating disposed state', async (t) => {
  for (const [dual, cancellation] of [[false, false], [true, false], [false, true], [true, true]]) {
    const f = fixture();
    const header = relayHeader('disposed-session-mirror', f.cwd);
    const persistence = sessionPersistenceFixture(header);
    const config = { workspaceRoots: [f.cwd], workerEnv: f.workerEnv,
      relay: { stateDir: dual ? path.join(f.root, 'state') : undefined } };
    const broker = new RelayBroker({ config, ctx: persistence.ctx, recordApi: persistence.recordApi });
    t.after(() => broker.dispose());
    const state = broker.ensureSession(header.id);
    state.threadId = 'bound-thread';
    state.cancelledInputIds.add('cancelled-input');
    let entered, release;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    t.after(release);
    broker.store.ensureRecordApi = async () => { entered(); await gate; return persistence.recordApi; };
    const pending = cancellation ? broker.store.persistCancelledInputs(state) : broker.persistDurable(state);
    const settled = dual ? pending : assert.rejects(pending, /disposed/);
    await started;
    broker.dispose();
    release();
    await settled;
    await assert.rejects(cancellation ? broker.store.cancellationAppendChain : broker.store.appendChain, /disposed/);
    assert.deepEqual(persistence.session.events, []);
    assert.equal(state.lastLoggedSignature, undefined);
  }
});

function execOf(id, signal) {
  return {
    agent: { id },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
    ...(signal ? { signal } : {}),
  };
}

async function driveUntilSettled(broker, id, msgs, max = 40) {
  for (let i = 0; i < max; i += 1) {
    const r = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    if (r.status !== 'running' && r.status !== 'uncertain') return r;
  }
  throw new Error('child did not settle within max steps');
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function inboxWaitFixture(t, session) {
  const broker = new RelayBroker({ config: { relay: { waitSliceMs: 8000 } },
    ctx: { get: (name) => name === 'sessions' ? { get: (id) => id === session.id ? session : undefined } : undefined } });
  t.after(() => broker.dispose());
  const completion = deferred();
  const controller = { waitForTurn: t.mock.fn(() => completion.promise), fireInterruptImmediate: t.mock.fn() };
  const state = broker.ensureSession(session.id);
  state.threadId = 'inbox-thread';
  state.runtime = { controller, dispose() {} };
  const signal = new AbortController();
  const removeListener = t.mock.method(signal.signal, 'removeEventListener');
  const reads = t.mock.method(session, 'ownEvents');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const intervals = t.mock.method(globalThis, 'setInterval');
  const clearLoop = t.mock.method(globalThis, 'clearInterval');
  return { broker, state, controller, completion, signal, removeListener, reads, timeouts, clearTimer, intervals, clearLoop };
}

function memoryInboxSession() {
  const events = [];
  return { id: 'inbox-child', seq: 0, ownEvents: () => events, append(type, data) {
    const event = { type, data, seq: this.seq++, time: 0 };
    events.push(event);
    return event;
  } };
}

function appendInboxMessage(session, target) {
  return session.append('agent/inbox/spliced', { target, start: 0, inserted: [{
    id: 'input-' + session.seq, role: 'user', source: { kind: target === 'next-turn' ? 'user' : 'agent-message' },
    content: [{ type: 'text', text: 'new input' }],
  }] });
}

async function assertFirstInboxWakeup(t, session, target) {
  const h = inboxWaitFixture(t, session);
  let wakeups = 0;
  for (let round = 0; round < 2; round += 1) {
    const baseline = session.seq;
    const timersBefore = h.timeouts.mock.callCount();
    const waiting = h.broker.waitSlice(h.state, 'inbox-turn', h.signal.signal).then(() => { wakeups += 1; });
    assert.equal(h.state.wakeWaiters.size, 1);
    t.mock.timers.tick(200);
    await Promise.resolve();
    assert.equal(wakeups, round, 'events before the next-position cursor must not replay');
    assert.equal(h.timeouts.mock.callCount(), timersBefore + 1, 'old events do not schedule an early wake');
    assert.equal(appendInboxMessage(session, target).seq, baseline, 'the first new event equals the cursor');
    t.mock.timers.tick(100);
    assert.equal(h.state.inboxWatermarkSeq, session.seq, 'watermark remains the next unread position');
    assert.equal(h.timeouts.mock.callCount(), timersBefore + 2, 'the first new event schedules the early wake');
    for (const onWake of h.state.wakeWaiters) { onWake(); onWake(); }
    assert.equal(h.timeouts.mock.callCount(), timersBefore + 2, 'overlapping notifications share one wake timer');
    t.mock.timers.tick(49);
    await Promise.resolve();
    assert.equal(wakeups, round);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(wakeups, round + 1, 'one inbox event wakes without waiting for the full slice');
    await waiting;
    assert.equal(h.state.wakeWaiters.size, 0);
    assert.equal(h.removeListener.mock.callCount(), round + 1);
  }
  const reads = h.reads.mock.callCount();
  h.completion.resolve();
  await Promise.resolve();
  h.signal.abort();
  t.mock.timers.tick(8000);
  assert.equal(wakeups, 2, 'late completion, abort and timers cannot wake a settled waiter');
  assert.equal(h.reads.mock.callCount(), reads, 'settled waiters stop polling');
  assert.equal(h.controller.fireInterruptImmediate.mock.callCount(), 0, 'settled waiters remove abort listeners');
  assert.deepEqual(h.clearLoop.mock.calls.map((call) => call.arguments[0]), h.intervals.mock.calls.map((call) => call.result));
  for (const call of h.timeouts.mock.calls) {
    assert.ok(h.clearTimer.mock.calls.some((cleared) => cleared.arguments[0] === call.result), 'each slice and wake timer is cleared');
  }
}

test('relay inbox wakeup accepts the first new event at the half-open cursor for both targets', async (t) => {
  for (const target of ['next-step', 'next-turn']) {
    for (const history of [false, true]) {
      await t.test(target + (history ? ' with history' : ' from zero'), async (st) => {
        const session = memoryInboxSession();
        if (history) appendInboxMessage(session, target);
        await assertFirstInboxWakeup(st, session, target);
      });
    }
  }
});

test('relay inbox wakeup cleans pending timers on abort, completion and slice expiry', async (t) => {
  for (const ending of ['abort', 'completion', 'expiry']) {
    await t.test(ending, async (st) => {
      const session = memoryInboxSession();
      const h = inboxWaitFixture(st, session);
      let wakeups = 0;
      const waiting = h.broker.waitSlice(h.state, 'inbox-turn', h.signal.signal).then(() => { wakeups += 1; });
      if (ending !== 'expiry') {
        appendInboxMessage(session, 'next-turn');
        st.mock.timers.tick(100);
        assert.equal(h.timeouts.mock.callCount(), 2, 'inbox wake is pending');
      }
      if (ending === 'abort') h.signal.abort();
      else if (ending === 'completion') h.completion.resolve();
      else st.mock.timers.tick(8000);
      await waiting;
      assert.equal(wakeups, 1);
      assert.equal(h.state.wakeWaiters.size, 0);
      assert.equal(h.removeListener.mock.callCount(), 1);
      const reads = h.reads.mock.callCount();
      st.mock.timers.tick(8000);
      h.completion.resolve();
      await Promise.resolve();
      h.signal.abort();
      assert.equal(wakeups, 1);
      assert.equal(h.reads.mock.callCount(), reads);
      assert.equal(h.controller.fireInterruptImmediate.mock.callCount(), ending === 'abort' ? 1 : 0);
      for (const call of h.timeouts.mock.calls) {
        assert.ok(h.clearTimer.mock.calls.some((cleared) => cleared.arguments[0] === call.result), 'pending timers are cleared');
      }
      assert.equal(h.clearLoop.mock.callCount(), 1);
    });
  }
});

test('relay inbox wakeup matches the installed DSH Session append cursor for both targets', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) { t.skip('Pass --dsh PATH to validate the installed Session cursor'); return; }
  for (const install of installs) {
    const anchor = createRequire(path.join(install, 'package.json'));
    const [{ Session }, { ArraySessionData }] = await Promise.all([
      import(pathToFileURL(anchor.resolve('@deepseek-ai/dsh-session-store')).href),
      import(pathToFileURL(anchor.resolve('@deepseek-ai/dsh-session-data')).href),
    ]);
    for (const target of ['next-step', 'next-turn']) {
      await t.test(target + ' using ' + install, async (st) => {
        const header = { version: 4, createdAt: 1, ...relayHeader('installed-inbox-child', process.cwd()) };
        const session = Session.fromData(new ArraySessionData({ header, events: [], inheritedEventCount: 0 }), { mode: 'create' });
        appendInboxMessage(session, target);
        await assertFirstInboxWakeup(st, session, target);
      });
    }
  }
});

test('broker drives a real stdio app-server child thread to completion and repeats on the same thread', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const header = relayHeader('relay-child-live', f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());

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

  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'thread/start').length, 1, 'only one Codex thread is ever created');
  assert.ok(transcript.filter((m) => m.method === 'thread/resume').length >= 1, 'restart resumed the existing thread');
  for (const m of transcript.filter((m) => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) assert.equal(m.params.approvalPolicy, 'on-request');
  for (const m of transcript.filter((m) => m.method === 'turn/start')) {
    assert.equal(m.params.sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(m.params.sandboxPolicy.writableRoots, [f.cwd]);
  }
});

test('broker steers new lead input into an in-progress Codex turn instead of starting a parallel turn', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const header = relayHeader('relay-child-steer', f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 60 });
  t.after(() => broker.dispose());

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

  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(transcript.filter((m) => m.method === 'turn/steer').length, 1);
});

test('aborting a relay tool signal interrupts the Codex turn without hanging', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const header = relayHeader('relay-child-abort', f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 5000 });
  t.after(() => broker.dispose());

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
  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1, 'one turn started and then interrupted');
  assert.ok(transcript.filter((m) => m.method === 'turn/interrupt').length >= 1, 'cancel of a running Codex turn must send turn/interrupt');
});

test('broker rejects steps when a hidden DSH tool is visible to the child', async (t) => {
  const f = fixture();
  const header = relayHeader('relay-child-tools', f.cwd);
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
    const header = relayHeader(id, f.cwd);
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
    if (behavior === 'complete_then_drop_response') {
      assert.equal(steerCalls.length, 1, 'undelivered steer is reconciled without resending the RPC');
    }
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
  const header = relayHeader(id, f.cwd);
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

test('uncertain steer (target turn still running, ack lost, no item visible) never blind-resends and reports uncertain', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-steer-uncertain';
  const header = relayHeader(id, f.cwd);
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
  const header = relayHeader(id, f.cwd);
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

test('start failure metadata captures the process generation at the actual send callback', async (t) => {
  for (const blocked of [false, true]) {
    await t.test(blocked ? 'beforeSend rejects' : 'process starts before send', async (st) => {
      const f = fixture();
      const id = 'relay-start-send-generation';
      const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
      st.after(() => broker.dispose());
      const { client, controller } = broker.ensureRuntime(id);
      controller.ensureLoaded = async () => {};
      client.generation = 1;
      client.ensureStarted = async () => { client.generation = 2; };
      let writes = 0;
      client.rawRequest = async () => { writes += 1; throw new Error('synthetic turn/start timeout'); };
      await assert.rejects(controller.startTurnForThread('bound-thread', {
        prompt: 'GENERATION_AT_SEND', cwd: f.cwd,
        sendGuard() { if (blocked) throw new Error('synthetic send guard rejection'); },
      }), (error) => {
        assert.equal(error.turnRpcSent, !blocked);
        assert.equal(error.turnRpcGeneration, blocked ? undefined : 2);
        assert.equal(error.rpcNotSent, blocked ? true : undefined);
        return true;
      });
      assert.equal(writes, blocked ? 0 : 1);
    });
  }
});

test('history read before delayed start acceptance stays uncertain until the same request completes', async (t) => {
  for (const followUp of [false, true]) {
    await t.test(followUp ? 'previous terminal turn' : 'empty new thread', async (st) => {
      const f = fixture();
      const id = 'relay-delayed-start-acceptance';
      const stateDir = path.join(f.root, 'state');
      const broker = setupBroker(f, relayHeader(id, f.cwd), stateDir, { rpcTimeoutMs: 120 });
      st.after(() => broker.dispose());
      const messages = [];
      if (followUp) {
        messages.push(userMsg('previous-input', 'PREVIOUS_COMPLETED_INSTRUCTION'));
        assert.equal((await driveUntilSettled(broker, id, messages)).status, 'completed');
      }
      const previousCount = followUp ? 1 : 0;
      writeControl(f, { acceptStartDelay: 1500 });
      messages.push(userMsg('delayed-input', 'DELAYED_START_INSTRUCTION'));
      const first = await broker.step({ sessionId: id, messages, exec: execOf(id) });
      assert.equal(first.status, 'uncertain');
      const state = broker.getState(id);
      const threadId = state.threadId;
      const clientId = state.inflightOp.clientId;
      assert.equal(state.processedIds.has('delayed-input'), true);
      assert.equal(state.inflightTransport.client, state.runtime.client);
      assert.equal(state.inflightTransport.generation, state.runtime.client.generation);
      const serverState = () => {
        try { return JSON.parse(fs.readFileSync(path.join(f.codexHome, 'state.json'), 'utf8')); } catch { return null; }
      };
      await until(() => serverState()?.threads?.[threadId]?.turns.length === previousCount, 'history was read before acceptance');
      const transcript = readTranscript(f);
      const startIndex = transcript.findLastIndex((entry) => entry.method === 'turn/start');
      assert.ok(transcript.slice(startIndex + 1).some((entry) => entry.method === 'thread/turns/list' && entry.params.itemsView === 'full'));
      assert.equal((await broker.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      const since = state.uncertainSince;
      assert.ok(since > 0);
      assert.equal((await broker.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      assert.equal(state.uncertainSince, since, 'repeated history reads retain the budget');
      assert.equal(state.inflightOp.clientId, clientId);
      assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, previousCount + 1);
      await until(() => serverState()?.threads?.[threadId]?.turns.some((turn) => turn.status === 'completed'
        && turn.items.some((item) => item.clientId === clientId)), 'delayed request accepted and completed');
      writeControl(f, {});
      const completed = await driveUntilSettled(broker, id, messages);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.threadId, threadId);
      assert.equal(state.inflightOp, undefined);
      assert.equal(state.inflightTransport, undefined);
      assert.equal(state.turnsOnThread, previousCount + 1);
      await until(() => serverState()?.threads?.[threadId]?.turns.length === previousCount + 1, 'one accepted turn persisted');
      assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start'
        && entry.params.input[0].text === 'DELAYED_START_INSTRUCTION').length, 1);
      assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(stateDir, id + '.json'), 'utf8')), 'inflightTransport'), false);
      messages.push(userMsg('fresh-input', 'FRESH_AFTER_DELAYED_ACCEPTANCE'));
      const fresh = await driveUntilSettled(broker, id, messages);
      assert.equal(fresh.status, 'completed');
      assert.equal(fresh.threadId, threadId);
      await until(() => serverState()?.threads?.[threadId]?.turns.length === previousCount + 2, 'follow-up turn persisted');
      assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, previousCount + 2);
    });
  }
});

test('an unresolved live start exhausts its reconciliation budget without resending', async (t) => {
  const f = fixture();
  const id = 'relay-live-start-budget';
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, relayHeader(id, f.cwd), stateDir, { rpcTimeoutMs: 120, uncertainBudgetMs: 1000 });
  t.after(() => broker.dispose());
  writeControl(f, { acceptStartDelay: 10000 });
  const messages = [userMsg('unresolved-start', 'UNRESOLVED_START_INSTRUCTION')];
  assert.equal((await broker.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
  const state = broker.getState(id);
  const clientId = state.inflightOp.clientId;
  state.uncertainSince = Date.now() - 2000;
  const since = state.uncertainSince;
  messages.push(userMsg('fresh-pending-input', 'FRESH_INPUT_MUST_WAIT'));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed = await broker.step({ sessionId: id, messages, exec: execOf(id) });
    assert.equal(failed.status, 'failed');
    assert.match(failed.text, /reconciliation budget.*No duplicate request was sent/);
    assert.equal(state.uncertainSince, since);
    assert.equal(state.inflightOp.clientId, clientId);
    assert.ok(state.inflightTransport);
    assert.equal(state.processedIds.has('fresh-pending-input'), false);
  }
  const snapshot = JSON.parse(fs.readFileSync(path.join(stateDir, id + '.json'), 'utf8'));
  assert.equal(snapshot.inflightOp.clientId, clientId);
  assert.equal(Object.hasOwn(snapshot, 'inflightTransport'), false);
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
});

test('retirement evidence is shared only within its root context and session until every exit resolves', async (t) => {
  const f = fixture();
  const make = (ctx) => {
    const broker = new RelayBroker({ config: { workspaceRoots: [f.cwd], workerEnv: f.workerEnv, relay: {} }, ctx });
    t.after(() => broker.dispose());
    return broker;
  };
  const root = {};
  const context = (owner = root) => ({ [Symbol.for('cordis.root')]: owner });
  const scoped = make(context());
  const ancestor = make(context());
  const foreign = make(context({}));
  const standalone = make();
  const otherStandalone = make();
  const first = deferred();
  const second = deferred();
  t.after(first.resolve);
  t.after(second.resolve);
  for (const gate of [first, second]) {
    const retirement = { sessionId: 'retiring-worker', pending: true };
    retirement.promise = gate.promise.then(() => { retirement.pending = false; });
    scoped.trackRetirement(retirement);
    scoped.trackRetirement(retirement);
  }
  assert.equal(scoped.pendingRetirements.size, 2, 'tracking the same evidence twice is idempotent');
  assert.equal(ancestor.retiredTransportPending('retiring-worker'), true);
  assert.equal(ancestor.retiredTransportPending('other-worker'), false);
  assert.equal(foreign.retiredTransportPending('retiring-worker'), false);
  assert.equal(standalone.retiredTransportPending('retiring-worker'), false);
  first.resolve();
  await first.promise;
  assert.equal(ancestor.retiredTransportPending('retiring-worker'), true, 'one exit cannot confirm another retired transport');
  const remaining = [...scoped.pendingRetirements].find((retirement) => retirement.pending);
  standalone.trackRetirement(remaining);
  assert.equal(otherStandalone.retiredTransportPending('retiring-worker'), false, 'missing contexts never share a tracker');
  second.resolve();
  await Promise.all([scoped.retirement, standalone.retirement]);
  assert.equal(scoped.pendingRetirements.size, 0);
  assert.equal(ancestor.retiredTransportPending('retiring-worker'), false);
  assert.equal(standalone.retiredTransportPending('retiring-worker'), false);
});

test('client retirement requires the exact process exit after an immediate root kill', async () => {
  const { EventEmitter } = require('node:events');
  const client = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0' });
  const kills = [];
  const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null,
    stdin: { end() {} }, kill(signal) { kills.push(signal); this.killed = true; } });
  client.proc = proc;
  client.dispose();
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(client.proc, null);
  let retired = false;
  const confirmation = client.retired.then(() => { retired = true; });
  await Promise.resolve();
  assert.equal(retired, false, 'a successful kill request does not establish exit');
  client.dispose();
  assert.equal(client.pendingRetirements.size, 1, 'repeated disposal retains the same process confirmation');
  proc.emit('exit', null, 'SIGKILL');
  await confirmation;
  assert.equal(retired, true);
  assert.equal(client.pendingRetirements.size, 0);
  for (const proc of [null, { exitCode: 0 }, { exitCode: null, signalCode: 'SIGKILL' }]) {
    const exited = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0' });
    exited.proc = proc;
    exited.dispose();
    await exited.retired;
    assert.equal(exited.pendingRetirements.size, 0);
  }
  const unobservable = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0' });
  unobservable.proc = { exitCode: null, kill() {} };
  unobservable.dispose();
  await Promise.resolve();
  assert.equal(unobservable.pendingRetirements.size, 1, 'a fake process without exit events cannot certify termination');
});

test('unconfirmed retirement blocks negative start proof through replacement and restored owners', async (t) => {
  for (const retirement of ['suspend', 'dispose', 'release']) {
    await t.test(retirement, async (st) => {
      const f = fixture();
      const id = 'relay-held-retirement';
      const header = relayHeader(id, f.cwd);
      const stateDir = path.join(f.root, 'state');
      const make = () => setupBroker(f, header, stateDir, { rpcTimeoutMs: 120 });
      const old = make();
      st.after(() => old.dispose());
      const messages = [userMsg('held-start', 'WAIT_FOR_TRANSPORT_EXIT')];
      writeControl(f, { acceptStartGate: true });
      assert.equal((await old.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      const state = old.getState(id);
      const clientId = state.inflightOp.clientId;
      const originalProcess = state.runtime.client.proc;
      const originalIdentity = state.inflightOp.serverProcess;
      const gate = deferred();
      st.after(gate.resolve);
      Object.defineProperty(state.runtime.client, 'retired', { get: () => gate.promise });
      if (retirement === 'release') await old.releaseChild(id);
      else old[retirement]();
      assert.equal(old.retiredTransportPending(id), true);
      assert.equal(old.retiredTransportPending('unrelated-child'), false);
      const replacement = make();
      st.after(() => replacement.dispose());
      replacement.activate(old);
      writeControl(f, {});
      const first = await replacement.step({ sessionId: id, messages, exec: execOf(id) });
      assert.equal(first.status, 'uncertain');
      assert.equal(replacement.getState(id).inflightOp.clientId, clientId);
      assert.equal(replacement.getState(id).processedIds.has('held-start'), true);
      let active = replacement;
      if (retirement === 'suspend') {
        replacement.suspend();
        old.activate(replacement);
        active = old;
        assert.equal((await active.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      }
      const current = active.getState(id);
      const since = current.uncertainSince;
      assert.equal((await active.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      assert.equal(current.uncertainSince, since);
      assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
      if (retirement === 'suspend') {
        current.uncertainSince = Date.now() - active.uncertainBudgetMs - 1000;
        const failed = await active.step({ sessionId: id, messages, exec: execOf(id) });
        assert.equal(failed.status, 'failed');
        assert.match(failed.text, /reconciliation budget.*No duplicate request was sent/);
        assert.equal(current.inflightOp.clientId, clientId);
        assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
      }
      gate.resolve();
      await active.retirement;
      assert.equal(active.retiredTransportPending(id), false);
      // The synthetic retirement gate does not terminate the real mock process;
      // Windows taskkill/EOF ordering can leave it live after the gate settles.
      await until(() => originalProcess.exitCode != null || originalProcess.signalCode != null,
        'original app-server observed exit after retirement');
      await until(async () => await active.processIdentity.inspectProcessIdentity(originalIdentity) === 'gone',
        'original app-server identity gone after retirement');
      await active.reconcilePendingState(current, current.runtime, f.cwd, null);
      assert.equal(current.inflightOp, undefined, 'confirmed retirement allows authoritative non-delivery proof');
      assert.equal(current.processedIds.has('held-start'), retirement === 'release', 'released inputs retain their cancellation tombstone');
      assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
      if (retirement !== 'release') {
        assert.equal((await driveUntilSettled(active, id, messages)).status, 'completed');
        assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 2);
      }
    });
  }
});

test('retiring a process before start acceptance permits history-based recovery on the same thread', async (t) => {
  for (const retirement of ['process exit', 'Host handoff', 'cold restore']) {
    await t.test(retirement, async (st) => {
      const f = fixture();
      const id = 'relay-retired-start-transport';
      const header = relayHeader(id, f.cwd);
      const stateDir = path.join(f.root, 'state');
      const broker = setupBroker(f, header, stateDir, { rpcTimeoutMs: 120 });
      st.after(() => broker.dispose());
      writeControl(f, { acceptStartGate: true });
      const messages = [userMsg('retired-start', 'RECOVER_AFTER_START_PROCESS_EXIT')];
      assert.equal((await broker.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
      const state = broker.getState(id);
      const threadId = state.threadId;
      const client = state.runtime.client;
      const originalProcess = client.proc;
      const originalIdentity = state.inflightOp.serverProcess;
      const generation = state.inflightTransport.generation;
      let recovered = broker;
      if (retirement === 'process exit') {
        client.proc.kill();
        await until(() => client.proc === null, 'original app-server process exit');
      } else if (retirement === 'Host handoff') {
        broker.suspend();
        assert.equal(state.inflightTransport, undefined);
        broker.activate();
      } else {
        broker.dispose();
        recovered = setupBroker(f, header, stateDir, { rpcTimeoutMs: 120 });
        st.after(() => recovered.dispose());
        assert.equal(recovered.getState(id).inflightTransport, undefined);
      }
      // Recovery polls are not an exit barrier: wait for the old receiver to
      // terminate before expecting negative history to permit another start.
      await until(() => originalProcess.exitCode != null || originalProcess.signalCode != null,
        'original app-server observed exit before recovery');
      await until(async () => await recovered.processIdentity.inspectProcessIdentity(originalIdentity) === 'gone',
        'original app-server identity gone before recovery');
      writeControl(f, {});
      const completed = await driveUntilSettled(recovered, id, messages);
      const current = recovered.getState(id);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.threadId, threadId);
      if (retirement === 'process exit') assert.ok(client.generation > generation);
      else {
        assert.equal(client.disposed, true);
        assert.notEqual(current.runtime.client, client);
      }
      assert.equal(current.inflightOp, undefined);
      assert.equal(current.inflightTransport, undefined);
      const starts = readTranscript(f).filter((entry) => entry.method === 'turn/start');
      assert.equal(starts.length, 2, 'only the request sent to the exited process is retried');
      assert.notEqual(starts[0].pid, starts[1].pid);
      assert.equal(starts[0].params.clientUserMessageId, starts[1].params.clientUserMessageId);
      const server = JSON.parse(fs.readFileSync(path.join(f.codexHome, 'state.json'), 'utf8'));
      assert.equal(server.threads[threadId].turns.length, 1, 'exited process never accepted the original request');
    });
  }
});

async function assertDelayedColdRestart(t, legacyIdentity) {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-cold-delayed-start';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const messages = [userMsg('cold-start-input', 'COLD_RESTART_LATE_ACCEPT')];
  writeControl(f, { acceptStartGate: true });
  const original = setupBroker(f, header, stateDir, { rpcTimeoutMs: 120 });
  t.after(() => original.dispose());
  const probeOptions = { onDiagnostic(details) {
    if (details.status !== 'ok') t.diagnostic('process identity probe: ' + JSON.stringify(details));
  } };
  const identity = { ...realProcessIdentity,
    captureProcessIdentity: pid => realProcessIdentity.captureProcessIdentity(pid, probeOptions),
    inspectProcessIdentity: value => realProcessIdentity.inspectProcessIdentity(value, probeOptions) };
  original.processIdentity = identity;
  assert.equal((await original.step({ sessionId: id, messages, exec: execOf(id) })).status, 'uncertain');
  const originalState = original.getState(id);
  const threadId = originalState.threadId;
  const clientId = originalState.inflightOp.clientId;
  const oldProcess = originalState.runtime.client.proc;
  assert.ok(originalState.inflightOp.serverProcess?.startTime, 'app-server identity persisted with the intent');
  assert.equal(originalState.inflightOp.serverProcess.pid, oldProcess.pid);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, `${id}.json`), 'utf8')).inflightOp.serverProcess.pid, oldProcess.pid);
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
  if (legacyIdentity) {
    const file = path.join(stateDir, `${id}.json`);
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete snapshot.inflightOp.serverProcess;
    fs.writeFileSync(file, JSON.stringify(snapshot));
  }

  const restarted = setupBroker(f, header, stateDir, { rpcTimeoutMs: 120 });
  t.after(() => restarted.dispose());
  restarted.processIdentity = identity;
  const pending = await restarted.step({ sessionId: id, messages, exec: execOf(id) });
  assert.equal(pending.status, 'uncertain');
  const pendingState = restarted.getState(id);
  assert.equal(pendingState.inflightOp.clientId, clientId);
  assert.equal(pendingState.processedIds.has('cold-start-input'), true);
  assert.equal(pendingState.inflightTransport, undefined);
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1,
    'no duplicate start while the old process can still accept the original request');

  writeControl(f, {});
  fs.writeFileSync(path.join(f.codexHome, 'accept-start.gate'), 'release');
  let acceptedTurn;
  await until(() => {
    try {
      const server = JSON.parse(fs.readFileSync(path.join(f.codexHome, 'state.json'), 'utf8'));
      acceptedTurn = server.threads?.[threadId]?.turns?.find((turn) =>
        turn.items?.some((item) => item.clientId === clientId));
      return acceptedTurn?.status === 'completed';
    } catch {
      return false;
    }
  }, 'late acceptance by the old app-server');
  // The mock reads its persisted history once at startup. Restart this reader
  // after late acceptance so it can see the old receiver's newly saved turn.
  const reader = pendingState.runtime.client;
  assert.equal(reader.proc.kill(), true);
  await until(() => reader.proc === null, 'restarted history reader exit');
  const settled = await driveUntilSettled(restarted, id, messages);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.threadId, threadId);
  assert.equal(restarted.getState(id).inflightOp, undefined);
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1,
    'late acceptance is confirmed from history without a second start');
}

test('cold restart stays uncertain while the old app-server may accept a delayed start', async (t) => {
  for (const legacyIdentity of [false, true]) {
    await t.test(legacyIdentity ? 'legacy intent without identity' : 'persisted process identity',
      (st) => assertDelayedColdRestart(st, legacyIdentity));
  }
});

test('start reconciliation retains the exact process until observed termination', async (t) => {
  for (const retired of ['live', 'disposed', 'restarted', 'missing process', 'exited', 'signalled', 'killed', 'replaced client', 'cold restart']) {
    await t.test(retired, async (st) => {
      const f = fixture();
      const id = 'relay-start-transport-liveness';
      const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
      st.after(() => broker.dispose());
      const state = broker.ensureSession(id);
      const client = { generation: 1, disposed: false, proc: { exitCode: null, killed: false },
        async call() { return { data: [] }; } };
      const runtime = { client, controller: { async ensureLoaded() {} } };
      state.threadId = 'bound-thread';
      state.phase = 'uncertain';
      state.inflightOp = { kind: 'start', clientId: 'pending-client', messageIds: ['pending-input'], expectedPrevTurnId: null };
      state.inflightTransport = { client, generation: 1, proc: client.proc };
      state.processedIds.add('pending-input');
      broker.resumeBoundThread = async () => {};
      broker.store.persist = async () => {};
      if (retired === 'disposed') client.disposed = true;
      if (retired === 'restarted') client.generation += 1;
      if (retired === 'missing process') client.proc = null;
      if (retired === 'exited') client.proc.exitCode = 19;
      if (retired === 'signalled') client.proc.signalCode = 'SIGKILL';
      if (retired === 'killed') client.proc.killed = true;
      if (retired === 'replaced client') runtime.client = { ...client };
      if (retired === 'cold restart') state.inflightTransport = undefined;
      if (retired === 'exited' || retired === 'signalled') {
        client.call = async () => { throw new Error('history unavailable after observed exit'); };
        await broker.reconcilePendingState(state, runtime, f.cwd, null);
        assert.equal(state.phase, 'uncertain');
        assert.equal(state.inflightTransport.proc, client.proc, 'exact exit evidence survives unavailable history');
        assert.equal(state.processedIds.has('pending-input'), true);
        client.call = async () => ({ data: [] });
      }
      await broker.reconcilePendingState(state, runtime, f.cwd, null);
      const pending = !['exited', 'signalled'].includes(retired);
      assert.equal(state.phase, pending ? 'uncertain' : 'idle');
      assert.equal(Boolean(state.inflightOp), pending);
      assert.equal(Boolean(state.inflightTransport), pending && retired !== 'cold restart');
      assert.equal(state.processedIds.has('pending-input'), pending);
    });
  }
});

test('abort during in-flight steer/turn interrupts Codex, stays aborted, and next fresh message can continue cleanly', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-abort-race';
  const header = relayHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 40, rpcTimeoutMs: 1000 });
  t.after(() => broker.dispose());

  const msgs = [userMsg('ab-1', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(first.status, 'running');
  const tid = first.threadId;

  // Start a step that would block for up to 4s, then fire abortChild (as interrupt_agent / turn/end aborted does).
  broker.waitSliceMs = 4000;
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
  const header = relayHeader(id, f.cwd);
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
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const events = [];
  const { ctx, recordApi: fakeRecordApi } = sessionPersistenceFixture(header, events);
  const config = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    workerEnv: f.workerEnv,
    sandbox: 'workspace-write',
    relay: { enabled: true, stateDir, waitSliceMs: 60 },
  };
  const b1 = new RelayBroker({ config, baseConfig: config,
    deps: { AppServerClient, Controller, processIdentity: testProcessIdentity }, ctx, recordApi: fakeRecordApi });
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

  const b2 = new RelayBroker({ config, baseConfig: config,
    deps: { AppServerClient, Controller, processIdentity: testProcessIdentity }, ctx, recordApi: fakeRecordApi });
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
  const header = relayHeader(id, f.cwd);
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
  const h1 = relayHeader('relay-iso-1', f.cwd);
  const h2 = relayHeader('relay-iso-2', f.cwd);
  const liveSessions = new Map([[h1.id, { id: h1.id, header: h1 }], [h2.id, { id: h2.id, header: h2 }]]);
  const liveAgents = new Map([...liveSessions].map(([id, session]) => [id, { id, session, ctx: { get: () => undefined } }]));
  const broker = new RelayBroker({
    config: {
      codexBin: process.execPath,
      launcher: process.execPath,
      launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
      fixedVersion: '0.179.0',
      workspaceRoots: [f.cwd],
    workerEnv: f.workerEnv,
      sandbox: 'workspace-write',
      relay: { enabled: true, waitSliceMs: 80, stateDir: path.join(f.root, 'state') },
    },
    baseConfig: { workspaceRoots: [f.cwd], sandbox: 'workspace-write', codexBin: process.execPath },
    deps: { AppServerClient, Controller, processIdentity: testProcessIdentity },
    ctx: {
      get(name) {
        if (name === 'agents') return { get: (sid) => liveAgents.get(sid) };
        if (name === 'sessions') {
          return { get: (sid) => liveSessions.get(sid) };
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
  const header = relayHeader(id, f.cwd);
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
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const sessionEvents = [];
  const { ctx, recordApi } = sessionPersistenceFixture(header, sessionEvents);
  const config = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    workerEnv: f.workerEnv,
    sandbox: 'workspace-write',
    relay: { enabled: true, waitSliceMs: 80, stateDir },
  };
  const makeB = (sb) => new RelayBroker({
    config: { ...config, sandbox: sb || 'workspace-write' },
    baseConfig: { ...config, sandbox: sb || 'workspace-write' },
    deps: { AppServerClient, Controller, processIdentity: testProcessIdentity },
    ctx,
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
  const header = relayHeader(id, f.cwd);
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
  const header = relayHeader(id, f.cwd);
  const broker = setupBroker(f, header, path.join(f.root, 'state'), { waitSliceMs: 2500 });
  t.after(() => broker.dispose());

  const r = await driveUntilSettled(broker, id, [userMsg('cr-1', JSON.stringify({ mode: 'crash' }))]);
  assert.equal(r.status, 'aborted');
  assert.equal(r.codexStatus, 'interrupted');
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
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const sessionEvents = [];
  const { ctx, recordApi } = sessionPersistenceFixture(header, sessionEvents);
  const baseCfg = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd],
    workerEnv: f.workerEnv,
    sandbox: 'workspace-write',
    relay: { enabled: true, waitSliceMs: 80, stateDir },
  };
  const makeB = () => new RelayBroker({
    config: baseCfg,
    baseConfig: baseCfg,
    deps: { AppServerClient, Controller, processIdentity: testProcessIdentity },
    ctx,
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
  const header = relayHeader(id, f.cwd);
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

test('Stop while a submission is waiting for durable intent prevents both start and steer RPCs', async (t) => {
  for (const kind of ['start', 'steer']) {
    const f = fixture();
    withCodexHome(t, f);
    const id = `relay-stop-durable-${kind}`;
    const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
    t.after(() => broker.dispose());
    const msgs = [userMsg('gate-original', JSON.stringify({ mode: 'hold' }))];
    if (kind === 'steer') {
      await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
      msgs.push(userMsg('gate-followup', 'CANCELLED_BEFORE_STEER_RPC'));
    }

    const entered = deferred();
    const release = deferred();
    const persist = broker.persistDurable.bind(broker);
    let intercepted = false;
    broker.persistDurable = async (state, options) => {
      await persist(state, options);
      if (!intercepted && state.inflightOp?.kind === kind) {
        intercepted = true;
        entered.resolve();
        await release.promise;
      }
    };
    const running = broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    await entered.promise;
    const stopping = broker.abortChild(id, 'Stop during durable intent');
    release.resolve();
    const result = await running;
    await stopping;
    assert.equal(result.status, 'aborted', kind);
    assert.equal(broker.getState(id).inflightOp, undefined, 'unsent operation needs no reconciliation');
    const method = kind === 'start' ? 'turn/start' : 'turn/steer';
    assert.equal(readTranscript(f).filter((m) => m.method === method).length, 0, `${kind} RPC must not cross the cancellation fence`);
    const after = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    assert.equal(after.status, 'aborted', 'pre-stop instructions stay consumed');
    broker.dispose();
  }
});

test('a failed durable intent blocks start and steer RPCs and leaves the instruction retryable', async (t) => {
  for (const kind of ['start', 'steer']) {
    const f = fixture();
    withCodexHome(t, f);
    const id = `relay-no-durable-${kind}`;
    const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
    t.after(() => broker.dispose());
    const msgs = [userMsg('durable-original', kind === 'steer' ? JSON.stringify({ mode: 'hold' }) : 'RUN_ONLY_AFTER_DURABILITY')];
    if (kind === 'steer') {
      await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
      msgs.push(userMsg('durable-followup', 'STEER_ONLY_AFTER_DURABILITY'));
    }
    const persist = broker.persistDurable.bind(broker);
    broker.persistDurable = async (state, options) => {
      if (state.inflightOp?.kind === kind) throw new Error('both durable targets unavailable');
      return persist(state, options);
    };
    await assert.rejects(
      () => broker.step({ sessionId: id, messages: msgs, exec: execOf(id) }),
      /both durable targets unavailable/,
    );
    const method = kind === 'start' ? 'turn/start' : 'turn/steer';
    assert.equal(readTranscript(f).filter((m) => m.method === method).length, 0);
    assert.equal(broker.getState(id).inflightOp, undefined);
    assert.equal(broker.getState(id).processedIds.has(msgs.at(-1).id), false);

    broker.persistDurable = persist;
    const completed = await driveUntilSettled(broker, id, msgs);
    assert.equal(completed.status, 'completed');
    assert.equal(readTranscript(f).filter((m) => m.method === method).length, 1, 'retry sends exactly once after durability is restored');
    broker.dispose();
  }
});

test('late successful turn start cannot overwrite cancellation or duplicate the cancelled instruction', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-late-start-fence';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  const runtime = broker.ensureRuntime(id);
  const start = runtime.controller.startTurnForThread.bind(runtime.controller);
  const entered = deferred();
  const release = deferred();
  runtime.controller.startTurnForThread = async (...args) => {
    const turnId = await start(...args);
    entered.resolve(turnId);
    await release.promise;
    return turnId;
  };
  const msgs = [userMsg('late-before-stop', JSON.stringify({ mode: 'hold' }))];
  const running = broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  await entered.promise;
  const stopping = broker.abortChild(id, 'Stop before start reply adopted');
  release.resolve();
  const result = await running;
  await stopping;
  assert.equal(result.status, 'uncertain', 'a late start still needs delivery reconciliation before stopping can be confirmed');
  assert.ok(['aborted', 'uncertain'].includes(broker.getState(id).phase));
  runtime.controller.startTurnForThread = start;
  const threadId = broker.getState(id).threadId;
  msgs.push(userMsg('late-after-stop', 'FRESH_AFTER_LATE_START'));
  const continued = await driveUntilSettled(broker, id, msgs);
  assert.equal(continued.status, 'completed');
  assert.equal(continued.threadId, threadId);
  const starts = readTranscript(f).filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.input[0].text, 'FRESH_AFTER_LATE_START');
});

test('reconciliation budget failure retains its inflight operation across recovery and blocks fresh submissions', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-budget-retains-intent';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir, { rpcTimeoutMs: 200, uncertainBudgetMs: 1000 });
  t.after(() => broker.dispose());
  const msgs = [userMsg('budget-first', JSON.stringify({ mode: 'hold' }))];
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  writeControl(f, { steerBehavior: 'hang_no_delivery' });
  msgs.push(userMsg('budget-unknown', 'PENDING_UNCONFIRMED_DELIVERY'));
  const uncertain = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(uncertain.status, 'uncertain');
  const opId = broker.getState(id).inflightOp.clientId;
  broker.getState(id).uncertainSince = Date.now() - 2000;
  const failed = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(failed.status, 'failed');
  assert.equal(broker.getState(id).inflightOp.clientId, opId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, `${id}.json`), 'utf8')).inflightOp.clientId, opId);

  // A second broker stands in for a fresh host reading the same pending intent.
  const recovered = setupBroker(f, header, stateDir, { rpcTimeoutMs: 200, uncertainBudgetMs: 1000 });
  t.after(() => recovered.dispose());
  const recoveredRuntime = recovered.ensureRuntime(id);
  const call = recoveredRuntime.client.call.bind(recoveredRuntime.client);
  recoveredRuntime.client.call = (method, ...args) => method === 'thread/turns/list'
    ? Promise.reject(new Error('authoritative history temporarily unavailable after recovery'))
    : call(method, ...args);
  msgs.push(userMsg('budget-new', 'FRESH_INPUT_MUST_WAIT_FOR_RECONCILIATION'));
  const retry = await recovered.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(retry.status, 'uncertain');
  const transcript = readTranscript(f);
  assert.equal(transcript.filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(transcript.filter((m) => m.method === 'turn/steer').length, 1);
});

test('cancelled uncertain input stays consumed after cold recovery while fresh input continues the same thread', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-cold-stop-tombstone';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir, { rpcTimeoutMs: 200 });
  t.after(() => broker.dispose());
  const msgs = [userMsg('cold-stop-first', JSON.stringify({ mode: 'hold' }))];
  const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  writeControl(f, { steerBehavior: 'hang_no_delivery' });
  msgs.push(userMsg('cold-stop-pending', 'CANCELLED_BEFORE_RESTART'));
  assert.equal((await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) })).status, 'uncertain');
  await broker.abortChild(id, 'Stop before host restart');
  // Ensure the mock server's interrupt acknowledgement is durable before restart.
  await broker.getState(id).runtime.controller.interruptExpectedTurn(first.threadId, broker.getState(id).lastTurnId, null);
  broker.dispose();
  writeControl(f, {});

  const recovered = setupBroker(f, header, stateDir, { rpcTimeoutMs: 200 });
  t.after(() => recovered.dispose());
  await recovered.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  assert.equal(readTranscript(f).filter((m) => m.method === 'turn/start').length, 1, 'cancelled uncertain input never starts a compensating turn after restart');
  msgs.push(userMsg('cold-stop-fresh', 'FRESH_AFTER_COLD_STOP'));
  const completed = await driveUntilSettled(recovered, id, msgs);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.threadId, first.threadId);
  const starts = readTranscript(f).filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.input[0].text, 'FRESH_AFTER_COLD_STOP');
});

test('abort requests flush cancellation state and surface a persistence failure separately from interruption', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stop-persist-error';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  await broker.step({ sessionId: id, messages: [userMsg('stop-save', JSON.stringify({ mode: 'hold' }))], exec: execOf(id) });
  let flushRequested = false;
  broker.persistDurable = async (_state, options) => {
    flushRequested = options?.flush === true;
    throw new Error('cancellation storage unavailable');
  };
  const stopped = await broker.abortChild(id, 'user Stop');
  assert.equal(flushRequested, true);
  assert.equal(stopped.persistenceError, 'cancellation storage unavailable');
  assert.ok(readTranscript(f).some((m) => m.method === 'turn/interrupt'), 'worker interruption is still requested despite the storage failure');
});

test('unconfirmed Stop persists pending cancellation before waiting and holds fresh input until authoritative terminal state', async (t) => {
  for (const behavior of ['reject', 'acknowledge-running']) {
    const f = fixture();
    withCodexHome(t, f);
    const id = `relay-stop-unconfirmed-${behavior}`;
    const stateDir = path.join(f.root, 'state');
    const broker = setupBroker(f, relayHeader(id, f.cwd), stateDir, { rpcTimeoutMs: 200 });
    t.after(() => broker.dispose());
    const msgs = [userMsg('unconfirmed-original', JSON.stringify({ mode: 'hold' }))];
    const first = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    const runtime = broker.getState(id).runtime;
    const call = runtime.client.call.bind(runtime.client);
    const entered = deferred();
    const release = deferred();
    let firstInterrupt = true;
    runtime.client.call = async (method, ...args) => {
      if (method !== 'turn/interrupt') return call(method, ...args);
      if (firstInterrupt) {
        firstInterrupt = false;
        entered.resolve();
        await release.promise;
      }
      if (behavior === 'reject') throw new Error('interrupt transport failed');
      return {};
    };
    const signal = new AbortController();
    signal.abort(new Error('Stop between relay calls'));
    const stopping = broker.step({ sessionId: id, messages: msgs, exec: execOf(id, signal.signal) });
    await entered.promise;
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, `${id}.json`), 'utf8'));
    assert.equal(saved.interruptPending, true, 'pending Stop is durable before confirmation can hang');
    assert.ok(saved.cancelledInputIds.includes('unconfirmed-original'));
    release.resolve();
    const result = await stopping;
    assert.equal(result.status, 'uncertain', behavior);
    assert.equal(broker.getState(id).interruptPending, true);
    assert.equal((await broker.getState(id).pendingInterruptPromise).stopped, false);

    msgs.push(userMsg('unconfirmed-fresh', 'RUN_ONLY_AFTER_STOP_IS_CONFIRMED'));
    const held = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
    assert.equal(held.status, 'uncertain');
    assert.equal(readTranscript(f).filter((m) => m.method === 'turn/start').length, 1);
    assert.equal(readTranscript(f).filter((m) => m.method === 'turn/steer').length, 0, 'fresh input is not sent into the worker whose stopping is unconfirmed');

    runtime.client.call = call;
    const resumed = await driveUntilSettled(broker, id, msgs);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.threadId, first.threadId);
    assert.equal(broker.getState(id).interruptPending, false);
    const starts = readTranscript(f).filter((m) => m.method === 'turn/start');
    assert.equal(starts.length, 2);
    assert.equal(starts[1].params.input[0].text, 'RUN_ONLY_AFTER_STOP_IS_CONFIRMED');
    broker.dispose();
  }
});

test('a hanging stop request reaches its bounded confirmation deadline without claiming abortion', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stop-deadline';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  const msgs = [userMsg('stop-deadline', JSON.stringify({ mode: 'hold' }))];
  await broker.step({ sessionId: id, messages: msgs, exec: execOf(id) });
  broker.rpcTimeoutMs = 60;
  const runtime = broker.getState(id).runtime;
  const call = runtime.client.call.bind(runtime.client);
  const release = deferred();
  runtime.client.call = (method, ...args) => method === 'turn/interrupt' ? release.promise : call(method, ...args);
  const signal = new AbortController();
  signal.abort(new Error('Stop with unavailable server'));
  const result = await broker.step({ sessionId: id, messages: msgs, exec: execOf(id, signal.signal) });
  assert.equal(result.status, 'uncertain');
  assert.equal(broker.getState(id).interruptPending, true);
  assert.equal((await broker.getState(id).pendingInterruptPromise).stopped, false);
  release.resolve({});
  runtime.client.call = call;
});

test('Stop before the first thread binding survives cold recovery and only fresh input starts work', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stop-before-binding';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());
  const messages = [userMsg('unbound-old', 'OLD_CANCELLED_INPUT')];
  const signal = new AbortController();
  signal.abort(new Error('Stop before first tool call'));
  assert.equal((await broker.step({ sessionId: id, messages, exec: execOf(id, signal.signal) })).status, 'aborted');
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'thread/start').length, 0);
  broker.dispose();

  const recovered = setupBroker(f, header, stateDir);
  t.after(() => recovered.dispose());
  const stopped = await recovered.step({ sessionId: id, messages, exec: execOf(id) });
  assert.equal(stopped.status, 'aborted');
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 0);
  messages.push(userMsg('unbound-new', 'FRESH_AFTER_UNBOUND_STOP'));
  assert.equal((await driveUntilSettled(recovered, id, messages)).status, 'completed');
  const starts = readTranscript(f).filter((entry) => entry.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.input[0].text, 'FRESH_AFTER_UNBOUND_STOP');
});

test('Host handoff fences a pending first thread response before binding state', async (t) => {
  for (const restored of [false, true]) {
    await t.test(restored ? 'restored Host' : 'suspended Host', async (st) => {
      const f = fixture();
      const id = 'relay-handoff-pending-bind';
      const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
      st.after(() => broker.dispose());
      const runtime = broker.ensureRuntime(id);
      const entered = deferred();
      const release = deferred();
      st.after(release.resolve);
      runtime.controller.startThread = async () => {
        entered.resolve();
        await release.promise;
        return 'retired-thread';
      };
      const pending = broker.step({ sessionId: id, messages: [userMsg('pending-input', 'Work before handoff')], exec: execOf(id) });
      const rejected = assert.rejects(pending, { name: 'RelaySuspendedError' });
      await entered.promise;
      broker.suspend();
      if (restored) broker.activate();
      release.resolve();
      await rejected;
      const state = broker.getState(id);
      assert.equal(state.threadId, null);
      assert.equal(state.durableBound, false);
      assert.equal(state.turnsOnThread, 0);
      assert.equal(broker.store.snapshots.get(id)?.threadId || null, null);
      assert.deepEqual(readTranscript(f), [], 'retired call cannot submit a turn');
    });
  }
});

test('Stop persists before a pending first thread response and does not cancel later inbox messages', async (t) => {
  for (const source of ['signal', 'abortChild', 'session-event']) {
    const f = fixture();
    withCodexHome(t, f);
    const id = `relay-stop-pending-bind-${source}`;
    const header = relayHeader(id, f.cwd);
    const stateDir = path.join(f.root, 'state');
    const broker = setupBroker(f, header, stateDir);
    t.after(() => broker.dispose());
    const listeners = new Map();
    broker.ctx.on = (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); };
    broker.attachSessionListeners();
    const runtime = broker.ensureRuntime(id);
    const startThread = runtime.controller.startThread.bind(runtime.controller);
    const entered = deferred();
    const release = deferred();
    runtime.controller.startThread = async (...args) => {
      const threadId = await startThread(...args);
      entered.resolve();
      await release.promise;
      return threadId;
    };
    const messages = [userMsg('pending-bind-old', 'OLD_BEFORE_PENDING_BIND_STOP')];
    const signal = new AbortController();
    const pending = broker.step({ sessionId: id, messages, exec: execOf(id, signal.signal) });
    await entered.promise;
    assert.equal(broker.getState(id).threadId, null);
    let stopping;
    if (source === 'signal') signal.abort(new Error('Stop during thread creation'));
    else if (source === 'abortChild') stopping = broker.abortChild(id, 'Stop during thread creation');
    else listeners.get('session/event')({ id, header }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
    const cancellationFile = path.join(stateDir, 'cancellations', id + '.json');
    assert.equal(fs.existsSync(cancellationFile), true, 'cancellation snapshot exists before the blocked RPC can complete');
    assert.deepEqual(JSON.parse(fs.readFileSync(cancellationFile, 'utf8')).cancelledInputIds, ['pending-bind-old']);
    messages.push(userMsg('pending-bind-fresh', 'FRESH_ARRIVED_AFTER_STOP'));

    const recovered = setupBroker(f, header, stateDir);
    t.after(() => recovered.dispose());
    const oldOnly = await recovered.step({ sessionId: id, messages: messages.slice(0, 1), exec: execOf(id) });
    assert.equal(oldOnly.status, 'aborted');
    assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 0);
    release.resolve();
    assert.equal((await pending).status, 'aborted');
    if (stopping) await stopping;
    // Wait behind the event-triggered abort lock before continuing this worker.
    await broker.withChildLock(id, async () => {});
    assert.equal(broker.getState(id).cancelledInputIds.has('pending-bind-fresh'), false);
    const completed = await driveUntilSettled(broker, id, messages);
    assert.equal(completed.status, 'completed');
    const starts = readTranscript(f).filter((entry) => entry.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.input[0].text, 'FRESH_ARRIVED_AFTER_STOP');
    broker.dispose();
    recovered.dispose();
  }
});

test('a relay Session stopped before its first adapter call persists cancellation without a broker state', async (t) => {
  const f = fixture();
  const id = 'relay-stop-before-adapter';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());
  const messages = [userMsg('before-adapter-old', 'DO_NOT_RESTART_FIRST_ADAPTER_INPUT')];
  const session = { id, header, deriveMessages: () => messages };
  const listeners = new Map();
  broker.ctx.get = (name) => name === 'sessions' ? { get: () => session } : undefined;
  broker.ctx.on = (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); };
  broker.attachSessionListeners();
  listeners.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  const file = path.join(stateDir, 'cancellations', id + '.json');
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cancelledInputIds, ['before-adapter-old']);
  await broker.withChildLock(id, async () => {});
});

test('adapter metadata cannot overwrite a newer Session cursor before hydration of a stale snapshot', async (t) => {
  for (const hasIntermediateRevision of [false, true]) {
    const f = fixture();
    const id = 'relay-stale-snapshot';
    const header = relayHeader(id, f.cwd);
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, id + '.json'), JSON.stringify({
      schemaVersion: 2, relayAbiVersion: 1, sessionId: id, threadId: 'original-thread', durableBound: true,
      revision: 5, phase: 'idle', turnSeq: 0, turnsOnThread: 0, processedCount: 1,
      processedIds: ['stale-input'], cancelledInputIds: [], interruptPending: false, policyStopPending: false,
      updatedAt: new Date().toISOString(),
    }));
    const events = [];
    const add = (revision, input) => events.push({ type: 'plugin:dsh-subagent-codex-native/relay-state', ignorable: true, data: { sessionId: id, threadId: 'original-thread', revision, processedIds: [input] } });
    if (hasIntermediateRevision) add(6, 'intermediate-input');
    add(10, 'newest-input');
    const session = { header, readEvents: async () => events };
    const broker = setupBroker(f, header, stateDir);
    t.after(() => broker.dispose());
    broker.store.ctx = { get: (name) => name === 'sessions' ? { get: () => session } : undefined };
    broker.store.recordApi = { appendPluginRecord(_session, type, data) { events.push({ type, data, ignorable: true }); } };
    const count = events.length;
    broker.noteAdapterCall(id, { toolNames: [TOOL_NAME], header });
    await broker.store.appendChain;
    assert.equal(events.length, count, 'adapter metadata cannot persist a cursor before reading both durable copies');
    const restored = await broker.hydrateState(broker.getState(id));
    assert.deepEqual([...restored.processedIds], ['newest-input']);
    assert.equal(restored.revision, 10);
  }
});

test('a relay step queued before Stop cannot submit after the active step releases its lock', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stop-queued-step';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());
  const entered = deferred();
  const release = deferred();
  const findActive = broker.findActiveTurnId.bind(broker);
  let first = true;
  broker.findActiveTurnId = async (...args) => {
    if (first) { first = false; entered.resolve(); await release.promise; }
    return findActive(...args);
  };
  const initial = [userMsg('queued-stop-first', 'FIRST_CANCELLED_INPUT')];
  const active = broker.step({ sessionId: id, messages: initial, exec: execOf(id) });
  await entered.promise;
  const queuedMessages = [...initial, userMsg('queued-stop-second', 'QUEUED_BEFORE_STOP')];
  const queued = broker.step({ sessionId: id, messages: queuedMessages, exec: execOf(id) });
  const stopped = broker.abortChild(id, 'Stop with a queued relay call');
  const cancelled = JSON.parse(fs.readFileSync(path.join(stateDir, 'cancellations', id + '.json'), 'utf8'));
  assert.deepEqual(cancelled.cancelledInputIds, ['queued-stop-first', 'queued-stop-second']);
  release.resolve();
  const results = await Promise.all([active, queued, stopped]);
  assert.deepEqual(results.map((result) => result.status), ['aborted', 'aborted', 'aborted']);
  assert.equal(readTranscript(f).filter((entry) => ['turn/start', 'turn/steer'].includes(entry.method)).length, 0);
  const recovered = setupBroker(f, header, stateDir);
  t.after(() => recovered.dispose());
  assert.equal((await recovered.step({ sessionId: id, messages: queuedMessages, exec: execOf(id) })).status, 'aborted');
  queuedMessages.push(userMsg('queued-stop-fresh', 'FRESH_AFTER_QUEUED_STOP'));
  assert.equal((await driveUntilSettled(recovered, id, queuedMessages)).status, 'completed');
  const starts = readTranscript(f).filter((entry) => entry.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.input[0].text, 'FRESH_AFTER_QUEUED_STOP');
});

test('separate DSH turns stopped before a tool call each persist their current Session inputs', async (t) => {
  const f = fixture();
  const id = 'relay-repeated-early-stop';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());
  const messages = [userMsg('early-stop-first', 'FIRST_EARLY_STOP')];
  const events = [{ type: 'turn/start', data: { turn: 1 } }];
  const session = { id, header, deriveMessages: () => messages, ownEvents: () => events };
  const listeners = new Map();
  broker.ctx.get = (name) => name === 'sessions' ? { get: () => session } : undefined;
  broker.ctx.on = (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); };
  broker.attachSessionListeners();
  const end = (turn) => listeners.get('session/event')(session, { type: 'turn/end', data: { turn, reason: { kind: 'aborted' } } });
  end(1);
  await broker.withChildLock(id, async () => {});
  broker.getState(id).lastEffectiveMessages = messages.slice();
  messages.push(userMsg('early-stop-second', 'SECOND_EARLY_STOP'));
  events.push({ type: 'turn/start', data: { turn: 2 } });
  broker.noteAdapterCall(id, { header, toolNames: [TOOL_NAME] });
  end(2);
  await broker.withChildLock(id, async () => {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'cancellations', id + '.json'), 'utf8')).cancelledInputIds, ['early-stop-first', 'early-stop-second']);
  messages.push(userMsg('late-fresh-input', 'FRESH_AFTER_SECOND_STOP'));
  end(2);
  await broker.withChildLock(id, async () => {});
  assert.equal(broker.getState(id).cancelledInputIds.has('late-fresh-input'), false, 'a duplicate end event cannot cancel later input');
});

test('Stop discovers and interrupts a newer server turn when its start response was lost', async (t) => {
  const f = fixture();
  const id = 'relay-stop-stale-turn';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  const state = broker.ensureSession(id);
  Object.assign(state, { threadId: 'bound-thread', lastTurnId: 'previous-turn', turnsOnThread: 1, loadedFromStore: true, inflightOp: { kind: 'start', messageIds: ['lost-start'] } });
  const interrupted = [];
  let status = 'inProgress';
  state.runtime = {
    dispose() {},
    controller: { threads: new Map(), fireInterruptImmediate(_threadId, turnId) { interrupted.push(turnId); } },
    client: { async call(method, params) {
      if (method === 'turn/interrupt') { interrupted.push(params.turnId); if (params.turnId === 'newer-turn') status = 'interrupted'; return {}; }
      if (method === 'thread/turns/list') return { data: [{ id: 'newer-turn', status }] };
      throw new Error('unexpected method');
    } },
  };
  await broker.abortChild(id, 'Stop after lost start response');
  assert.ok(interrupted.includes('newer-turn'), 'the server active turn is interrupted even when lastTurnId is stale');
  assert.equal(status, 'interrupted');
});

test('a timed-out Stop confirmation cannot issue another RPC after fresh work is admitted', async (t) => {
  const f = fixture();
  const id = 'relay-stop-late-confirmation';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'), { rpcTimeoutMs: 20 });
  t.after(() => broker.dispose());
  const state = broker.ensureSession(id);
  Object.assign(state, { threadId: 'bound-thread', lastTurnId: 'old-turn', turnsOnThread: 1, interruptPending: true });
  const release = deferred();
  const calls = [];
  state.runtime = { dispose() {}, controller: { threads: new Map() }, client: { call(method) { calls.push(method); return release.promise; } } };
  assert.equal((await broker.confirmInterruption(state, 'old-turn')).stopped, false);
  state.interruptPending = false;
  state.lastTurnId = 'fresh-turn';
  release.resolve({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['turn/interrupt']);
});

test('a confirmed bound Stop remains aborted after cold recovery without new input', async (t) => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-stopped-terminal-recovery';
  const header = relayHeader(id, f.cwd);
  const stateDir = path.join(f.root, 'state');
  const broker = setupBroker(f, header, stateDir);
  t.after(() => broker.dispose());
  const messages = [userMsg('terminal-stop-input', JSON.stringify({ mode: 'hold' }))];
  const running = await broker.step({ sessionId: id, messages, exec: execOf(id) });
  assert.equal((await broker.abortChild(id, 'Stop before recovery')).status, 'aborted');
  broker.dispose();
  const recovered = setupBroker(f, header, stateDir);
  t.after(() => recovered.dispose());
  const result = await recovered.step({ sessionId: id, messages, exec: execOf(id) });
  assert.equal(result.status, 'aborted');
  assert.equal(result.threadId, running.threadId);
  assert.equal(readTranscript(f).filter((entry) => entry.method === 'turn/start').length, 1);
});


test('real stdio relay workers deny command and file approvals without auxiliary services', async t => {
  const f = fixture();
  withCodexHome(t, f);
  const id = 'relay-auxiliary-free';
  const broker = setupBroker(f, relayHeader(id, f.cwd), path.join(f.root, 'state'));
  t.after(() => broker.dispose());
  const messages = [];
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval']) {
    messages.push(userMsg('approval-' + messages.length, JSON.stringify({ mode: 'approval', method, params: { command: 'npm test', fileChanges: { 'hello.txt': { kind: 'update' } } } })));
    const result = await driveUntilSettled(broker, id, messages);
    const expected = method.startsWith('item/') ? { decision: 'decline' } : { decision: { denied: { rejection: 'Denied by policy' } } };
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'approval response: ' + JSON.stringify(expected));
    assert.equal(broker.ensureRuntime(id).controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
  }
  const transcript = readTranscript(f);
  for (const m of transcript.filter(m => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) assert.equal(m.params.approvalPolicy, 'on-request');
  assert.equal(transcript.filter(m => m.result && String(m.id).startsWith('server:')).length, 4);
});
