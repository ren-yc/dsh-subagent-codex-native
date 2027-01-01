'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { Writable } = require('node:stream');
const { AppServerClient, Controller, fixture, plain, until } = require('./helpers.cjs');
const { RelayBroker } = require('../relay/broker.cjs');
const { RelayLlmAdapter } = require('../relay/adapter.cjs');
const toolsPlugin = require('../relay/tools.cjs');
const { MODEL, PRESET_ID, PROVIDER, SERVICE_NAME, TOOL_NAME } = require('../relay/constants.cjs');

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function questionRelay(t, { install, failure } = {}) {
  const f = fixture();
  const header = { id: 'question-child', parentSession: 'question-lead', cwd: f.cwd,
    origin: 'subagent', delegationDepth: 1, agentPreset: PRESET_ID, isSeeded: false };
  const task = { mode: 'question', questions: [
    { id: 'choice', question: 'Which option?', options: [{ label: 'Exact label' }], isOther: false },
    { id: 'secret', question: 'Synthetic secret?', isSecret: true },
  ] };
  const messages = [{ id: 'question-task', role: 'user', source: { kind: 'agent-message' },
    content: [{ type: 'text', text: JSON.stringify(task) }] }];
  const session = { id: header.id, header, deriveMessages: () => messages, ownEvents: () => [] };
  const agent = { id: header.id, session, ctx: { get: () => undefined } };
  let attempts = 0;
  class QuestionController extends Controller {
    respond() { assert.fail('relay questions must use the automatic empty-answer API'); }
    async respondEmpty(...args) {
      attempts += 1;
      const entry = this.requests.get(args[0]);
      const respondTo = this.client.respondToConfirmed;
      const gen = entry.gen;
      const stdin = entry.proc.stdin;
      if (failure === 'async-write') {
        entry.proc.stdin = new Writable({ write(_chunk, _encoding, callback) {
          setImmediate(() => callback(Object.assign(new Error('synthetic EPIPE answer delivery failure'), { code: 'EPIPE' })));
        } });
        entry.proc.stdin.on('error', () => {});
      }
      if (failure === 'write') this.client.respondToConfirmed = () => false;
      if (failure === 'throw') this.client.respondToConfirmed = () => { throw new Error('synthetic answer delivery failure'); };
      if (failure === 'stale') entry.gen -= 1;
      if (failure === 'disposed') this.client.disposed = true;
      try { return await super.respondEmpty(...args); } finally {
        if (failure === 'async-write') entry.proc.stdin.destroy();
        entry.proc.stdin = stdin;
        this.client.respondToConfirmed = respondTo;
        entry.gen = gen;
        this.client.disposed = false;
      }
    }
  }
  const services = { sessions: { get: (id) => id === header.id ? session : undefined },
    agents: { get: (id) => id === header.id ? agent : undefined } };
  const definitions = new Map();
  const cleanups = [];
  const tools = {
    register(def) { definitions.set(def.name, def); return () => definitions.delete(def.name); },
    getAll: () => [...definitions.values()], get: (name) => definitions.get(name),
  };
  let ctx = { tools, get: (name) => services[name], on: () => () => {},
    effect: (fn) => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); } };
  let llm;
  if (install) {
    const anchor = createRequire(path.join(install, 'package.json'));
    const load = (name) => import(pathToFileURL(anchor.resolve(name)).href);
    const [{ Context }, { LlmRuntime }, { ToolsService }, { NativeToolRegistry }] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-llm'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'),
    ]);
    ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    for (const [name, service] of Object.entries(services)) ctx.provide(name, service);
    ctx.provide('systemPrompt', { tools: () => () => {}, context: () => () => {}, section: () => () => {},
      getContextOrder: () => 10, getSectionOrder: () => 10 });
    await ctx.plugin(LlmRuntime).await();
    await ctx.plugin(ToolsService).await();
    ctx.tools.setRoot(new NativeToolRegistry());
    llm = ctx.get('llm');
  }
  const config = { codexBin: process.execPath, launcher: process.execPath, fixedVersion: '0.179.0',
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], workerEnv: f.workerEnv,
    workspaceRoots: [f.cwd], sandbox: 'workspace-write', networkAccess: true,
    relay: { enabled: true, waitSliceMs: 30, stateDir: path.join(f.root, 'relay-state') } };
  const broker = new RelayBroker({ config, baseConfig: config, ctx, deps: { AppServerClient, Controller: QuestionController } });
  t.after(() => { broker.dispose(); for (const cleanup of cleanups.reverse()) cleanup(); });
  const adapter = new RelayLlmAdapter({ broker });
  if (install) {
    ctx.provide(SERVICE_NAME, broker);
    await ctx.plugin(toolsPlugin).await();
    llm.registerAdapter([PROVIDER], adapter);
  } else {
    services[SERVICE_NAME] = broker;
    services.tools = tools;
    toolsPlugin.apply(ctx);
  }
  const request = () => ({ provider: PROVIDER, model: MODEL, sessionId: header.id, messages,
    tools: ctx.tools.getAll(agent).map((def) => ({ name: def.name, description: def.description, parameters: def.parameters })) });
  const stream = () => collect(install ? llm.stream(request()) : adapter.stream(request()));
  const execute = async (call) => {
    if (install) {
      const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [call] });
      return batch.results[0].result;
    }
    const definition = tools.get(TOOL_NAME);
    try {
      const value = await definition.execute(JSON.parse(call.arguments), { agent });
      return { isError: false, content: definition.output.render({}, value) };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: String(err.message) }] };
    }
  };
  for (let poll = 0; poll < 8; poll += 1) {
    const chunks = await stream();
    const block = chunks.find((chunk) => chunk.type === 'block-end')?.block;
    if (block?.type === 'text') {
      assert.equal(failure, undefined, 'answer delivery failures cannot publish worker completion');
      assert.equal(block.text, 'answers accepted: ');
      const state = broker.getState(header.id);
      assert.equal(state.phase, 'completed');
      assert.equal(state.autoAnsweredQuestions, 1);
      // Re-polling settled work must not deliver another empty response.
      await broker.step({ sessionId: header.id, messages, exec: { agent } });
      assert.equal(attempts, 1);
      const transcript = fs.readFileSync(path.join(f.codexHome, 'rpc.jsonl'), 'utf8').trim().split(String.fromCharCode(10)).map(JSON.parse);
      assert.deepEqual(transcript.filter((entry) => entry.result?.answers).map((entry) => entry.result), [{ answers: {} }]);
      return;
    }
    assert.equal(block?.name, TOOL_NAME);
    messages.push({ role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: MODEL }, content: [block] });
    const result = await execute(block);
    messages.push({ role: 'tool', source: { kind: 'tool', callId: block.id }, isError: result.isError, content: result.content });
    if (result.isError) {
      assert.ok(failure, JSON.stringify(result));
      assert.match(JSON.stringify(result.content), /automatic empty answer failed/);
      const state = broker.getState(header.id);
      assert.equal(state.phase, 'failed');
      assert.equal(state.runtime.controller.pendingFor(state.threadId).length, 1, 'failed delivery retains the question');
      assert.equal(state.autoAnsweredQuestions || 0, 0, 'failed writes cannot count as automatic answers');
      if (failure === 'async-write') assert.match(JSON.stringify(result.content), /EPIPE/);
      const callSeq = state.callSeq;
      if (install) {
        const failed = await stream();
        assert.equal(failed.length, 1, 'LlmRuntime converts the adapter error into one terminal finish');
        assert.equal(failed[0].type, 'finish');
        assert.equal(failed[0].reason.kind, 'error');
        assert.match(JSON.stringify(failed[0].reason.failure), /relay step failed:.*automatic empty answer failed/);
      } else {
        await assert.rejects(stream, /relay step failed:.*automatic empty answer failed/);
      }
      assert.equal(state.callSeq, callSeq, 'failed step must terminate the adapter without another poll');
      assert.equal(attempts, 1);
      return;
    }
    assert.ok(!JSON.stringify(result.content).includes('waitingForInput'), 'automatic response refreshes the waiting snapshot');
  }
  assert.fail('blocking question did not settle within the bounded relay polls');
}

test('blocking relay option question sends empty answers exactly once and completes', async (t) => questionRelay(t));

test('automatic question delivery failures terminate the relay adapter without polling again', async (t) => {
  for (const failure of ['write', 'throw', 'async-write', 'stale', 'disposed']) {
    await t.test(failure, async (st) => questionRelay(st, { failure }));
  }
});

async function questionWriteFixture(t, count = 1) {
  const writes = [];
  const errors = [];
  const stdin = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    writes.push({ message: JSON.parse(chunk.toString()), callback });
  } });
  // AppServerClient normally installs the process error handler when starting its child.
  stdin.on('error', (err) => errors.push(err));
  const proc = { stdin, exitCode: null, killed: false };
  const client = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0', defaultCwd: process.cwd() });
  client.proc = proc;
  client.generation = 1;
  const controller = new Controller({ config: { workspaceRoots: [process.cwd()] }, client });
  const threadId = 'question-write-thread';
  const turnId = 'question-write-turn';
  const state = controller.ensureState(threadId, true);
  Object.assign(state, { loaded: true, loadedGen: 1, status: 'inProgress', turnId, activeTurnId: turnId });
  t.after(() => { controller.dispose(); client.dispose(); stdin.destroy(); });
  for (let index = 0; index < count; index += 1) {
    await controller.handleServerRequest(`write-${index}`, 'item/tool/requestUserInput', { threadId, turnId, isBlocking: true,
      questions: [{ id: 'choice', question: 'Which?', options: [{ label: 'Exact label' }, { label: 'Alternative label' }] }],
    }, proc, client.generation);
  }
  const requestIds = [...controller.requests.keys()];
  const send = (mode, requestId = requestIds[0], signal) => mode === 'automatic'
    ? controller.respondEmpty(requestId, threadId, turnId, signal)
    : controller.respond(requestId, { choice: 'Exact label' }, signal);
  return { client, controller, proc, stdin, state, threadId, turnId, requestIds, writes, errors, send };
}

test('question answers wait for Writable completion and reject concurrent duplicate answers', async (t) => {
  for (const mode of ['automatic', 'manual']) await t.test(mode, async (st) => {
    const h = await questionWriteFixture(st);
    const requestId = h.requestIds[0];
    const entry = h.controller.requests.get(requestId);
    let settled = false;
    const delivery = h.send(mode).then((value) => { settled = true; return value; });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(h.controller.requests.get(requestId), entry);
    assert.equal(entry.answering, true);
    assert.throws(() => h.send('automatic'), /already in progress/);
    assert.throws(() => h.send('manual'), /already in progress/);
    assert.equal(h.writes.length, 1);
    assert.deepEqual(h.writes[0].message.result, mode === 'automatic' ? { answers: {} } : { answers: { choice: { answers: ['Exact label'] } } });
    h.writes[0].callback();
    assert.throws(() => h.send('manual'), /already written/);
    assert.equal(await delivery, h.threadId);
    assert.equal(h.controller.requests.has(requestId), false);
    assert.equal(entry.answering, false);
    assert.equal(h.client.responseWrites.size, 0);
    assert.throws(() => h.send(mode), /already answered/);
  });
});

test('question answers retain the request when a real Writable fails asynchronously', async (t) => {
  for (const mode of ['automatic', 'manual']) await t.test(mode, async (st) => {
    const h = await questionWriteFixture(st);
    const requestId = h.requestIds[0];
    const entry = h.controller.requests.get(requestId);
    const delivery = h.send(mode);
    const rejected = assert.rejects(delivery, (err) => {
      assert.match(err.message, /question answer delivery failed: synthetic EPIPE/);
      assert.equal(err.cause.code, 'EPIPE');
      return true;
    });
    assert.equal(h.controller.requests.get(requestId), entry);
    setImmediate(() => h.writes[0].callback(Object.assign(new Error('synthetic EPIPE'), { code: 'EPIPE' })));
    await rejected;
    await new Promise(setImmediate);
    assert.equal(h.errors[0].code, 'EPIPE');
    assert.equal(h.controller.requests.get(requestId), entry);
    assert.equal(entry.answering, false);
    assert.equal(h.client.responseWrites.size, 0);
    assert.equal(h.writes.length, 1);
  });
});

test('question answer write throws reject delivery and release the request reservation', async (t) => {
  for (const mode of ['automatic', 'manual']) await t.test(mode, async (st) => {
    const h = await questionWriteFixture(st);
    const entry = h.controller.requests.get(h.requestIds[0]);
    h.proc.stdin = { writable: true, write() { throw new Error('synthetic write throw'); } };
    await assert.rejects(() => h.send(mode), /question answer delivery failed: synthetic write throw/);
    assert.equal(h.controller.requests.get(h.requestIds[0]), entry);
    assert.equal(entry.answering, false);
    assert.equal(h.client.responseWrites.size, 0);
  });
});

test('question answer callback success cannot confirm a stale lifecycle', async (t) => {
  const races = {
    process: (h) => { h.client.proc = { ...h.proc }; },
    generation: (h) => { h.client.generation += 1; },
    thread: (h) => { h.controller.threads.set(h.threadId, { ...h.state }); },
    turn: (h) => { h.state.turnId = 'new-turn'; h.state.activeTurnId = 'new-turn'; },
    terminal: (h) => { h.state.status = 'completed'; },
    resolved: (h) => { h.controller.onEvent({ method: 'serverRequest/resolved', params: { requestId: 'write-0' } }); },
    replaced: (h) => { h.controller.requests.set(h.requestIds[0], { ...h.controller.requests.get(h.requestIds[0]) }); },
    disposed: (h) => { h.controller.dispose(); },
    lifetime: (h) => { h.controller.lifetimeCtrl.abort(); },
    client: (h) => { h.client.dispose(); },
  };
  for (const mode of ['automatic', 'manual']) for (const [race, mutate] of Object.entries(races)) for (const completed of [false, true]) {
    await t.test(`${mode} ${race} ${completed ? 'after callback' : 'before callback'}`, async (st) => {
      const h = await questionWriteFixture(st);
      const delivery = h.send(mode);
      const rejected = assert.rejects(delivery, /restarted or closed|stale/);
      if (completed) h.writes[0].callback();
      mutate(h);
      const retained = h.controller.requests.get(h.requestIds[0]);
      if (!completed) h.writes[0].callback();
      await rejected;
      assert.equal(h.controller.requests.get(h.requestIds[0]), retained, 'failed delivery must not remove or resurrect request state');
      assert.equal(h.client.responseWrites.size, 0);
    });
  }
});

test('question answer cancellation rejects before a held write callback and ignores late success', async (t) => {
  for (const mode of ['automatic', 'manual']) await t.test(mode, async (st) => {
    const h = await questionWriteFixture(st);
    const entry = h.controller.requests.get(h.requestIds[0]);
    const signal = new AbortController();
    const delivery = h.send(mode, h.requestIds[0], signal.signal);
    const rejected = assert.rejects(delivery, /restarted or closed/);
    signal.abort();
    await rejected;
    assert.equal(h.controller.requests.has(h.requestIds[0]), true);
    assert.equal(entry.answering, true);
    assert.equal(h.client.responseWrites.size, 1);
    h.writes[0].callback();
    await Promise.resolve();
    assert.equal(h.controller.requests.has(h.requestIds[0]), true);
    assert.equal(entry.answering, false);
    assert.equal(entry.answerSent, true);
    assert.equal(h.client.responseWrites.size, 0);
  });
});

test('cancelled question writes reject a different manual answer until the Writable settles', async (t) => {
  for (const mode of ['automatic', 'manual']) for (const fails of [false, true]) {
    await t.test(`${mode} ${fails ? 'callback error' : 'callback success'}`, async (st) => {
      const h = await questionWriteFixture(st);
      const requestId = h.requestIds[0];
      const entry = h.controller.requests.get(requestId);
      const signal = new AbortController();
      const delivery = h.send(mode, requestId, signal.signal);
      const rejected = assert.rejects(delivery, /restarted or closed/);
      signal.abort();
      await rejected;
      const retry = () => h.controller.respond(requestId, { choice: 'Alternative label' });
      assert.equal(entry.answering, true);
      assert.equal(h.client.responseWrites.size, 1);
      assert.throws(retry, /already in progress/);
      assert.throws(() => h.send('automatic'), /already in progress/);
      assert.equal(h.writes.length, 1);
      h.writes[0].callback(fails ? Object.assign(new Error('synthetic EPIPE'), { code: 'EPIPE' }) : undefined);
      await new Promise(setImmediate);
      assert.equal(entry.answering, false);
      assert.equal(h.client.responseWrites.size, 0);
      assert.equal(h.controller.requests.get(requestId), entry);
      if (fails) {
        assert.equal(h.errors[0].code, 'EPIPE');
        assert.equal(Boolean(entry.answerSent), false);
      } else {
        assert.equal(entry.answerSent, true);
        assert.throws(retry, /already written/);
      }
      assert.equal(h.writes.length, 1);
    });
  }
});

test('cancelled question writes cannot be duplicated by terminal cleanup before or after callback success', async (t) => {
  for (const mode of ['automatic', 'manual']) for (const completed of [false, true]) {
    await t.test(`${mode} ${completed ? 'written' : 'pending'}`, async (st) => {
      const h = await questionWriteFixture(st);
      const entry = h.controller.requests.get(h.requestIds[0]);
      const signal = new AbortController();
      const delivery = h.send(mode, h.requestIds[0], signal.signal);
      const rejected = assert.rejects(delivery, /restarted or closed/);
      signal.abort();
      await rejected;
      assert.equal(entry.answering, true);
      if (completed) h.writes[0].callback();
      h.controller.clearTerminalRequestsForTurn(h.threadId, h.turnId);
      assert.equal(h.controller.requests.size, 0);
      if (!completed) {
        assert.equal(entry.answering, true);
        h.writes[0].callback();
      }
      await new Promise(setImmediate);
      assert.equal(h.writes.length, 1, 'terminal cleanup cannot queue another JSON-RPC response');
      assert.equal(entry.answering, false);
      assert.equal(entry.answerSent, true);
      assert.equal(h.client.responseWrites.size, 0);
      assert.equal(h.controller.requests.size, 0, 'late completion cannot resurrect the terminal request');
    });
  }
});

test('cancelled question reservations release on process disposal and ignore a late callback', async (t) => {
  const h = await questionWriteFixture(t);
  const entry = h.controller.requests.get(h.requestIds[0]);
  const signal = new AbortController();
  const delivery = h.send('manual', h.requestIds[0], signal.signal);
  const rejected = assert.rejects(delivery, /restarted or closed/);
  signal.abort();
  await rejected;
  assert.equal(entry.answering, true);
  h.client.dispose();
  assert.equal(entry.answering, false);
  assert.equal(h.client.responseWrites.size, 0);
  h.writes[0].callback();
  await Promise.resolve();
  assert.equal(entry.answering, false);
  assert.equal(Boolean(entry.answerSent), false);
  assert.equal(h.controller.requests.get(h.requestIds[0]), entry);
});

test('terminal question cleanup does not duplicate an answer whose write is pending', async (t) => {
  const h = await questionWriteFixture(t);
  const delivery = h.send('manual');
  const rejected = assert.rejects(delivery, /stale/);
  h.controller.clearTerminalRequestsForTurn(h.threadId, h.turnId);
  h.writes[0].callback();
  await rejected;
  assert.equal(h.writes.length, 1);
  assert.equal(h.controller.requests.size, 0);
});

test('multiple relay questions count only confirmed writes before a partial delivery failure', async (t) => {
  const h = await questionWriteFixture(t, 3);
  const broker = Object.create(RelayBroker.prototype);
  const state = { sessionId: 'write-child', threadId: h.threadId, generation: 0, runtime: { controller: h.controller } };
  broker.sessions = new Map([[state.sessionId, state]]);
  const delivery = broker.drainBlockingQuestions(state.sessionId, h.turnId);
  const rejected = assert.rejects(delivery, /automatic empty answer failed:.*EPIPE/);
  assert.equal(state.autoAnsweredQuestions || 0, 0);
  assert.equal(h.controller.requests.size, 3);
  h.writes[0].callback();
  await until(() => h.writes.length === 2, 'the second question write');
  assert.equal(state.autoAnsweredQuestions, 1);
  assert.deepEqual([...h.controller.requests.keys()], h.requestIds.slice(1));
  assert.deepEqual(h.writes.map((write) => plain(write.message.result)), [{ answers: {} }, { answers: {} }]);
  setImmediate(() => h.writes[1].callback(Object.assign(new Error('synthetic EPIPE'), { code: 'EPIPE' })));
  await rejected;
  assert.equal(state.autoAnsweredQuestions, 1);
  assert.deepEqual([...h.controller.requests.keys()], h.requestIds.slice(1));
  assert.equal(h.writes.length, 2, 'a failed second delivery must not send the third answer');
});

test('relay cancellation during a held question write retains the unanswered requests', async (t) => {
  const h = await questionWriteFixture(t, 2);
  const broker = Object.create(RelayBroker.prototype);
  const state = { sessionId: 'cancel-write-child', threadId: h.threadId, generation: 0,
    runtime: { controller: h.controller }, turnAbortCtrl: new AbortController() };
  broker.sessions = new Map([[state.sessionId, state]]);
  const delivery = broker.drainBlockingQuestions(state.sessionId, h.turnId);
  const rejected = assert.rejects(delivery, /automatic empty answer failed:.*restarted or closed/);
  state.generation += 1;
  state.abortRequested = true;
  state.turnAbortCtrl.abort();
  await rejected;
  assert.throws(() => h.send('manual'), /already in progress/);
  h.writes[0].callback();
  await Promise.resolve();
  assert.equal(state.autoAnsweredQuestions || 0, 0);
  assert.deepEqual([...h.controller.requests.keys()], h.requestIds);
  assert.equal(h.writes.length, 1);
});

test('question answer writes have a bounded confirmation deadline', async (t) => {
  const h = await questionWriteFixture(t);
  const keepAlive = setTimeout(() => {}, 10000);
  try {
    await assert.rejects(() => h.send('automatic'), /question answer delivery timed out/);
  } finally { clearTimeout(keepAlive); }
  assert.equal(h.controller.requests.has(h.requestIds[0]), true);
  assert.equal(h.client.responseWrites.size, 1);
  const entry = h.controller.requests.get(h.requestIds[0]);
  assert.equal(entry.answering, true);
  assert.throws(() => h.send('manual'), /already in progress/);
  h.writes[0].callback();
  await Promise.resolve();
  assert.equal(h.controller.requests.has(h.requestIds[0]), true);
  assert.equal(entry.answering, false);
  assert.equal(entry.answerSent, true);
  assert.equal(h.client.responseWrites.size, 0);
  assert.throws(() => h.send('manual'), /already written/);
});

const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
for (const install of installs) {
  const version = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8')).version;
  test('DSH ' + version + ': blocking questions complete through LlmRuntime and native tool execution', async (t) => questionRelay(t, { install }));
  test('DSH ' + version + ': answer delivery failure terminates LlmRuntime after the native tool error', async (t) => questionRelay(t, { install, failure: 'write' }));
  test('DSH ' + version + ': asynchronous question write errors terminate LlmRuntime without counting an answer', async (t) => questionRelay(t, { install, failure: 'async-write' }));
}
