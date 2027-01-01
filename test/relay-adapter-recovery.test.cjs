'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AppServerClient, Controller, fixture } = require('./helpers.cjs');
const { RelayBroker } = require('../relay/broker.cjs');
const { RelayLlmAdapter } = require('../relay/adapter.cjs');
const toolsPlugin = require('../relay/tools.cjs');
const { MODEL, PRESET_ID, PROVIDER, SERVICE_NAME, TOOL_NAME } = require('../relay/constants.cjs');

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function historicResult(messages, value, isError = false) {
  const callId = 'historic-step-' + messages.length;
  messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: '{}' }] });
  messages.push({ role: 'tool', source: { kind: 'tool', callId }, isError,
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
}

async function recoveryFixture(t, { status = 'completed', text = 'CURRENT TURN RESULT', noText = false } = {}) {
  const f = fixture();
  const stateDir = path.join(f.root, 'relay-state');
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  t.after(() => { process.env.CODEX_HOME = oldCodexHome; });
  const header = { id: 'adapter-recovery-child', parentSession: 'adapter-recovery-lead', cwd: f.cwd,
    origin: 'subagent', delegationDepth: 1, agentPreset: PRESET_ID, isSeeded: false };
  const threadId = 'thread-recovery';
  const oldTurnId = 'turn-old';
  const turnId = 'turn-current';
  const oldText = 'STALE PREVIOUS TURN RESULT';
  const messages = [{ id: 'old-input', role: 'user', source: { kind: 'agent-message' },
    content: [{ type: 'text', text: 'already processed instruction' }] }];
  let liveSession;
  let liveAgent;
  const sessions = { get: (id) => id === header.id ? liveSession : undefined };
  const agents = { get: (id) => id === header.id ? liveAgent : undefined };
  const childCtx = { get: () => undefined };
  const replaceSession = () => {
    liveSession = { id: header.id, header: { ...header }, deriveMessages: () => messages, ownEvents: () => [] };
    liveAgent = { id: header.id, session: liveSession, ctx: childCtx };
  };
  replaceSession();
  const ctx = { get: (name) => name === 'sessions' ? sessions : name === 'agents' ? agents : undefined,
    on: () => () => {} };
  const workerEnv = f.workerEnv;
  const config = { codexBin: process.execPath, launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd], sandbox: 'workspace-write', networkAccess: true, workerEnv,
    relay: { enabled: true, stateDir, waitSliceMs: 20 } };
  const makeBroker = () => new RelayBroker({ config, baseConfig: config, ctx,
    deps: { AppServerClient, Controller } });
  const oldTurn = { id: oldTurnId, status: 'completed', items: [{ id: 'old-answer', type: 'agentMessage', text: oldText }] };
  const turn = { id: turnId, status, items: noText ? [] : [{ id: 'current-answer', type: 'agentMessage', text }] };
  if (status === 'failed') turn.error = { message: 'CURRENT TURN FAILURE' };
  fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify({ nextThread: 2, nextTurn: 3,
    threads: { [threadId]: { id: threadId, cwd: f.cwd, turns: [oldTurn, turn] } } }));
  const seedBroker = makeBroker();
  const seed = seedBroker.ensureSession(header.id);
  Object.assign(seed, { loadedFromStore: true, threadId, durableBound: true, lastTurnId: oldTurnId,
    phase: 'completed', finalText: oldText, finalTurnId: oldTurnId, turnsOnThread: 2,
    processedIds: new Set(['old-input']), processedCount: 1,
    lastResult: { status: 'completed', threadId, turnId: oldTurnId, text: oldText } });
  assert.equal(await seedBroker.store.persist(seed, { required: true }), true);
  seedBroker.dispose();
  const broker = makeBroker();
  t.after(() => broker.dispose());
  const adapter = new RelayLlmAdapter({ broker });
  const registered = new Map();
  const tools = { register: (definition) => { registered.set(definition.name, definition); return () => registered.delete(definition.name); },
    getAll: () => [...registered.values()], get: (name) => registered.get(name) };
  const pluginCtx = { tools, get: (name) => name === SERVICE_NAME ? broker : name === 'tools' ? tools : undefined,
    on: () => () => {}, effect: (fn) => { const cleanup = fn(); if (cleanup) t.after(cleanup); } };
  toolsPlugin.apply(pluginCtx);
  const definition = registered.get(TOOL_NAME);
  const request = () => ({ provider: PROVIDER, model: MODEL, sessionId: header.id,
    messages, tools: [{ name: TOOL_NAME }] });
  const stream = () => collect(adapter.stream(request()));
  const execute = async (chunks) => {
    const call = chunks.find((chunk) => chunk.type === 'block-end')?.block;
    assert.equal(call?.type, 'tool-call', 'the adapter must enter broker recovery before displaying old output');
    messages.push({ role: 'assistant', content: [call], source: { kind: 'model', provider: PROVIDER, model: MODEL } });
    const result = await definition.execute(JSON.parse(call.arguments), { agent: liveAgent });
    messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id },
      content: definition.output.render({}, result) });
    return result;
  };
  const finish = async (firstChunks) => {
    let chunks = firstChunks || await stream();
    let result;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (chunks[0]?.blockType === 'text') return { text: chunks[2].block.text, result, chunks };
      result = await execute(chunks);
      chunks = await stream();
    }
    assert.fail('adapter did not finish authoritative recovery');
  };
  const transcript = () => {
    const file = path.join(f.codexHome, 'rpc.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map(JSON.parse) : [];
  };
  const assertNoSubmissions = () => {
    const sent = transcript().filter((entry) => ['thread/start', 'turn/start', 'turn/steer'].includes(entry.method));
    assert.deepEqual(sent, [], 'recovery must not submit another thread, turn or steer');
  };
  return { f, broker, adapter, messages, stream, execute, finish, transcript, assertNoSubmissions,
    replaceSession, header, threadId, turnId, oldTurnId, oldText };
}

test('adapter cold recovery replaces historical terminal results with the latest server turn', async (t) => {
  for (const [workerStatus, relayStatus, historicStatus] of [
    ['completed', 'completed', 'failed'], ['interrupted', 'aborted', 'completed'], ['failed', 'failed', 'aborted'],
  ]) {
    await t.test(workerStatus, async (st) => {
      const f = await recoveryFixture(st, { status: workerStatus });
      historicResult(f.messages, { status: historicStatus, threadId: f.threadId, turnId: f.oldTurnId, text: 'HISTORICAL TOOL RESULT' });
      assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
      const done = await f.finish(await f.stream());
      assert.equal(done.result.status, relayStatus);
      assert.equal(done.result.turnId, f.turnId);
      assert.equal(done.text, 'CURRENT TURN RESULT');
      assert.equal(f.broker.getState(f.header.id).finalTurnId, f.turnId);
      f.assertNoSubmissions();
    });
  }
});

test('adapter cold recovery ignores historical tool errors and stale output without inputs', async (t) => {
  for (const history of ['tool-error', 'no-inputs']) {
    await t.test(history, async (st) => {
      const f = await recoveryFixture(st, { status: 'interrupted', noText: true });
      if (history === 'tool-error') historicResult(f.messages, 'HISTORICAL TOOL ERROR', true);
      else f.messages.splice(0);
      const chunks = await f.stream();
      assert.equal(chunks[0].blockType, 'tool-call');
      const done = await f.finish(chunks);
      assert.equal(done.result.status, 'aborted');
      assert.equal(done.result.turnId, f.turnId);
      assert.doesNotMatch(done.text, /STALE|HISTORICAL/);
      assert.equal(f.broker.getState(f.header.id).finalText, done.result.text);
      f.assertNoSubmissions();
    });
  }
});

test('adapter validates matching historical output with the broker before accepting it after cold start', async (t) => {
  const f = await recoveryFixture(t);
  historicResult(f.messages, { status: 'completed', threadId: f.threadId, turnId: f.turnId, text: 'CURRENT TURN RESULT' });
  const chunks = await f.stream();
  assert.equal(chunks[0].blockType, 'tool-call');
  const done = await f.finish(chunks);
  assert.equal(done.result.turnId, f.turnId);
  assert.equal(done.text, 'CURRENT TURN RESULT');
  assert.ok(f.transcript().some((entry) => entry.method === 'thread/turns/list'));
  f.assertNoSubmissions();
});

test('uncertain recovery cannot publish a summary report before verifying full server history', async (t) => {
  for (const unavailable of ['summary response', 'full request failure']) {
    await t.test(unavailable, async (st) => {
      const f = await recoveryFixture(st);
      const state = f.broker.ensureSession(f.header.id);
      await f.broker.hydrateState(state);
      state.phase = 'uncertain';
      state.lastTurnId = f.turnId;
      state.uncertainSince = Date.now() - 100;
      const since = state.uncertainSince;
      const runtime = f.broker.ensureRuntime(f.header.id);
      const call = runtime.client.call.bind(runtime.client);
      let unverified = true;
      runtime.client.call = async (method, params, ...args) => {
        if (method === 'thread/resume') {
          const response = await call(method, params, ...args);
          return { ...response, thread: { ...response.thread, status: { type: 'active' } } };
        }
        if (unverified && method === 'thread/turns/list') {
          if (unavailable === 'full request failure' && params.itemsView === 'full') throw new Error('full history timed out');
          return { data: [{ id: f.turnId, status: 'inProgress', itemsView: 'summary',
            items: [{ id: 'unverified-summary', type: 'agentMessage', text: 'UNVERIFIED SUMMARY' }] }] };
        }
        return call(method, params, ...args);
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await f.execute(await f.stream());
        assert.equal(result.status, 'uncertain');
        assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
        assert.equal(state.uncertainSince, since, 'summary reconciliation does not restart the history budget');
        assert.equal(state.finalText, f.oldText, 'an unverified summary never replaces the worker output');
      }
      unverified = false;
      const done = await f.finish(await f.stream());
      assert.equal(done.result.turnId, f.turnId);
      assert.equal(done.text, 'CURRENT TURN RESULT');
      assert.equal(state.uncertainSince, 0);
      f.assertNoSubmissions();
    });
  }
});

test('adapter terminates current recovery budget failures without certifying unverified worker output', async (t) => {
  for (const budget of ['history', 'inflight', 'policy stop']) {
    await t.test(budget, async (st) => {
      const f = await recoveryFixture(st);
      const state = f.broker.ensureSession(f.header.id);
      await f.broker.hydrateState(state);
      state.uncertainSince = Date.now() - f.broker.uncertainBudgetMs - 1000;
      if (budget === 'inflight') {
        state.phase = 'uncertain';
        state.inflightOp = { kind: 'start', clientId: 'unconfirmed-start', messageIds: ['old-input'], text: 'already processed instruction' };
      } else if (budget === 'policy stop') {
        state.policyStopPending = true;
        state.interruptPending = true;
      }
      const runtime = f.broker.ensureRuntime(f.header.id);
      const call = runtime.client.call.bind(runtime.client);
      runtime.client.call = (method, params, ...args) => {
        if (method === 'thread/turns/list') {
          if (params.itemsView === 'full') return Promise.reject(new Error('full history timed out'));
          return Promise.resolve({ data: [{ id: f.turnId, status: 'completed' }] });
        }
        return call(method, params, ...args);
      };
      const result = await f.execute(await f.stream());
      assert.equal(result.status, 'failed');
      assert.match(result.text, /budget/);
      assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
      assert.equal(state.finalText, f.oldText);
      await assert.rejects(() => f.stream(), /relay step failed: .*budget/);
      if (budget === 'inflight') assert.equal(state.inflightOp.clientId, 'unconfirmed-start');
      f.assertNoSubmissions();
    });
  }
});

test('adapter requires broker recovery after the live Session object is replaced', async (t) => {
  const f = await recoveryFixture(t);
  const first = await f.finish();
  assert.equal(first.text, 'CURRENT TURN RESULT');
  const priorQueries = f.transcript().filter((entry) => entry.method === 'thread/turns/list').length;
  f.replaceSession();
  assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
  const done = await f.finish(await f.stream());
  assert.equal(done.text, first.text);
  assert.equal(done.result.turnId, f.turnId);
  assert.ok(f.transcript().filter((entry) => entry.method === 'thread/turns/list').length > priorQueries);
  f.assertNoSubmissions();
});

test('adapter requires broker recovery after its worker and controller are rebuilt', async (t) => {
  const f = await recoveryFixture(t, { status: 'failed' });
  await f.finish();
  f.broker.releaseRuntimeOnly(f.header.id);
  assert.equal(f.broker.getState(f.header.id).runtime, null);
  assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
  const done = await f.finish(await f.stream());
  assert.equal(done.result.status, 'failed');
  assert.equal(done.result.turnId, f.turnId);
  assert.equal(done.text, 'CURRENT TURN RESULT');
  f.assertNoSubmissions();
});

test('adapter only accepts historical result fields matching broker authority and never records display text as worker output', async (t) => {
  const f = await recoveryFixture(t);
  await f.finish();
  f.broker.recordFinal = () => { assert.fail('adapter display text must not be recorded as Codex output'); };
  const authoritative = f.broker.adapterSnapshot(f.header.id);
  for (const [key, value] of [['threadId', 'wrong-thread'], ['turnId', 'wrong-turn'], ['status', 'failed'], ['text', 'DISPLAY ONLY']]) {
    historicResult(f.messages, { ...authoritative, [key]: value });
    const chunks = await f.stream();
    assert.equal(chunks[0].blockType, 'tool-call', key + ' mismatch must recover');
    assert.equal(f.broker.getState(f.header.id).finalText, 'CURRENT TURN RESULT');
    const done = await f.finish(chunks);
    assert.equal(done.text, 'CURRENT TURN RESULT');
  }
  historicResult(f.messages, 'DISPLAY ERROR ONLY', true);
  const done = await f.finish(await f.stream());
  assert.equal(done.text, 'CURRENT TURN RESULT');
  assert.equal(f.broker.getState(f.header.id).finalText, 'CURRENT TURN RESULT');
  f.assertNoSubmissions();
});

test('adapter surfaces a failed current recovery step without repeating it or changing worker output', async (t) => {
  const f = await recoveryFixture(t);
  historicResult(f.messages, 'HISTORICAL TOOL ERROR', true);
  const chunks = await f.stream();
  const call = chunks[2].block;
  assert.equal(call.type, 'tool-call');
  f.broker.step = async () => { throw new Error('CURRENT RECOVERY FAILURE'); };
  await assert.rejects(() => f.execute(chunks), /CURRENT RECOVERY FAILURE/);
  f.messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id }, isError: true,
    content: [{ type: 'text', text: 'CURRENT RECOVERY FAILURE' }] });
  await assert.rejects(() => f.stream(), /relay step failed: CURRENT RECOVERY FAILURE/);
  assert.equal(f.broker.getState(f.header.id).finalText, f.oldText);
  assert.equal(f.broker.adapterSnapshot(f.header.id), undefined);
  f.assertNoSubmissions();
});

test('adapter does not treat a recovery error from a replaced Session as its current failed call', async (t) => {
  const f = await recoveryFixture(t);
  const chunks = await f.stream();
  const call = chunks[2].block;
  f.messages.push({ role: 'assistant', content: [call] });
  f.messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id }, isError: true,
    content: [{ type: 'text', text: 'ERROR FROM PREVIOUS SESSION OBJECT' }] });
  f.replaceSession();
  const recovered = await f.finish(await f.stream());
  assert.equal(recovered.text, 'CURRENT TURN RESULT');
  f.assertNoSubmissions();
});

test('adapter recovers an old tool error again when the worker was released after its call', async (t) => {
  const f = await recoveryFixture(t);
  await f.finish();
  historicResult(f.messages, 'HISTORICAL TOOL ERROR', true);
  const chunks = await f.stream();
  const call = chunks[2].block;
  f.messages.push({ role: 'assistant', content: [call] });
  f.messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id }, isError: true,
    content: [{ type: 'text', text: 'ERROR FROM PREVIOUS WORKER' }] });
  f.broker.releaseRuntimeOnly(f.header.id);
  const done = await f.finish(await f.stream());
  assert.equal(done.text, 'CURRENT TURN RESULT');
  f.assertNoSubmissions();
});

test('adapter surfaces a real app-server launch failure from the current recovery call without relaunching', async (t) => {
  for (const rebuild of [false, true]) {
    const f = await recoveryFixture(t);
    if (rebuild) { await f.finish(); f.broker.releaseRuntimeOnly(f.header.id); }
    const runtime = f.broker.ensureRuntime(f.header.id);
    let launches = 0;
    runtime.client.spawnImpl = () => {
      launches += 1;
      const proc = new EventEmitter();
      proc.stdin = new EventEmitter();
      proc.stdin.writable = true;
      proc.stdin.write = () => true;
      proc.stdout = new EventEmitter();
      proc.stdout.setEncoding = () => {};
      proc.exitCode = null;
      proc.kill = () => {};
      queueMicrotask(() => proc.emit('error', new Error('synthetic app-server launch failure')));
      return proc;
    };
    historicResult(f.messages, 'old failure', true);
    const chunks = await f.stream();
    const call = chunks[2].block;
    await assert.rejects(() => f.execute(chunks), /synthetic app-server launch failure/);
    f.messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id }, isError: true,
      content: [{ type: 'text', text: 'synthetic app-server launch failure' }] });
    await assert.rejects(f.stream, /relay step failed: synthetic app-server launch failure/);
    assert.equal(launches, 1);
    f.assertNoSubmissions();
  }
});
