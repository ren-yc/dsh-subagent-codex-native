'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { fixture, until, relayHeader, relayConfig, relayBroker, readTranscript } = require('./helpers.cjs');
const { sessionPersistenceFixture } = require('./session-persistence.cjs');

function setup(t, { policy = true, sessionOnly = false } = {}) {
  const f = fixture();
  const a = path.join(f.cwd, 'first');
  const b = path.join(f.cwd, 'second');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const header = relayHeader('policy-child', f.cwd, { parentSession: 'lead', version: 4, createdAt: 1 });
  const persistence = sessionPersistenceFixture(header);
  const session = persistence.session;
  const current = { cwd: a, mode: 'workspace-write', throws: false };
  const sandbox = { resolve({ session: observed }) {
    assert.equal(observed, session);
    if (current.throws) throw new Error('policy resolution unavailable');
    return { mode: current.mode, workspaceRoot: current.cwd };
  } };
  const services = { sessionPersistence: persistence.backend, sandboxPolicy: policy ? sandbox : undefined, workingDirectory: {
    get: () => current.cwd, host: () => current.host,
  } };
  const agent = { id: header.id, session, ctx: { get: (name) => services[name] } };
  const config = relayConfig(f, { stateDir: sessionOnly ? undefined : path.join(f.root, 'state'), waitSliceMs: 40 });
  const broker = relayBroker(config, { recordApi: persistence.recordApi, ctx: {
    get: (name) => name === 'sessions' ? { get: () => session } : name === 'agents' ? { get: () => agent } : undefined,
    on: () => () => {},
  } });
  t.after(() => broker.dispose());
  const messages = [];
  const step = () => broker.step({ sessionId: header.id, messages, exec: { agent } });
  const send = (text) => messages.push({ id: `message-${messages.length}`, role: 'user', content: [{ type: 'text', text }] });
  const transcript = () => readTranscript(f);
  const settle = async () => { for (let i = 0; i < 40; i++) { const r = await step(); if (!['running', 'uncertain'].includes(r.status)) return r; } throw new Error('policy child did not settle'); };
  return { ...f, a, b, current, services, agent, broker, messages, step, send, transcript, settle };
}

test('relay uses the live child workspace and ignores the broader immutable header and Host policy', async (t) => {
  const h = setup(t);
  h.send('current workspace');
  const r = await h.settle();
  assert.equal(r.status, 'completed');
  const start = h.transcript().find((m) => m.method === 'turn/start');
  assert.equal(start.params.cwd, h.a);
  assert.deepEqual(start.params.sandboxPolicy.writableRoots, [h.a]);
  assert.deepEqual(h.broker.getState(h.agent.id).runtime.controller.config.workspaceRoots, [h.a]);
});

test('relay follows a moved workspace on the same thread after confirming the old turn stopped', async (t) => {
  const h = setup(t);
  h.send('{"mode":"hold"}');
  const first = await h.step();
  assert.equal(first.status, 'running');
  const runtime = h.broker.getState(h.agent.id).runtime;
  const call = runtime.client.call.bind(runtime.client);
  const transitions = [];
  runtime.client.call = async (method, params, ...args) => {
    if (method === 'turn/start') {
      // Reject before the shared mock can automatically stop the old turn.
      assert.ok(transitions.includes('confirmed'), 'the old turn must be confirmed stopped before replacement');
      transitions.push('start');
    }
    const result = await call(method, params, ...args);
    if (method === 'thread/turns/list' && params.threadId === first.threadId
      && result.data?.some((turn) => turn.id === first.turnId && turn.status === 'interrupted')) {
      transitions.push('confirmed');
    }
    return result;
  };
  h.current.cwd = h.b;
  h.send('new directory task');
  const second = await h.settle();
  assert.equal(second.threadId, first.threadId);
  const calls = h.transcript();
  const starts = calls.filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.cwd, h.b);
  assert.deepEqual(starts[1].params.sandboxPolicy.writableRoots, [h.b]);
  assert.equal(starts[1].params.input[0].text, 'new directory task');
  assert.equal(calls.filter((m) => m.method === 'thread/start').length, 1);
  assert.equal(calls.filter((m) => m.method === 'turn/steer').length, 0);
  const interruptIndex = calls.findIndex((m) => m.method === 'turn/interrupt');
  assert.ok(interruptIndex >= 0, 'the old turn must receive an interrupt');
  assert.deepEqual(calls[interruptIndex].params, { threadId: first.threadId, turnId: first.turnId });
  assert.ok(interruptIndex < calls.indexOf(starts[1]), 'interrupt must precede replacement start');
  const confirmationIndex = calls.findIndex((m, index) => index > interruptIndex
    && m.method === 'thread/turns/list' && m.params.threadId === first.threadId);
  assert.ok(confirmationIndex > interruptIndex, 'server state must be read after interruption');
  assert.ok(confirmationIndex < calls.indexOf(starts[1]), 'stop confirmation must precede replacement start');
  assert.ok(transitions.indexOf('confirmed') >= 0);
  assert.ok(transitions.indexOf('confirmed') < transitions.indexOf('start'));
  assert.equal(h.broker.getState(h.agent.id).cancelledInputIds.size, 0);
});

test('policy replacement waits for server stop confirmation after an interrupt acknowledgement', async (t) => {
  const h = setup(t);
  h.send('{"mode":"hold"}');
  const first = await h.step();
  assert.equal(first.status, 'running');
  const state = h.broker.getState(h.agent.id);
  const runtime = state.runtime;
  const call = runtime.client.call.bind(runtime.client);
  const immediate = runtime.controller.fireInterruptImmediate;
  const interrupts = [];
  runtime.controller.fireInterruptImmediate = () => {};
  runtime.client.call = async (method, params, ...args) => {
    if (method === 'turn/interrupt') {
      interrupts.push(params);
      return {};
    }
    return call(method, params, ...args);
  };
  h.current.cwd = h.b;
  h.send('new directory task after confirmed stop');
  assert.equal((await h.step()).status, 'uncertain');
  assert.ok(interrupts.length > 0);
  for (const params of interrupts) assert.deepEqual(params, { threadId: first.threadId, turnId: first.turnId });
  const latest = await call('thread/turns/list', { threadId: first.threadId, limit: 1, itemsView: 'full' });
  assert.equal(latest.data[0].id, first.turnId);
  assert.equal(latest.data[0].status, 'inProgress');
  assert.equal(state.policyStopPending, true);
  assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(state.cancelledInputIds.size, 0);
  runtime.client.call = call;
  runtime.controller.fireInterruptImmediate = immediate;
  const second = await h.settle();
  assert.equal(second.status, 'completed');
  assert.equal(second.threadId, first.threadId);
  const starts = h.transcript().filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.input[0].text, 'new directory task after confirmed stop');
});

test('policy interruption without new input does not replay old work or create cancellation tombstones', async (t) => {
  const h = setup(t);
  h.send('{"mode":"hold"}');
  await h.step();
  h.current.mode = 'read-only';
  const result = await h.step();
  assert.equal(result.status, 'aborted');
  assert.match(result.text, /policy changed/);
  assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 1);
  assert.equal(h.broker.getState(h.agent.id).cancelledInputIds.size, 0);
});

test('policy resolution errors and loss of a previously used child service fail before new requests', async (t) => {
  const h = setup(t);
  h.send('first');
  await h.settle();
  const count = () => h.transcript().filter((m) => ['turn/start', 'turn/steer'].includes(m.method)).length;
  h.send('held');
  h.current.throws = true;
  await assert.rejects(h.step, /policy resolution unavailable/);
  assert.equal(count(), 1);
  h.current.throws = false;
  h.services.sandboxPolicy = undefined;
  await assert.rejects(h.step, /previously active sandboxPolicy/);
  assert.equal(count(), 1);
});

test('an initially absent policy service uses the plugin ceiling in the actual child domain', async (t) => {
  const h = setup(t, { policy: false });
  h.send('compatibility');
  assert.equal((await h.settle()).status, 'completed');
  assert.deepEqual(h.transcript().find((m) => m.method === 'turn/start').params.sandboxPolicy.writableRoots, [h.a]);
});

test('policy changes across persistence and app-server initialization cannot send an obsolete start', async (t) => {
  for (const point of ['persistence', 'initialize']) {
    const h = setup(t);
    h.send('must stay pending');
    if (point === 'persistence') {
      const persist = h.broker.persistDurable.bind(h.broker);
      h.broker.persistDurable = async (state, options) => {
        await persist(state, options);
        if (state.inflightOp) h.current.cwd = h.b;
      };
    } else {
      const runtime = h.broker.ensureRuntime(h.agent.id);
      const ensure = runtime.client.ensureStarted.bind(runtime.client);
      runtime.client.ensureStarted = async () => { await ensure(); h.current.cwd = h.b; };
    }
    await assert.rejects(h.step, /policy changed|previous policy turn/);
    assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 0);
    assert.equal(h.broker.getState(h.agent.id).cancelledInputIds.size, 0);
    h.broker.dispose();
  }
});

test('an old resume cwd never replaces the current child directory', async (t) => {
  const h = setup(t);
  h.send('first');
  const first = await h.settle();
  h.broker.releaseRuntimeOnly(h.agent.id);
  h.current.cwd = h.b;
  h.send('after resume');
  const next = await h.settle();
  assert.equal(next.threadId, first.threadId);
  const starts = h.transcript().filter((m) => m.method === 'turn/start');
  assert.equal(starts.at(-1).params.cwd, h.b);
});

test('thread creation and resume derive their actual payload from the same current policy', async (t) => {
  for (const change of ['cwd', 'mode']) {
    const h = setup(t);
    const find = h.broker.findActiveTurnId.bind(h.broker);
    h.broker.findActiveTurnId = async (...args) => {
      const result = await find(...args);
      if (change === 'cwd') h.current.cwd = h.b;
      else h.current.mode = 'read-only';
      return result;
    };
    h.send('create with current policy');
    await h.settle();
    const created = h.transcript().find((m) => m.method === 'thread/start').params;
    assert.equal(created.cwd, h.current.cwd);
    assert.equal(created.sandbox, h.current.mode);
    h.broker.releaseRuntimeOnly(h.agent.id);
    h.current.cwd = change === 'cwd' ? h.a : h.b;
    h.current.mode = 'workspace-write';
    const state = h.broker.getState(h.agent.id);
    const runtime = h.broker.ensureRuntime(h.agent.id);
    await h.broker.resumeBoundThread(state, runtime, created.cwd);
    const resumed = h.transcript().filter((m) => m.method === 'thread/resume').at(-1).params;
    assert.equal(resumed.cwd, h.current.cwd);
    assert.equal(resumed.sandbox, h.current.mode);
  }
});

test('thread request guards reject stale cwd and sandbox payloads before writing an RPC', async (t) => {
  for (const method of ['thread/start', 'thread/resume']) {
    for (const field of ['cwd', 'sandbox']) {
      const h = setup(t);
      if (method === 'thread/resume') {
        h.send('persisted thread');
        await h.settle();
        h.broker.releaseRuntimeOnly(h.agent.id);
      }
      const runtime = h.broker.ensureRuntime(h.agent.id);
      const call = runtime.client.call.bind(runtime.client);
      runtime.client.call = (name, params, ...args) => {
        if (name === method) params[field] = field === 'cwd' ? h.b : 'read-only';
        return call(name, params, ...args);
      };
      if (method === 'thread/start') {
        h.send('reject obsolete creation');
        await assert.rejects(h.step, /thread request differs/);
      } else {
        const state = h.broker.getState(h.agent.id);
        await assert.rejects(() => h.broker.resumeBoundThread(state, runtime, h.a), /thread request differs/);
        const options = runtime.relayResumeOptions();
        await assert.rejects(() => runtime.controller.ensureLoaded(state.threadId, options), /thread request differs/);
      }
      assert.equal(h.transcript().filter((m) => m.method === method).length, 0);
    }
  }
});

test('policy changes after active-turn discovery use the new cwd and mode in the actual start payload', async (t) => {
  for (const change of ['cwd', 'mode']) {
    const h = setup(t);
    h.send('first completed task');
    await h.settle();
    const find = h.broker.findActiveTurnId.bind(h.broker);
    h.broker.findActiveTurnId = async (...args) => {
      const result = await find(...args);
      if (change === 'cwd') h.current.cwd = h.b;
      else h.current.mode = 'read-only';
      return result;
    };
    h.send('task after policy update');
    await h.settle();
    const actual = h.transcript().filter((m) => m.method === 'turn/start').at(-1).params;
    if (change === 'cwd') {
      assert.equal(actual.cwd, h.b);
      assert.deepEqual(actual.sandboxPolicy.writableRoots, [h.b]);
    } else {
      assert.equal(actual.sandboxPolicy.type, 'readOnly');
    }
  }
});

test('remote host selection keeps the proven local directory and rejects an unavailable local path', async (t) => {
  const h = setup(t);
  h.current.host = { id: 'remote', cwd: '/remote/only/project' };
  h.send('local worker');
  assert.equal((await h.settle()).status, 'completed');
  assert.equal(h.transcript().find((m) => m.method === 'turn/start').params.cwd, h.a);
  h.current.cwd = path.join(h.root, 'missing-local-directory');
  h.send('blocked');
  await assert.rejects(h.step, /could not be resolved/);
});

test('an early approval for the notified in-flight start reaches the healthy reviewer exactly once', async (t) => {
  const h = setup(t);
  const runtime = h.broker.ensureRuntime(h.agent.id);
  let calls = 0;
  runtime.controller.setAuxReviewer({ async review(request) {
    calls += 1;
    const state = h.broker.getState(h.agent.id);
    assert.equal(state.activeTurnId, null);
    assert.equal(state.lastTurnId, null);
    assert.equal(state.inflightOp.kind, 'start');
    assert.equal(request.taskGoal, h.messages.at(-1).content[0].text);
    return { allow: true, reason: 'healthy early review' };
  } });
  h.send(JSON.stringify({ mode: 'approval', early: true, params: { command: 'npm test', cwd: h.a } }));
  const result = await h.settle();
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'approval response: {"decision":"accept"}');
  assert.equal(calls, 1);
  assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 1);
  assert.deepEqual(h.transcript().filter((m) => String(m.id).startsWith('server:')).map((m) => m.result), [{ decision: 'accept' }]);
});

test('early foreign-thread and stale-turn approvals never reach a healthy reviewer', async (t) => {
  for (const params of [{ turnId: 'foreign-turn' }, { threadId: 'foreign-thread' }, { turnId: 'turn-1' }]) {
    const h = setup(t);
    h.send('seed previous turn');
    await h.settle();
    const runtime = h.broker.getState(h.agent.id).runtime;
    let calls = 0;
    runtime.controller.setAuxReviewer({ async review() { calls += 1; return { allow: true }; } });
    h.send(JSON.stringify({ mode: 'approval', early: true, params }));
    const result = await h.settle();
    assert.equal(result.text, 'approval response: {"decision":"decline"}');
    assert.equal(calls, 0);
  }
});

test('relay auxiliary review is revoked across a live policy change and a late allow cannot escape', async (t) => {
  const h = setup(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const reviews = [];
  const runtime = h.broker.ensureRuntime(h.agent.id);
  runtime.controller.setAuxReviewer({ review: async (request) => { reviews.push(request); await gate; return { allow: true, reason: 'late allow' }; } });
  h.send(JSON.stringify({ mode: 'approval', early: true, params: { command: 'npm test', cwd: h.a } }));
  const working = h.step();
  await until(() => reviews.length === 1, 'relay review started');
  h.current.mode = 'read-only';
  await until(() => reviews[0].externalSignal.aborted, 'old review was cancelled');
  release();
  await working;
  await runtime.client.call('thread/turns/list', { threadId: h.broker.getState(h.agent.id).threadId });
  const replies = h.transcript().filter((m) => m.result && String(m.id).startsWith('server:'));
  assert.deepEqual(replies.map((m) => m.result), [{ decision: 'decline' }]);
});

test('same-value policy service replacement invalidates an existing send guard', (t) => {
  for (const name of ['sandboxPolicy', 'workingDirectory']) {
    const h = setup(t);
    const state = h.broker.ensureSession(h.agent.id);
    const snapshot = h.broker.policy.read(state);
    const epoch = state.policyEpoch || 0;
    h.services[name] = { ...h.services[name] };
    assert.throws(() => h.broker.policy.guard(state, snapshot, state.generation), /policy changed/);
    assert.equal(state.policyEpoch, epoch + 1);
  }
});

test('real Cordis service proxies keep a stable policy identity and same-value replacement revokes review', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) { t.skip('Pass --dsh PATH to validate Cordis service identity'); return; }
  for (const install of installs) {
    const anchor = createRequire(path.join(install, 'package.json'));
    const { Context, Service, symbols } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
    assert.equal(symbols.original, Symbol.for('cordis.original'));
    for (const name of ['sandboxPolicy', 'workingDirectory']) {
      const h = setup(t);
      const ctx = new Context();
      t.after(() => ctx.fiber.dispose());
      const traced = (value) => ({ ...value, [Service.tracker]: {} });
      for (const key of ['sandboxPolicy', 'workingDirectory', 'sessionPersistence']) ctx.provide(key, traced(h.services[key]));
      h.agent.ctx = ctx;
      const first = ctx.get(name), second = ctx.get(name);
      assert.notEqual(first, second);
      assert.equal(first[symbols.original], second[symbols.original]);
      assert.equal(first.identity, undefined);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      t.after(release);
      const reviews = [];
      const runtime = h.broker.ensureRuntime(h.agent.id);
      runtime.controller.setAuxReviewer({ review: async (request) => { reviews.push(request); await gate; return { allow: true }; } });
      h.send(JSON.stringify({ mode: 'approval', params: { command: 'npm test', cwd: h.a } }));
      const working = h.step();
      await until(() => reviews.length === 1, 'Cordis relay review started');
      const state = h.broker.getState(h.agent.id);
      const epoch = state.policyEpoch || 0;
      h.broker.policy.read(state);
      h.broker.policy.read(state);
      assert.equal(state.policyEpoch || 0, epoch, 'fresh proxies alone keep the epoch');
      ctx.set(name, traced(h.services[name]));
      await until(() => reviews[0].externalSignal.aborted, 'replacement service revokes the old review');
      assert.equal(state.policyEpoch, epoch + 1);
      release();
      await working;
      await runtime.client.call('thread/turns/list', { threadId: state.threadId });
      const replies = h.transcript().filter((m) => m.result && String(m.id).startsWith('server:'));
      assert.deepEqual(replies.map((m) => m.result), [{ decision: 'decline' }]);
    }
  }
});

test('read-only admission stays read-only for approvals when the current policy is relaxed', async (t) => {
  const h = setup(t);
  h.current.mode = 'read-only';
  h.send('{"mode":"hold"}');
  const first = await h.step();
  h.current.mode = 'workspace-write';
  const state = h.broker.getState(h.agent.id);
  const runtime = state.runtime;
  const proof = runtime.controller.relayApprovalGuard(first.threadId, first.turnId);
  assert.equal(proof.config.sandbox, 'read-only');
  assert.equal(Boolean(state.policyStopPending), false);
  h.send('new turn after old finishes');
  await runtime.client.call('turn/interrupt', { threadId: first.threadId, turnId: first.turnId });
  await h.settle();
  const starts = h.transcript().filter((m) => m.method === 'turn/start');
  assert.equal(starts.at(-1).params.sandboxPolicy.type, 'workspaceWrite');
});

test('the actual send rechecks Session durability credentials after later asynchronous controller work', async (t) => {
  for (const sessionOnly of [true, false]) {
    const h = setup(t, { sessionOnly });
    const runtime = h.broker.ensureRuntime(h.agent.id);
    const start = runtime.controller.startTurnForThread.bind(runtime.controller);
    runtime.controller.startTurnForThread = async (...args) => {
      await Promise.resolve();
      h.services.sessionPersistence = { ...h.services.sessionPersistence, identity: Symbol('replacement backend') };
      return start(...args);
    };
    h.send('send only with a current durability credential');
    if (sessionOnly) {
      await assert.rejects(h.step, /previous persistence lifecycle/);
      assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 0);
    } else {
      assert.equal((await h.settle()).status, 'completed');
      assert.equal(h.transcript().filter((m) => m.method === 'turn/start').length, 1);
    }
  }
});

test('user Stop takes priority over a pending policy interruption and later input continues the same thread', async (t) => {
  const h = setup(t);
  h.send('{"mode":"hold"}');
  const first = await h.step();
  h.current.cwd = h.b;
  const state = h.broker.getState(h.agent.id);
  h.broker.policy.read(state);
  assert.equal(state.policyStopPending, true);
  assert.equal((await h.broker.abortChild(h.agent.id, 'user Stop during policy switch')).status, 'aborted');
  assert.equal(state.policyStopPending, false);
  assert.equal(state.interruptPending, false);
  h.send('new task after Stop');
  const continued = await h.settle();
  assert.equal(continued.status, 'completed');
  assert.equal(continued.threadId, first.threadId);
  const starts = h.transcript().filter((m) => m.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.cwd, h.b);
  assert.equal(starts[1].params.input[0].text, 'new task after Stop');
});
