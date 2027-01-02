'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayBroker } = require('../relay/broker.cjs');
const { AppServerClient, Controller, fixture, relayHeader, userMsg } = require('./helpers.cjs');

function startFixture(t) {
  // Use a realpath-normalized workspace so Windows 8.3 short temp paths in CI
  // still match the configured workspace root.
  const cwd = fixture().cwd;
  const header = relayHeader('cancel-start-child', cwd);
  const messages = [userMsg('stopped-input', 'cancel this instruction')];
  const session = { id: header.id, header, deriveMessages: () => messages };
  const agent = { id: header.id, session, ctx: { get() {} } };
  const config = { workspaceRoots: [cwd], sandbox: 'workspace-write', relay: {} };
  const broker = new RelayBroker({ config, ctx: { get(name) {
    if (name === 'sessions') return { get: () => session };
    if (name === 'agents') return { get: () => agent };
  } }, deps: { processIdentity: {
    async captureProcessIdentity(pid) { return { pid, platform: 'linux', startTime: '456' }; },
    async inspectProcessIdentity() { return 'alive'; },
  } } });
  const snapshots = [];
  broker.store.persist = async (state) => { snapshots.push(broker.serializableState(state)); };
  broker.store.persistCancelledInputs = async () => true;
  broker.store.captureDurableGuard = () => () => {};
  const calls = [];
  const turns = [];
  const client = {
    generation: 1, proc: { pid: 123, exitCode: null, signalCode: null },
    onEvent() { return () => {}; },
    async ensureStarted() {},
    call: AppServerClient.prototype.call,
    async rawRequest(method, params) {
      calls.push({ method, params });
      if (method === 'thread/turns/list') return { data: turns, itemsView: 'full' };
      if (method === 'turn/interrupt') return {};
      assert.equal(method, 'turn/start');
      const turn = { id: 'fresh-turn', status: 'completed', items: [
        { id: 'user-item', type: 'userMessage', clientId: params.clientUserMessageId },
        { id: 'answer-item', type: 'agentMessage', text: 'fresh answer' },
      ] };
      turns.unshift(turn);
      controller.onEvent({ method: 'turn/started', params: { threadId: params.threadId, turn } });
      controller.recordItems(params.threadId, turn.id, turn.items, 'completed');
      controller.onEvent({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
      return { turn };
    },
  };
  const controller = new Controller({ config, client });
  const state = broker.ensureSession(header.id);
  Object.assign(state, { threadId: 'bound-thread', loadedFromStore: true, durableBound: true,
    runtime: { client, controller, dispose() { controller.dispose(); client.proc.exitCode = 0; } } });
  Object.assign(controller.ensureState(state.threadId, true), { cwd, cwdKnown: true, loaded: true, loadedGen: 1 });
  t.after(() => broker.dispose());
  const step = () => broker.step({ sessionId: header.id, messages, exec: { agent } });
  return { broker, state, messages, client, controller, calls, snapshots, step };
}

test('Stop before the start send guard clears intent and permits only fresh input on the same thread', async (t) => {
  for (const pauseAt of ['active-turn lookup', 'client startup', 'after send guard']) {
    await t.test(pauseAt, async (st) => {
      const { broker, state, messages, client, controller, calls, snapshots, step } = startFixture(st);
      let entered, release;
      const paused = new Promise((resolve) => { entered = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      st.after(release);
      let startError;
      const start = controller.startTurnForThread.bind(controller);
      controller.startTurnForThread = async (...args) => {
        if (pauseAt === 'active-turn lookup') controller.threads.get(state.threadId).status = 'inProgress';
        try { return await start(...args); }
        catch (err) { startError = err; throw err; }
      };
      if (pauseAt === 'active-turn lookup') {
        const latest = controller.getServerLatestTurn.bind(controller);
        controller.getServerLatestTurn = async (...args) => {
          controller.getServerLatestTurn = latest;
          entered();
          await gate;
          return latest(...args);
        };
      } else {
        const call = client.call;
        client.call = function(method, ...args) {
          if (method === 'turn/start') {
            client.call = call;
            const hook = pauseAt === 'client startup' ? 'ensureStarted' : 'rawRequest';
            const request = client[hook].bind(client);
            client[hook] = async (...args) => {
              client[hook] = request;
              entered();
              await gate;
              if (pauseAt === 'after send guard') throw state.turnAbortCtrl.signal.reason;
              return request(...args);
            };
          }
          return call.call(this, method, ...args);
        };
      }
      const running = step();
      await paused;
      const op = state.inflightOp;
      assert.equal(op.kind, 'start');
      const stopping = broker.abortChild(state.sessionId, 'Stop during turn start');
      release();
      const result = await running;
      const stopped = await stopping;
      controller.startTurnForThread = start;
      if (pauseAt === 'after send guard') {
        assert.equal(result.status, 'uncertain');
        assert.equal(state.inflightOp, op, 'a possibly sent start remains recorded');
        assert.equal(state.inflightTransport.proc, client.proc);
        assert.equal(state.cancelledInputIds.has('stopped-input'), true);
        assert.equal(state.processedIds.has('stopped-input'), true);
        messages.push(userMsg('fresh-input', 'fresh instruction'));
        assert.equal((await step()).status, 'uncertain', 'live transport still blocks a replacement start');
        return;
      }
      assert.equal(startError?.turnRpcSent, pauseAt === 'client startup' ? true : undefined);
      assert.equal(result.status, 'aborted');
      assert.equal(stopped.status, 'aborted');
      assert.equal(state.inflightOp, undefined);
      assert.equal(state.inflightTransport, undefined);
      assert.equal(state.startAdmission, undefined);
      assert.equal(state.interruptPending, false);
      assert.equal(snapshots.at(-1).inflightOp, undefined, 'Stop persists the cleared intent');
      assert.deepEqual([...state.cancelledInputIds], ['stopped-input']);
      assert.equal(state.processedIds.has('stopped-input'), true);
      assert.equal(calls.filter((call) => call.method === 'turn/start').length, 0);
      assert.equal((await step()).status, 'aborted', 'polling cannot revive the cancelled input');
      messages.push(userMsg('fresh-input', 'fresh instruction'));
      const continued = await step();
      assert.equal(continued.status, 'completed');
      assert.equal(continued.threadId, 'bound-thread');
      assert.equal(continued.text, 'fresh answer');
      assert.deepEqual(calls.filter((call) => call.method === 'turn/start').map((call) => call.params.input[0].text), ['fresh instruction']);
      assert.equal(state.cancelledInputIds.size, 0);
      assert.equal(state.processedIds.has('stopped-input'), true);
      assert.equal(state.processedIds.has('fresh-input'), true);
      assert.equal(state.inflightOp, undefined);
      assert.equal((await step()).status, 'completed');
      assert.equal(calls.filter((call) => call.method === 'turn/start').length, 1);
    });
  }
});

test('Stop inside a rejecting send guard does not admit the start', async (t) => {
  const { broker, state, messages, calls, step } = startFixture(t);
  let stopping;
  broker.store.captureDurableGuard = () => () => {
    stopping = broker.abortChild(state.sessionId, 'Stop before send guard completes');
    throw new Error('submission durability guard rejected');
  };
  assert.equal((await step()).status, 'aborted');
  assert.equal((await stopping).status, 'aborted');
  assert.equal(state.inflightOp, undefined);
  assert.equal(state.inflightTransport, undefined);
  assert.equal(state.cancelledInputIds.has('stopped-input'), true);
  assert.equal(calls.filter((call) => call.method === 'turn/start').length, 0);
  broker.store.captureDurableGuard = () => () => {};
  messages.push(userMsg('fresh-input', 'fresh instruction'));
  assert.equal((await step()).status, 'completed');
  assert.deepEqual(calls.filter((call) => call.method === 'turn/start').map((call) => call.params.input[0].text), ['fresh instruction']);
});

function recoveryFixture(t) {
  const control = { inspection: 'gone', historyAvailable: false, turns: [] };
  const probes = [];
  const calls = [];
  const broker = new RelayBroker({ config: { relay: {} }, deps: { processIdentity: {
    async inspectProcessIdentity(identity) {
      probes.push({ ...identity });
      if (control.inspection instanceof Error) throw control.inspection;
      return control.inspection;
    },
  } } });
  t.after(() => broker.dispose());
  broker.resumeBoundThread = async () => {};
  broker.store.persist = async () => {};
  const runtime = {
    client: { async call(method, params) {
      calls.push({ method, params });
      assert.equal(method, 'thread/turns/list', 'reconciliation never resends the pending input');
      if (!control.historyAvailable) throw new Error('history temporarily unavailable');
      return { data: control.turns, itemsView: 'full' };
    } },
    controller: {
      async ensureLoaded() {},
      async getServerLatestTurn() {
        if (!control.historyAvailable) throw new Error('latest turn temporarily unavailable');
        return control.turns[0] || null;
      },
      report() { return { status: 'completed', latest_message: 'confirmed answer' }; },
    },
  };
  return { broker, control, probes, calls, runtime };
}

function pendingStart(broker, sessionId = 'recovery-child') {
  const state = broker.ensureSession(sessionId);
  state.threadId = 'bound-thread';
  state.phase = 'uncertain';
  state.inflightOp = { kind: 'start', clientId: 'pending-client', messageIds: ['pending-input'],
    expectedPrevTurnId: null, startedAt: 1,
    serverProcess: { pid: 123, platform: 'linux', startTime: '456' } };
  state.processedIds.add('pending-input');
  return state;
}

test('cold start reconciliation retains gone proof through unavailable history and inconclusive probes', async (t) => {
  for (const inspection of ['unknown', new Error('process probe permission denied')]) {
    await t.test(inspection instanceof Error ? 'probe error' : inspection, async (st) => {
      const { broker, control, probes, calls, runtime } = recoveryFixture(st);
      const state = pendingStart(broker);
      const op = state.inflightOp;
      const messages = [{ id: 'pending-input', role: 'user', source: { kind: 'agent-message' },
        content: [{ type: 'text', text: 'pending instruction' }] }];
      await broker.reconcilePendingState(state, runtime, __dirname, null);
      assert.equal(state.inflightOp, op);
      assert.equal(state.phase, 'uncertain');
      assert.equal(broker.pendingInputs(state, messages).pending.length, 0);
      control.inspection = inspection;
      control.historyAvailable = true;
      await broker.reconcilePendingState(state, runtime, __dirname, null);
      assert.equal(state.inflightOp, undefined);
      assert.equal(state.phase, 'idle');
      assert.equal(state.processedIds.has('pending-input'), false);
      assert.deepEqual(broker.pendingInputs(state, messages).pending.map((input) => input.id), ['pending-input']);
      assert.deepEqual(probes, [op.serverProcess, op.serverProcess]);
      assert.equal(calls.filter((call) => call.method === 'turn/start').length, 0);
    });
  }
});

test('gone proof cannot release a cleared or replaced pending start', async (t) => {
  const replacements = {
    cleared(broker, state) {
      const op = state.inflightOp;
      broker.clearInflightOp(state);
      state.inflightOp = op;
    },
    overwritten(broker, state) { broker.setInflightOp(state, { ...state.inflightOp }); },
    async hydrated(broker, state) {
      broker.store.loadForSession = async () => ({ threadId: state.threadId,
        inflightOp: { ...state.inflightOp }, processedIds: ['pending-input'] });
      state.reloadAfterHandoff = true;
      await broker.hydrateState(state);
    },
    client(broker, state) { state.inflightOp = { ...state.inflightOp, clientId: 'replacement-client' }; },
    messages(broker, state) { state.inflightOp = { ...state.inflightOp, messageIds: ['replacement-input'] }; },
    process(broker, state) {
      state.inflightOp = { ...state.inflightOp, serverProcess: { ...state.inflightOp.serverProcess, startTime: '789' } };
    },
    operation(broker, state) { state.inflightOp = { ...state.inflightOp, startedAt: 2 }; },
    legacy(broker, state) { state.inflightOp = { ...state.inflightOp, serverProcess: undefined }; },
    session(broker, state) {
      const other = pendingStart(broker, 'other-child');
      other.inflightOp = state.inflightOp;
      return other;
    },
  };
  for (const [name, replace] of Object.entries(replacements)) {
    await t.test(name, async (st) => {
      const { broker, control, runtime } = recoveryFixture(st);
      let state = pendingStart(broker);
      await broker.reconcilePendingState(state, runtime, __dirname, null);
      state = await replace(broker, state) || state;
      const replacement = state.inflightOp;
      broker.markIdsProcessed(state, replacement.messageIds);
      control.inspection = 'unknown';
      control.historyAvailable = true;
      await broker.reconcilePendingState(state, runtime, __dirname, null);
      assert.equal(state.inflightOp, replacement);
      assert.equal(state.phase, 'uncertain');
      for (const id of replacement.messageIds) assert.equal(state.processedIds.has(id), true);
    });
  }
});

test('positive alive process evidence still blocks negative history after a gone probe', async (t) => {
  const { broker, control, runtime } = recoveryFixture(t);
  const state = pendingStart(broker);
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  control.inspection = 'alive';
  control.historyAvailable = true;
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  assert.ok(state.inflightOp);
  assert.equal(state.phase, 'uncertain');
  assert.equal(state.processedIds.has('pending-input'), true);
  control.inspection = 'unknown';
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  assert.equal(state.inflightOp, undefined, 'the live result does not erase previously observed exit proof');
});

test('retained gone proof never overrides exact client delivery in history', async (t) => {
  const { broker, control, calls, runtime } = recoveryFixture(t);
  const state = pendingStart(broker);
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  control.inspection = 'unknown';
  control.historyAvailable = true;
  control.turns = [{ id: 'accepted-turn', status: 'completed',
    items: [{ id: 'user-item', type: 'userMessage', clientId: state.inflightOp.clientId }] }];
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  assert.equal(state.inflightOp, undefined);
  assert.equal(state.phase, 'completed');
  assert.equal(state.lastTurnId, 'accepted-turn');
  assert.equal(state.processedIds.has('pending-input'), true);
  assert.equal(calls.filter((call) => call.method === 'turn/start').length, 0);
});

test('discarding a broker lifecycle drops retained gone proof', async (t) => {
  for (const action of ['suspend', 'dispose']) {
    await t.test(action, async (st) => {
      const { broker, runtime } = recoveryFixture(st);
      const state = pendingStart(broker);
      await broker.reconcilePendingState(state, runtime, __dirname, null);
      assert.ok(state.inflightProcessExit);
      broker[action]();
      assert.equal(state.inflightProcessExit, undefined);
    });
  }
});

test('a late gone probe cannot certify a replacement operation', async (t) => {
  const { broker, control, runtime } = recoveryFixture(t);
  const state = pendingStart(broker);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  broker.processIdentity.inspectProcessIdentity = () => pending;
  const inspection = broker.serverProcessMayStillReceive(state);
  broker.setInflightOp(state, { ...state.inflightOp });
  release('gone');
  assert.equal(await inspection, true);
  broker.processIdentity.inspectProcessIdentity = async () => 'unknown';
  control.historyAvailable = true;
  await broker.reconcilePendingState(state, runtime, __dirname, null);
  assert.ok(state.inflightOp);
  assert.equal(state.phase, 'uncertain');
  assert.equal(state.processedIds.has('pending-input'), true);
});
