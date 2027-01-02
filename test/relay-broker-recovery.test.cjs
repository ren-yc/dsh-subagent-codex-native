'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { RelayBroker } = require('../relay/broker.cjs');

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
