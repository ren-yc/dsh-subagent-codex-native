'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { auxiliary, context, fixture, validateConfig, createAuxiliaryReviewer, collectTextFromStream, Controller, plain, harness, until, delay } = require('./helpers.cjs');
const plugin = require('../index.cjs');
function reviewer(t, options = {}, config = {}) {
  const f = fixture();
  const aux = auxiliary(options);
  const ctx = context(aux.services);
  const r = createAuxiliaryReviewer(ctx.ctx, validateConfig({ workspaceRoots: [f.cwd], ...config }), e => ctx.logs.push(JSON.stringify(e)));
  const ready = r.init();
  t.after(() => r.dispose());
  return { r, aux, ctx, ready, f, review: args => r.review({ kind: 'command', command: 'npm test', cwd: f.cwd, taskGoal: 'test the project', ...args }) };
}
// Controller-only approval tests isolate lifecycle guards from process launching.
function approvalController(t, options = {}, config = {}) {
  const h = reviewer(t, options, config);
  const responses = [];
  const proc = {};
  const client = { proc, generation: 1, onEvent() { return () => {}; }, emitLocal() {}, async call(method) {
    if (method === 'turn/interrupt') { state.status = 'interrupted'; state.lastTurnStatuses[state.turnId] = 'interrupted'; }
    return {};
  },
    respondTo(_proc, id, result) { responses.push({ id, result: plain(result) }); return true; } };
  const controller = new Controller({ config: validateConfig({ workspaceRoots: [h.f.cwd], launcher: process.execPath, ...config }), client });
  h.ready ? controller.setAuxReviewer(h.r) : controller.setAuxBroken(h.r, h.r.initError);
  t.after(() => controller.dispose());
  const tid = 'review-thread';
  const state = controller.ensureState(tid, true);
  Object.assign(state, { cwd: h.f.cwd, turnId: 'review-turn', activeTurnId: 'review-turn', status: 'inProgress' });
  let next = 0;
  return { ...h, controller, client, responses, tid, async request(params = {}, method = 'item/commandExecution/requestApproval') {
    const id = ++next;
    await controller.handleServerRequest(id, method, { threadId: tid, turnId: state.turnId, command: 'npm test', cwd: h.f.cwd, ...params }, proc, client.generation);
    return responses.find(response => response.id === id)?.result;
  } };
}
async function bounded(promise, message, ms = 500) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally { clearTimeout(timer); }
}
function stallFirst(phase, rejectLate = false) {
  let entered, release, settle;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const settled = new Promise(resolve => { settle = resolve; });
  let calls = 0;
  let streams = 0;
  const block = async () => {
    if (++calls !== 1) return;
    entered();
    // Deliberately ignore the review signal, including during eventual rejection.
    try {
      await gate;
      if (rejectLate) throw new Error('late provider rejection after abort');
    } finally { settle(); }
  };
  const options = ['afterFinish', 'streamCleanup'].includes(phase) ? { chunks: { async *[Symbol.asyncIterator]() {
    if (phase === 'streamCleanup' && ++streams === 1) {
      try { yield { type: 'tool-call-delta', id: 'unexpected' }; }
      finally { await block(); }
    } else {
      yield { type: 'text-delta', text: '{"risk":"low","decision":"allow"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
      if (phase === 'afterFinish') await block();
    }
  } } } : { [phase]: block };
  return { options, started, settled, release };
}

test('DSH FinishReason objects only permit stop; failures never retry or downgrade', async t => {
  for (const reason of [{ kind: 'stop' }, { kind: 'max-tokens' }, { kind: 'error', failure: { code: 'TEST_ERROR', message: 'synthetic' } }, { kind: 'aborted' }, { kind: 'tool-calls' }, { kind: 'unknown' }, {}]) {
    await t.test(JSON.stringify(reason), async t => {
      const h = reviewer(t, { reason });
      const verdict = await h.review();
      assert.equal(verdict.allow, reason.kind === 'stop');
      assert.equal(h.aux.calls.length, 1);
      assert.equal(h.aux.binds[0].definition.id, 'codex-bridge-approval');
      assert.equal(h.aux.binds[0].definition.defaultModel, 'auxiliary');
      assert.equal(h.aux.binds[0].origin, 'builtin');
      const opts = h.aux.calls[0].options;
      assert.equal(opts.purpose, 'codex-bridge-approval');
      assert.equal(opts.messages.length, 1);
      assert.equal(opts.sessionId, undefined);
      assert.equal(opts.tools, undefined);
    });
  }
});

test('malformed, truncated and tool-call streams fail closed', async t => {
  const text = { type: 'text-delta', text: '{"risk":"low","decision":"allow"}' };
  for (const chunks of [
    [text], [text, { type: 'finish', reason: { kind: 'stop' } }, text],
    [{ type: 'tool-call-delta', id: 'unexpected' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'text-delta', text: 'malformed JSON' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'text-delta', text: 'x'.repeat(17000) }],
  ]) await t.test('invalid stream ' + chunks.length, async t => {
    const h = reviewer(t, { chunks });
    assert.equal((await h.review()).allow, false);
    assert.equal(h.aux.calls.length, 1);
  });
  await assert.rejects(() => collectTextFromStream((async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'E_TEST', message: 'detail' } } }; })()), /E_TEST: detail/);
});

test('slot selection passes primary routes and honors auxiliary, primary and explicit overrides', async t => {
  const primaryRoute = { provider: 'fake-primary-provider', model: 'fake-primary-model' };
  for (const model of [undefined, 'primary', { provider: 'override-provider', model: 'override-model' }]) {
    await t.test(JSON.stringify(model) || 'default auxiliary', async t => {
      const h = reviewer(t, { model });
      assert.equal((await h.review({ primaryRoute })).allow, true);
      assert.deepEqual(h.aux.routes, [primaryRoute]);
      const route = h.aux.calls[0].route;
      const expected = model === 'primary' ? primaryRoute : model || { provider: 'fake', model: 'auxiliary' };
      assert.equal(route.provider, expected.provider);
      assert.equal(route.model, expected.model);
      assert.equal(route.temperature, 0);
      assert.equal(route.maxTokens, 300);
    });
  }
});

test('broken slots, stream errors, timeout and cancelled reviews fail closed with bounded calls', async t => {
  for (const options of [{ bindError: true }, { resolveError: true }, { prepareError: true }, { throwError: true }, { delay: 30 }]) {
    await t.test(JSON.stringify(options), async t => {
      const h = reviewer(t, options, { approvalTimeoutMs: 10 });
      assert.equal((await h.review()).allow, false);
      assert.ok(h.aux.calls.length <= 1);
    });
  }
  const h = reviewer(t);
  const ctrl = new AbortController(); ctrl.abort(new Error('cancelled'));
  assert.equal((await h.review({ externalSignal: ctrl.signal })).allow, false);
  assert.equal(h.aux.calls.length, 0);
  assert.equal((await h.review({ command: 'x'.repeat(12001) })).allow, false);
  assert.equal(h.aux.calls.length, 0);
});

test('reactive auxiliary services require both services; slot init failure remains fail-closed', async t => {
  const f = fixture();
  const ctx = context();
  t.after(() => ctx.dispose());
  plugin.apply(ctx.ctx, { workspaceRoots: [f.cwd], launcher: process.execPath });
  const status = () => ctx.tools.get('codex_status').execute({});
  assert.equal((await status()).approval_mode, 'dsh-auxiliary-unavailable');
  const aux = auxiliary();
  ctx.activate({ auxiliaryModel: aux.services.auxiliaryModel });
  assert.equal((await status()).approval_mode, 'dsh-auxiliary-unavailable');
  assert.equal(aux.binds.length, 0);
  ctx.activate({ llm: aux.services.llm });
  assert.equal((await status()).approval_mode, 'dsh-auxiliary-review');
  assert.equal(aux.binds.length, 1);
  const broken = context(auxiliary({ bindError: true }).services);
  t.after(() => broken.dispose());
  plugin.apply(broken.ctx, { workspaceRoots: [f.cwd], launcher: process.execPath });
  assert.equal((await broken.tools.get('codex_status').execute({})).approval_mode, 'dsh-auxiliary-unavailable');
});

test('primary route extraction: live agent model, request header, options', () => {
  const extract = Controller.prototype.extractPrimaryRoute;
  const route = { provider: 'p', model: 'm' };
  assert.deepEqual(plain(extract({ agent: { model: { current: () => route }, options: { provider: 'other', model: 'other' } } })), route);
  assert.deepEqual(plain(extract({ agent: { session: { requestHeader: () => ({ config: route }) } } })), route);
  assert.deepEqual(plain(extract({ agent: { options: route } })), route);
  assert.equal(extract({ agent: { options: { model: 'missing-provider' } } }), null);
});

test('stdio auxiliary approvals use on-request; network rules remain one-shot metadata', async t => {
  const aux = auxiliary();
  const h = harness(t, { aux });
  const tid = await h.controller.startThread({});
  const params = { command: 'npm test', networkApprovalContext: { host: 'example.invalid', protocol: 'https' }, proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.invalid' }] };
  const turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify({ mode: 'approval', params }) });
  await h.controller.waitForTurn(tid, turn, 2);
  assert.equal(h.controller.report(tid).latest_message, 'approval response: {"decision":"accept"}');
  h.controller.threads.get(tid).loaded = false;
  await h.controller.ensureLoaded(tid);
  const rpc = h.transcript();
  assert.equal(rpc.filter(m => m.method === 'thread/resume').length, 1);
  for (const msg of rpc.filter(m => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) assert.equal(msg.params.approvalPolicy, 'on-request');
  const reply = rpc.find(m => String(m.id).startsWith('server:') && m.result);
  assert.deepEqual(reply.result, { decision: 'accept' });
  const payload = JSON.parse(aux.calls[0].options.messages[0].content[0].text.split('\n').slice(1).join('\n'));
  assert.deepEqual(payload.networkApprovalContext, params.networkApprovalContext);
  assert.deepEqual(payload.proposedNetworkPolicyAmendments, params.proposedNetworkPolicyAmendments);
});

test('auxiliary file review receives exact paths, diff and kind; escalation bypasses LLM and is denied', async t => {
  const aux = auxiliary();
  const h = harness(t, { aux });
  const tid = await h.controller.startThread({});
  const task = { mode: 'approval', method: 'item/fileChange/requestApproval', params: { itemId: 'patch' }, items: [{ id: 'patch', type: 'fileChange', changes: [{ path: 'hello.txt', kind: { type: 'update' }, diff: '-old\n+new' }] }] };
  let turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify(task) });
  await h.controller.waitForTurn(tid, turn, 2);
  assert.equal(h.controller.report(tid).latest_message, 'approval response: {"decision":"accept"}');
  const payload = JSON.parse(aux.calls[0].options.messages[0].content[0].text.split('\n').slice(1).join('\n'));
  assert.deepEqual(payload.changedFilesDetailed, [{ path: 'hello.txt', kind: 'update', diff: '-old\n+new' }]);
  for (const params of [{ additionalPermissions: { fileSystem: { write: [h.cwd] } } }, { grantRoot: h.cwd }, { cwd: h.outside }]) {
    turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify({ mode: 'approval', params }) });
    await h.controller.waitForTurn(tid, turn, 2);
    assert.equal(h.controller.report(tid).latest_message, 'approval response: {"decision":"decline"}');
  }
  assert.equal(aux.calls.length, 1);
});

test('broken auxiliary mode rejects an ordinary command without deterministic fallback', async t => {
  const aux = auxiliary({ bindError: true });
  const h = harness(t, { aux });
  const tid = await h.controller.startThread({});
  const turn = await h.controller.startTurnForThread(tid, { prompt: '{"mode":"approval","params":{"command":"npm test"}}' });
  await h.controller.waitForTurn(tid, turn, 2);
  assert.equal(h.controller.report(tid).approval_mode, 'dsh-auxiliary-unavailable');
  assert.equal(h.controller.report(tid).latest_message, 'approval response: {"decision":"decline"}');
  assert.equal(aux.calls.length, 0);
  assert.equal(h.transcript().find(m => m.method === 'turn/start').params.approvalPolicy, 'on-request');
});

test('empty network amendments are accepted when networking is disabled; nonempty amendments are denied locally', async t => {
  const aux = auxiliary();
  const h = harness(t, { aux, config: { networkAccess: false } });
  const tid = await h.controller.startThread({});
  for (const [amendments, expected] of [[[], 'accept'], [[{ action: 'allow', host: 'example.invalid' }], 'decline']]) {
    const turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify({ mode: 'approval', params: { proposedNetworkPolicyAmendments: amendments } }) });
    await h.controller.waitForTurn(tid, turn, 2);
    assert.equal(h.controller.report(tid).latest_message, 'approval response: ' + JSON.stringify({ decision: expected }));
  }
  assert.equal(aux.calls.length, 1);
});

test('auxiliary review cancellation sends a decline and never accepts after a delayed verdict', async t => {
  let releaseVerdict;
  const verdictGate = new Promise(resolve => { releaseVerdict = resolve; });
  t.after(() => releaseVerdict());
  let blockFirst = true;
  const aux = auxiliary({ beforeVerdict: () => { if (blockFirst) { blockFirst = false; return verdictGate; } } });
  const h = harness(t, { aux });
  const tid = await h.controller.startThread({});
  const turn = await h.controller.startTurnForThread(tid, { prompt: '{"mode":"approval"}' });
  const replies = () => h.transcript().filter(m => String(m.id).startsWith('server:') && m.result);
  await until(() => aux.calls[0]?.streamStarted, 'review stream start');
  await h.controller.interruptNow(tid);
  await until(() => replies().length === 1, 'mock received cancelled approval decline');
  assert.deepEqual(replies().map(m => m.result), [{ decision: 'decline' }]);
  assert.equal(h.controller.pendingApprovals.size, 0);
  assert.equal(h.controller.report(tid, turn).status, 'interrupted');
  assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
  const next = await h.controller.startTurnForThread(tid, { prompt: '{"mode":"approval"}' });
  await h.controller.waitForTurn(tid, next, 2);
  assert.equal(h.controller.report(tid).latest_message, 'approval response: {"decision":"accept"}');
  assert.equal(aux.calls.length, 2);
  assert.equal(aux.calls[0].streamFinished, undefined, 'next approval did not wait for the abandoned stream');
  releaseVerdict();
  await until(() => aux.calls[0].streamFinished && h.controller._reviewChains.size === 0, 'delayed review settled');
  // A round trip ensures the mock logged any earlier response before we count it.
  await h.client.call('thread/turns/list', { threadId: tid, limit: 1 });
  assert.deepEqual(replies().map(m => m.result), [{ decision: 'decline' }, { decision: 'accept' }]);
});


test('auxiliary service arrival, removal, replacement and reactivation update public availability', async t => {
  for (const first of ['auxiliaryModel', 'llm']) await t.test(first + ' arrives first', async t => {
    const f = fixture();
    const c = context();
    t.after(() => c.dispose());
    plugin.apply(c.ctx, { workspaceRoots: [f.cwd], launcher: process.execPath });
    const status = async () => (await c.tools.get('codex_status').execute({})).approval_mode;
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    const a = auxiliary();
    const second = first === 'llm' ? 'auxiliaryModel' : 'llm';
    c.activate({ [first]: a.services[first] });
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    assert.equal(a.binds.length, 0);
    c.activate({ [second]: a.services[second] });
    assert.equal(await status(), 'dsh-auxiliary-review');
    c.remove(first);
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    assert.ok(c.tools.has('codex_status'), 'dependency loss keeps direct status registered');
    c.activate({ [first]: a.services[first] });
    assert.equal(await status(), 'dsh-auxiliary-review');
    const b = auxiliary();
    c.activate(b.services);
    assert.equal(await status(), 'dsh-auxiliary-review');
    assert.equal(b.binds.length, 1);
    c.remove(second);
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
  });
});

test('invalid auxiliary services cannot become ready or receive approval review calls', async t => {
  for (const options of [{ invalidService: true }, { bindError: true }, { invalidSlot: true }, { missingPrepare: true }]) await t.test(JSON.stringify(options), async t => {
    const h = approvalController(t, options);
    const review = h.r.review;
    let reviews = 0;
    h.r.review = (...args) => { reviews++; return review(...args); };
    for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
      assert.deepEqual(await h.request({ fileChanges: { 'hello.txt': { kind: 'update' } } }, method), { decision: 'decline' });
    }
    assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
    assert.equal(h.r.available, false);
    assert.equal(reviews, 0);
    assert.equal(h.aux.calls.length, 0);
  });
});

test('auxiliary-free command and file approvals deny modern and compatibility payloads', async t => {
  const h = harness(t);
  const tid = await h.controller.startThread({});
  assert.equal(h.controller.reviewer, null);
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval']) {
    const legacy = !method.startsWith('item/');
    const params = { command: 'npm test', fileChanges: { 'hello.txt': { kind: 'update', diff: '+new' } }, ...(legacy ? { threadId: null, conversationId: tid } : {}) };
    const turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify({ mode: 'approval', method, params }) });
    await h.controller.waitForTurn(tid, turn, 2);
    const expected = legacy ? { decision: { denied: { rejection: 'Denied by policy' } } } : { decision: 'decline' };
    assert.equal(h.controller.report(tid).latest_message, 'approval response: ' + JSON.stringify(expected));
  }
  assert.equal(h.transcript().filter(m => m.result && String(m.id).startsWith('server:')).length, 4);
});

test('review call failures persist until reviewer reinitialization without retrying the next approval', async t => {
  for (const options of [{ resolveError: true }, { invalidSelection: true }, { prepareError: true }, { invalidPrepared: true }, { throwError: true }]) await t.test(JSON.stringify(options), async t => {
    const h = approvalController(t, options);
    assert.deepEqual(await h.request(), { decision: 'decline' });
    assert.equal(h.controller.auxState, 'broken');
    assert.equal(h.r.available, false);
    const counts = [h.aux.calls.length, h.aux.routes.length];
    assert.deepEqual(await h.request(), { decision: 'decline' });
    assert.deepEqual([h.aux.calls.length, h.aux.routes.length], counts);
    const healthy = reviewer(t);
    h.controller.setAuxReviewer(healthy.r);
    assert.deepEqual(await h.request(), { decision: 'accept' });
  });
});

test('model denials and local guard denials preserve reviewer availability', async t => {
  const h = approvalController(t, { verdict: '{"risk":"high","decision":"deny","reason":"unsafe"}' });
  for (const command of ['Get-Content .env', 'npm test', 'npm test']) {
    assert.deepEqual(await h.request({ command }), { decision: 'decline' });
    assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
  }
  assert.equal(h.aux.calls.length, 2);
});

test('reviewer removal, breakage and replacement revoke pending reviews before a late allow', async t => {
  for (const change of ['remove', 'break', 'replace']) await t.test(change, { timeout: 2000 }, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const h = approvalController(t);
    const reviews = [];
    h.controller.setAuxReviewer({ async review(request) {
      reviews.push(request);
      await gate;
      return { allow: true, reason: 'obsolete allow ignores cancellation' };
    } });
    const pending = h.request();
    await until(() => reviews.length === 1, 'pending approval review');
    const old = h.controller.reviewer;
    if (change === 'remove') h.controller.clearAuxReviewer(old);
    else if (change === 'break') h.controller.setAuxBroken(old, new Error('service lost'));
    else h.controller.setAuxReviewer({ review: async () => ({ allow: true }) });
    assert.equal(reviews[0].externalSignal.aborted, true);
    assert.deepEqual(await pending, { decision: 'decline' });
    if (change === 'replace') assert.deepEqual(await h.request(), { decision: 'accept' }, 'a replacement reviewer proceeds before the obsolete verdict returns');
    release();
    await until(() => h.controller._reviewChains.size === 0, 'obsolete review settlement');
    const expected = [{ decision: 'decline' }, ...(change === 'replace' ? [{ decision: 'accept' }] : [])];
    assert.deepEqual(h.responses.map(m => m.result), expected);
    assert.equal(reviews.length, 1);
    if (change === 'replace') {
      h.controller.clearAuxReviewer(old);
      assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review', 'obsolete cleanup cannot clear the replacement');
    }
  });
});

test('reactive auxiliary dependency changes revoke pending relay approvals and propagate availability', async t => {
  const f = fixture();
  const { SERVICE_NAME } = require('../relay/constants.cjs');
  const session = { id: 'aux-worker', header: { id: 'aux-worker', cwd: f.cwd } };
  const agent = { id: session.id, session, ctx: { get: () => undefined } };
  const sessions = new Map([[session.id, session]]), agents = new Map([[agent.id, agent]]);
  const c = context({ sessions: { get: id => sessions.get(id) }, agents: { get: id => agents.get(id) } });
  c.ctx.plugin = definition => {
    const effects = [];
    const child = { ...c.ctx, effect(fn) { effects.push(fn()); } };
    const initialized = Promise.resolve(definition.apply(child));
    return { uid: 1, await: () => initialized, async dispose() {
      if (this.uid === null) return;
      this.uid = null;
      await initialized;
      for (const effect of effects.reverse()) { const cleanup = await effect; if (typeof cleanup === 'function') await cleanup(); }
    } };
  };
  t.after(() => c.dispose());
  plugin.apply(c.ctx, { workspaceRoots: [f.cwd], launcher: process.execPath, directTools: 'always', relay: { enabled: true, registerSubagentTool: false } });
  const broker = await until(() => c.ctx.get(SERVICE_NAME)?.broker, 'relay Host service registration');
  const worker = broker.ensureRuntime(session.id).controller;
  const workers = [worker];
  const newWorker = suffix => {
    const id = 'aux-worker-' + suffix;
    const child = { id, header: { id, cwd: f.cwd } };
    sessions.set(id, child);
    agents.set(id, { id, session: child, ctx: { get: () => undefined } });
    const controller = broker.ensureRuntime(id).controller;
    workers.push(controller);
    return controller;
  };
  const assertWorkers = (state, reviewer) => {
    for (const controller of workers) {
      assert.equal(controller.auxState, state);
      assert.equal(controller.auxModeLabel(), state === 'ready' ? 'dsh-auxiliary-review' : 'dsh-auxiliary-unavailable');
      assert.equal(controller.reviewer, reviewer);
    }
  };
  const status = async () => (await c.tools.get('codex_status').execute({})).approval_mode;
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-unavailable');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const options = { beforeVerdict: () => gate };
  const a = auxiliary(options);
  c.activate(a.services);
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-review');
  const old = worker.reviewer;
  newWorker('ready');
  assertWorkers('ready', old);
  const state = broker.getState(session.id);
  Object.assign(state, { threadId: 'aux-thread', lastTurnId: 'aux-turn', activeTurnId: 'aux-turn', turnPolicy: broker.policy.read(state) });
  Object.assign(worker.ensureState(state.threadId, true), { cwd: f.cwd, turnId: state.activeTurnId,
    activeTurnId: state.activeTurnId, status: 'inProgress', loaded: true, loadedGen: worker.client.generation });
  const replies = [];
  worker.client.respondTo = (_proc, _id, result) => { replies.push(plain(result)); return true; };
  const pending = worker.handleServerRequest('pending', 'item/commandExecution/requestApproval', { threadId: state.threadId, turnId: state.activeTurnId, command: 'npm test', cwd: f.cwd }, worker.client.proc, worker.client.generation);
  await until(() => a.calls[0]?.streamStarted, 'relay review stream');
  c.remove('auxiliaryModel');
  await pending;
  assert.deepEqual(replies, [{ decision: 'decline' }]);
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-unavailable');
  assert.equal(old.available, false);
  newWorker('removed');
  assertWorkers('none', null);
  release();
  await until(() => a.calls[0].streamFinished, 'removed relay reviewer settled');
  assert.deepEqual(replies, [{ decision: 'decline' }]);
  options.throwError = true;
  c.activate({ auxiliaryModel: a.services.auxiliaryModel });
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-review');
  assert.notEqual(worker.reviewer, old);
  assertWorkers('ready', worker.reviewer);
  await worker.reviewer.review({ kind: 'command', command: 'npm test', cwd: f.cwd });
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-unavailable');
  assert.equal(await status(), 'dsh-auxiliary-unavailable');
  newWorker('broken');
  assertWorkers('broken', null);
  const b = auxiliary();
  c.activate(b.services);
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-review');
  assert.equal(await status(), 'dsh-auxiliary-review');
  newWorker('replacement');
  assertWorkers('ready', worker.reviewer);
  c.remove('llm');
  assert.equal(worker.auxModeLabel(), 'dsh-auxiliary-unavailable');
  newWorker('cleared');
  assertWorkers('none', null);
});


test('caller cancellation preserves availability and later approvals can be reviewed', async t => {
  const stall = stallFirst('beforeVerdict');
  t.after(stall.release);
  const h = approvalController(t, stall.options);
  const pending = h.request();
  await until(() => h.aux.calls[0]?.streamStarted, 'review stream');
  await h.controller._interruptTurn(h.tid, 'review-turn');
  assert.deepEqual(await pending, { decision: 'decline' });
  assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
  assert.deepEqual(await bounded(h.request(), 'next approval blocked by the abandoned stream'), { decision: 'accept' });
  assert.equal(h.aux.calls[0].streamFinished, undefined);
  stall.release();
  await until(() => h.aux.calls[0].streamFinished && h.controller._reviewChains.size === 0, 'cancelled review settled');
  assert.deepEqual(h.responses.map(m => m.result), [{ decision: 'decline' }, { decision: 'accept' }]);
});

test('cancelling queued approvals preserves the active predecessor barrier', async t => {
  for (const cancellation of ['server resolved', 'caller aborted', 'policy revoked']) await t.test(cancellation, async t => {
    const stall = stallFirst('beforeVerdict');
    t.after(stall.release);
    const h = approvalController(t, stall.options, { approvalTimeoutMs: 2000 });
    const reviewed = [];
    const review = h.r.review.bind(h.r);
    h.r.review = args => { reviewed.push(args.command); return review(args); };
    const first = h.request({ command: 'npm test' });
    await bounded(stall.started, 'first review stream never started');
    let queuedPolicyCurrent = true;
    if (cancellation === 'policy revoked') h.controller.relayApprovalGuard = () => ({ check: () => queuedPolicyCurrent });
    const queued = h.request({ command: 'npm run lint' });
    h.controller.relayApprovalGuard = undefined;
    assert.equal(h.controller.pendingApprovals.size, 2);
    if (cancellation === 'server resolved') {
      h.controller.onEvent({ method: 'serverRequest/resolved', params: { requestId: 2 } });
    } else if (cancellation === 'caller aborted') {
      h.controller.pendingApprovals.get('1:2').abortCtrl.abort(new Error('caller cancelled queued approval'));
    } else queuedPolicyCurrent = false;
    const queuedResult = await bounded(queued, 'queued cancellation waited for the active predecessor');
    if (cancellation === 'server resolved') assert.equal(queuedResult, undefined, 'the server-resolved request needs no duplicate response');
    else assert.deepEqual(queuedResult, { decision: 'decline' });
    assert.equal(h.controller.pendingApprovals.size, 1);
    let thirdSettled = false;
    const third = h.request({ command: 'npm run check' }).then(result => { thirdSettled = true; return result; });
    await delay(20);
    assert.equal(h.aux.routes.length, 1, 'later approval cannot enter slot resolution while its predecessor is active');
    assert.equal(h.aux.calls.length, 1, 'queued cancellation cannot start a second provider stream on the same thread');
    assert.equal(h.aux.calls[0].streamFinished, undefined);
    assert.deepEqual(reviewed, ['npm test']);
    assert.equal(thirdSettled, false);
    assert.equal(h.controller._reviewChains.size, 1, 'the queued placeholder retains the predecessor barrier');
    assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
    stall.release();
    assert.deepEqual(await bounded(Promise.all([first, third]), 'serialized approvals did not resume'), [{ decision: 'accept' }, { decision: 'accept' }]);
    await until(() => h.controller._reviewChains.size === 0, 'serialized review chain cleaned up');
    assert.deepEqual(reviewed, ['npm test', 'npm run check'], 'cancelled approval never invokes the reviewer');
    assert.equal(h.aux.routes.length, 2);
    assert.equal(h.aux.calls.length, 2);
    assert.ok(h.aux.calls.every(call => call.streamFinished));
    assert.equal(h.controller.pendingApprovals.size, 0);
    assert.deepEqual(h.responses.slice().sort((a, b) => a.id - b.id), [
      { id: 1, result: { decision: 'accept' } },
      ...(cancellation === 'server resolved' ? [] : [{ id: 2, result: { decision: 'decline' } }]),
      { id: 3, result: { decision: 'accept' } },
    ]);
  });
});

test('timeout and reviewer revocation deny queued successors before abandoned streams settle', async t => {
  for (const termination of ['timeout', 'reviewer removed', 'reviewer broken']) await t.test(termination, async t => {
    const stall = stallFirst('beforeVerdict', true);
    t.after(stall.release);
    const h = approvalController(t, stall.options, { approvalTimeoutMs: termination === 'timeout' ? 50 : 2000 });
    const first = h.request({ command: 'npm test' });
    await bounded(stall.started, 'first review stream never started');
    const queued = h.request({ command: 'npm run lint' });
    const third = h.request({ command: 'npm run check' });
    assert.equal(h.controller.pendingApprovals.size, 3);
    if (termination === 'reviewer removed') h.controller.clearAuxReviewer(h.r);
    else if (termination === 'reviewer broken') h.controller.setAuxBroken(h.r, new Error('reviewer failed'));
    assert.deepEqual(await bounded(Promise.all([first, queued, third]), 'unavailable reviewer retained serialized approvals'), [
      { decision: 'decline' }, { decision: 'decline' }, { decision: 'decline' },
    ]);
    await until(() => h.controller._reviewChains.size === 0, 'cancelled placeholders cleaned up before provider settlement');
    assert.equal(h.controller.pendingApprovals.size, 0);
    assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
    if (termination === 'timeout') assert.match(h.r.initError, /approval review timeout/);
    assert.equal(h.aux.routes.length, 1, 'queued successors never enter slot resolution');
    assert.equal(h.aux.calls.length, 1);
    assert.equal(h.aux.calls[0].streamFinished, undefined);
    assert.deepEqual(await bounded(h.request(), 'unavailable approval did not deny promptly'), { decision: 'decline' });
    assert.equal(h.aux.routes.length, 1);
    const expected = [1, 2, 3, 4].map(id => ({ id, result: { decision: 'decline' } }));
    assert.deepEqual(h.responses, expected);
    stall.release();
    await bounded(stall.settled, 'late provider rejection never settled');
    await until(() => h.aux.calls[0].streamFinished, 'abandoned stream closed');
    await delay(0);
    assert.deepEqual(h.responses, expected, 'late rejection cannot duplicate any approval reply');
    assert.equal(h.aux.calls.length, 1);
    assert.equal(h.controller._reviewChains.size, 0);
  });
});

test('revoking a reviewer also denies serialized reviews that have not started', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const h = approvalController(t, { beforeVerdict: () => gate });
  const first = h.request();
  await until(() => h.aux.calls[0]?.streamStarted, 'first review stream');
  const queued = h.request();
  assert.equal(h.controller.pendingApprovals.size, 2);
  h.controller.clearAuxReviewer(h.r);
  assert.deepEqual(await Promise.all([first, queued]), [{ decision: 'decline' }, { decision: 'decline' }]);
  release();
  await until(() => h.controller._reviewChains.size === 0, 'old chain settled');
  assert.equal(h.aux.calls.length, 1);
  assert.equal(h.responses.length, 2);
});


test('unavailable reviewers deny compatibility approvals with no review invocation', async t => {
  const h = approvalController(t);
  let calls = 0;
  h.controller.clearAuxReviewer(h.r);
  h.controller.reviewer = { review() { calls++; throw new Error('unavailable reviewer invoked'); } };
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval']) {
    const legacy = !method.startsWith('item/');
    const params = { fileChanges: { 'hello.txt': { kind: 'update' } }, ...(legacy ? { threadId: null, conversationId: h.tid } : {}) };
    const expected = legacy ? { decision: { denied: { rejection: 'Denied by policy' } } } : { decision: 'decline' };
    assert.deepEqual(await h.request(params, method), expected);
  }
  assert.equal(calls, 0);
  assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
  assert.equal(h.controller.effectiveApprovalPolicy(), 'on-request');
});

test('dependency loss during slot resolution or call preparation stops further model work', async t => {
  for (const phase of ['beforeResolve', 'beforePrepare']) await t.test(phase, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const h = approvalController(t, { [phase]: () => gate });
    const pending = h.request();
    await until(() => phase === 'beforeResolve' ? h.aux.routes.length === 1 : h.aux.calls.length === 1, 'blocked review initialization');
    h.controller.clearAuxReviewer(h.r);
    assert.deepEqual(await pending, { decision: 'decline' });
    release();
    await until(() => h.controller._reviewChains.size === 0, 'obsolete initialization completed');
    assert.equal(h.aux.calls.length, phase === 'beforeResolve' ? 0 : 1);
    assert.equal(h.aux.calls.some(call => call.streamStarted), false);
    assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
  });
});

for (const install of JSON.parse(process.env.DSH_TEST_INSTALLS || '[]')) {
  test('installed Cordis reinitialization recovers timed-out stdio approvals before abandoned streams settle', async t => {
    const { createRequire } = require('node:module');
    const { pathToFileURL } = require('node:url');
    const anchor = createRequire(path.join(install, 'package.json'));
    const { Context, Service } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
    const f = fixture();
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = f.codexHome;
    t.after(() => { process.env.CODEX_HOME = previousHome; });
    const stall = stallFirst('beforeVerdict', true);
    t.after(stall.release);
    const aux = auxiliary(stall.options);
    for (const service of Object.values(aux.services)) service[Service.tracker] = {};
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const tools = new Map();
    ctx.provide('tools', { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } });
    ctx.provide('auxiliaryModel', aux.services.auxiliaryModel);
    const removeLlm = ctx.provide('llm', aux.services.llm);
    await ctx.plugin(plugin, { workspaceRoots: [f.cwd], launcher: process.execPath, launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], approvalTimeoutMs: 30 }).await();
    const status = async () => (await tools.get('codex_status').execute({})).approval_mode;
    await until(async () => await status() === 'dsh-auxiliary-review', 'initial Cordis reviewer');
    const run = threadId => tools.get('codex_run').execute({ prompt: '{"mode":"approval"}', wait_seconds: 2, ...(threadId ? { thread_id: threadId } : {}) });
    const pending = run();
    await bounded(stall.started, 'stdio review never started');
    const first = await bounded(pending, 'timed-out stdio approval waited for provider', 1000);
    assert.equal(first.latest_message, 'approval response: {"decision":"decline"}');
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    const denied = await bounded(run(first.thread_id), 'unavailable approval did not deny', 1000);
    assert.equal(denied.latest_message, 'approval response: {"decision":"decline"}');
    assert.equal(aux.calls.length, 1, 'timeout does not retry without service reinitialization');
    await removeLlm();
    ctx.provide('llm', aux.services.llm);
    await until(async () => await status() === 'dsh-auxiliary-review', 'Cordis reviewer reinitialized after timeout');
    assert.equal(aux.binds.length, 2);
    const recovered = await bounded(run(first.thread_id), 'reinitialized reviewer blocked by abandoned stream', 1000);
    assert.equal(recovered.latest_message, 'approval response: {"decision":"accept"}');
    assert.equal(aux.calls.length, 2);
    assert.equal(aux.calls[0].streamFinished, undefined, 'recovery precedes abandoned stream settlement');
    stall.release();
    await bounded(stall.settled, 'late provider rejection never settled');
    await until(() => aux.calls[0].streamFinished, 'abandoned stdio review closed');
    await delay(0);
    assert.equal(await status(), 'dsh-auxiliary-review', 'late rejection cannot break the new Cordis reviewer');
  });

  test('installed Cordis auxiliary removal and replacement keep tools active and approvals unavailable until ready', async t => {
    const { createRequire } = require('node:module');
    const { pathToFileURL } = require('node:url');
    const anchor = createRequire(path.join(install, 'package.json'));
    const { Context, Service, symbols } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
    const f = fixture();
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const tools = new Map();
    ctx.provide('tools', { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } });
    await ctx.plugin(plugin, { workspaceRoots: [f.cwd], launcher: process.execPath }).await();
    const status = async () => (await tools.get('codex_status').execute({})).approval_mode;
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    const aux = auxiliary();
    for (const service of Object.values(aux.services)) service[Service.tracker] = {};
    let removeLlm = ctx.provide('llm', aux.services.llm);
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    let removeAuxiliary = ctx.provide('auxiliaryModel', aux.services.auxiliaryModel);
    await until(async () => await status() === 'dsh-auxiliary-review', 'Cordis reviewer initialized');
    const first = ctx.get('llm'), second = ctx.get('llm');
    assert.notEqual(first, second);
    assert.equal(first[symbols.original], second[symbols.original]);
    await removeLlm();
    await until(async () => await status() === 'dsh-auxiliary-unavailable', 'Cordis service removal');
    assert.equal(tools.size, 6);
    removeLlm = ctx.provide('llm', aux.services.llm);
    await until(async () => await status() === 'dsh-auxiliary-review', 'Cordis reviewer reactivated');
    ctx.set('llm', auxiliary().services.llm);
    await until(async () => await status() === 'dsh-auxiliary-unavailable', 'Cordis service target changed');
    ctx.set('llm', aux.services.llm);
    assert.equal(await status(), 'dsh-auxiliary-unavailable');
    await removeLlm();
    removeLlm = ctx.provide('llm', aux.services.llm);
    await until(async () => await status() === 'dsh-auxiliary-review', 'Cordis service reinitialized');
    const broken = auxiliary({ invalidSlot: true });
    await removeAuxiliary();
    removeAuxiliary = ctx.provide('auxiliaryModel', broken.services.auxiliaryModel);
    await until(async () => broken.binds.length === 1 && await status() === 'dsh-auxiliary-unavailable', 'Cordis invalid replacement');
    const replacement = auxiliary();
    await removeAuxiliary();
    removeAuxiliary = ctx.provide('auxiliaryModel', replacement.services.auxiliaryModel);
    await until(async () => await status() === 'dsh-auxiliary-review', 'Cordis healthy replacement');
    await removeAuxiliary();
    await until(async () => await status() === 'dsh-auxiliary-unavailable', 'Cordis final removal');
    assert.equal(tools.size, 6);
  });
}


test('service identity changes revoke pending approvals and restored services do not silently recover', async t => {
  for (const name of ['auxiliaryModel', 'llm']) await t.test(name, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const h = approvalController(t, { beforeVerdict: () => gate });
    const pending = h.request();
    await until(() => h.aux.calls[0]?.streamStarted, 'review stream');
    const original = h.ctx.ctx.get(name);
    h.ctx.activate({ [name]: auxiliary().services[name] });
    await until(() => h.responses.length === 1, 'service replacement revokes approval');
    assert.deepEqual(await pending, { decision: 'decline' });
    assert.equal(h.controller.auxState, 'broken');
    h.ctx.activate({ [name]: original });
    release();
    await until(() => h.controller._reviewChains.size === 0, 'stale service verdict settled');
    assert.deepEqual(await h.request(), { decision: 'decline' });
    assert.equal(h.aux.calls.length, 1);
    assert.deepEqual(h.responses.map(m => m.result), [{ decision: 'decline' }, { decision: 'decline' }]);
  });
});

test('lost service capabilities deny before review and require reinitialization', async t => {
  const h = approvalController(t);
  let reviews = 0;
  const review = h.r.review;
  h.r.review = (...args) => { reviews++; return review(...args); };
  const llm = h.aux.services.llm;
  const prepare = llm.prepareCall;
  delete llm.prepareCall;
  assert.deepEqual(await h.request(), { decision: 'decline' });
  assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-unavailable');
  llm.prepareCall = prepare;
  assert.deepEqual(await h.request(), { decision: 'decline' });
  assert.equal(reviews, 0);
  assert.equal(h.aux.calls.length, 0);
});

test('approval deadlines detach uncooperative slot, preparation and stream work before late settlement', async t => {
  for (const phase of ['beforeResolve', 'beforePrepare', 'beforeVerdict', 'afterFinish', 'streamCleanup']) {
    for (const rejectLate of [false, true]) await t.test(phase + (rejectLate ? ' rejects late' : ' allows late'), async t => {
      const stall = stallFirst(phase, rejectLate);
      t.after(stall.release);
      const h = approvalController(t, stall.options, { approvalTimeoutMs: 15 });
      const review = h.r.review.bind(h.r);
      let reviewPromise;
      h.r.review = args => (reviewPromise = review(args));
      const pending = h.request();
      await bounded(stall.started, 'review phase never started');
      const queued = h.request();
      assert.deepEqual(await bounded(Promise.all([pending, queued]), 'approval deadline retained active or serialized requests'), [{ decision: 'decline' }, { decision: 'decline' }]);
      assert.equal((await bounded(reviewPromise, 'reviewer retained its reservation after timeout')).allow, false);
      assert.equal(h.controller.pendingApprovals.size, 0);
      await until(() => h.controller._reviewChains.size === 0, 'timed-out chain released');
      assert.equal(h.controller.auxState, 'broken');
      assert.equal(h.controller.report(h.tid).approval_mode, 'dsh-auxiliary-unavailable');
      assert.match(h.r.initError, /approval review timeout/);
      const calls = h.aux.calls.length;
      assert.deepEqual(await h.request(), { decision: 'decline' });
      assert.equal(h.aux.calls.length, calls, 'timeout does not retry the next approval');
      const next = reviewer(t);
      h.controller.setAuxReviewer(next.r);
      assert.deepEqual(await bounded(h.request(), 'reactivated reviewer blocked by timed-out work'), { decision: 'accept' });
      assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
      const expected = h.responses.slice();
      stall.release();
      await bounded(stall.settled, 'late provider work never settled');
      await delay(0);
      assert.deepEqual(h.responses, expected, 'late outcomes cannot produce another reply');
      assert.equal(h.aux.calls.length, calls, 'abandoned work cannot advance to another call');
      assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review', 'late rejection cannot break the replacement');
    });
  }
});

test('turn interruption detaches uncooperative review phases without poisoning the next approval', async t => {
  for (const phase of ['beforeResolve', 'beforePrepare', 'beforeVerdict', 'afterFinish', 'streamCleanup']) {
    for (const rejectLate of [false, true]) await t.test(phase + (rejectLate ? ' rejects late' : ' allows late'), async t => {
      const stall = stallFirst(phase, rejectLate);
      t.after(stall.release);
      const h = approvalController(t, stall.options, { approvalTimeoutMs: 2000 });
      const pending = h.request();
      await bounded(stall.started, 'review phase never started');
      await h.controller._interruptTurn(h.tid, 'review-turn');
      assert.deepEqual(await bounded(pending, 'interrupted approval waited for the provider'), { decision: 'decline' });
      assert.equal(h.controller.pendingApprovals.size, 0);
      assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
      assert.deepEqual(await bounded(h.request(), 'next approval waited for abandoned work'), { decision: 'accept' });
      assert.equal(h.r.available, true);
      const calls = h.aux.calls.length;
      const expected = h.responses.slice();
      stall.release();
      await bounded(stall.settled, 'late provider work never settled');
      await delay(0);
      assert.deepEqual(h.responses, expected);
      assert.equal(h.aux.calls.length, calls);
      assert.equal(h.controller.auxModeLabel(), 'dsh-auxiliary-review');
    });
  }
});

test('caller signals detach every uncooperative phase and preserve reviewer availability', async t => {
  for (const phase of ['beforeResolve', 'beforePrepare', 'beforeVerdict', 'afterFinish', 'streamCleanup']) {
    for (const rejectLate of [false, true]) await t.test(phase + (rejectLate ? ' rejects late' : ' settles late'), async t => {
      const stall = stallFirst(phase, rejectLate);
      t.after(stall.release);
      const h = reviewer(t, stall.options, { approvalTimeoutMs: 2000 });
      const ctrl = new AbortController();
      const pending = h.review({ externalSignal: ctrl.signal });
      await bounded(stall.started, 'review phase never started');
      ctrl.abort(new Error('caller cancelled'));
      assert.equal((await bounded(pending, 'caller cancellation waited for the provider')).allow, false);
      assert.equal(h.r.available, true);
      assert.equal(h.r.initError, null);
      assert.equal((await bounded(h.review(), 'next review waited for abandoned provider work')).allow, true);
      const counts = [h.aux.routes.length, h.aux.calls.length];
      stall.release();
      await bounded(stall.settled, 'late provider work never settled');
      await delay(0);
      assert.deepEqual([h.aux.routes.length, h.aux.calls.length], counts);
      assert.equal(h.r.available, true, 'late rejection cannot poison the reviewer after cancellation');
    });
  }
});

test('caller cancellation before a scheduled phase starts prevents provider entry', async t => {
  for (const phase of ['slot', 'preparation', 'stream']) await t.test(phase, async t => {
    const ctrl = new AbortController();
    const cancelSoon = () => queueMicrotask(() => ctrl.abort(new Error('cancelled before provider entry')));
    const options = phase === 'preparation' ? { model: { get provider() { cancelSoon(); return 'fake'; }, model: 'auxiliary' } } : {};
    const h = reviewer(t, options);
    if (phase === 'stream') {
      const prepare = h.aux.services.llm.prepareCall;
      h.aux.services.llm.prepareCall = async (...args) => {
        const prepared = await prepare(...args);
        return { ...prepared, get config() { cancelSoon(); return prepared.config; } };
      };
    }
    const pending = h.review({ externalSignal: ctrl.signal });
    if (phase === 'slot') cancelSoon();
    assert.equal((await bounded(pending, 'cancelled phase never settled')).allow, false);
    assert.equal(h.aux.routes.length, phase === 'slot' ? 0 : 1);
    assert.equal(h.aux.calls.length, phase === 'stream' ? 1 : 0);
    assert.equal(h.aux.calls.some(call => call.streamStarted), false);
    assert.equal(h.r.available, true);
    assert.equal((await bounded(h.review(), 'later review failed after pre-entry cancellation')).allow, true);
  });
});

test('caller cancellation removes a queued global reservation before any provider stage starts', async t => {
  const releases = [];
  const h = reviewer(t, { async beforeVerdict() {
    if (releases.length < 2) await new Promise(resolve => { releases.push(resolve); });
  } });
  t.after(() => { for (const release of releases) release(); });
  const active = [h.review(), h.review()];
  await until(() => releases.length === 2, 'both review reservations occupied');
  const ctrl = new AbortController();
  const queued = h.review({ externalSignal: ctrl.signal });
  const next = h.review();
  ctrl.abort(new Error('caller cancelled while queued'));
  assert.equal((await bounded(queued, 'queued cancellation waited for a reservation')).allow, false);
  assert.equal(h.aux.routes.length, 2);
  assert.equal(h.aux.calls.length, 2);
  releases[0]();
  assert.equal((await bounded(next, 'cancelled queue entry blocked the next reservation')).allow, true);
  assert.equal(h.aux.routes.length, 3, 'cancelled queue entry never starts slot resolution');
  assert.equal(h.aux.calls.length, 3);
  releases[1]();
  assert.deepEqual((await Promise.all(active)).map(result => result.allow), [true, true]);
  assert.equal(h.r.available, true);
});

test('cancelled review reservations release once and preserve the live concurrency limit after late rejections', async t => {
  const releases = [];
  let entered = 0;
  const h = reviewer(t, { async beforeVerdict() {
    const index = entered++;
    if (index >= 4) return;
    await new Promise(resolve => { releases[index] = resolve; });
    if (index < 2) throw new Error('abandoned provider rejects late');
  } });
  t.after(() => { for (const release of releases) release(); });
  const controllers = [new AbortController(), new AbortController()];
  const abandoned = controllers.map(ctrl => h.review({ externalSignal: ctrl.signal }));
  await until(() => entered === 2, 'two review reservations');
  const live = [h.review(), h.review()];
  const queued = h.review();
  await delay(10);
  assert.equal(entered, 2, 'the remaining reviews queue behind two live reservations');
  for (const ctrl of controllers) ctrl.abort(new Error('caller cancelled'));
  assert.deepEqual((await bounded(Promise.all(abandoned), 'cancellation retained reservations')).map(result => result.allow), [false, false]);
  await until(() => entered === 4, 'new live reservations replace cancelled reviews');
  releases[0](); releases[1]();
  await delay(20);
  assert.equal(entered, 4, 'late settlement must not release either reservation twice');
  releases[2]();
  assert.equal((await bounded(queued, 'queued review never acquired the released reservation')).allow, true);
  releases[3]();
  assert.deepEqual((await Promise.all(live)).map(result => result.allow), [true, true]);
  assert.equal(h.r.available, true);
  assert.equal((await h.review()).allow, true);
});

test('review deadlines settle queued reservations while an earlier provider ignores abort', async t => {
  const stall = stallFirst('beforeVerdict', true);
  t.after(stall.release);
  const h = reviewer(t, stall.options);
  const otherStall = new Promise(() => {});
  let calls = 0;
  const firstBlock = stall.options.beforeVerdict;
  stall.options.beforeVerdict = () => ++calls === 1 ? firstBlock() : otherStall;
  const active = [h.review({ timeoutMs: 30 }), h.review({ timeoutMs: 2000 })];
  await bounded(stall.started, 'first active stream');
  const queued = h.review({ timeoutMs: 2000 });
  const results = await bounded(Promise.all([...active, queued]), 'timeout retained active or queued reservations');
  assert.deepEqual(results.map(result => result.allow), [false, false, false]);
  assert.equal(calls, 2, 'queued review never calls the unavailable provider');
  assert.equal(h.r.available, false);
  assert.match(h.r.initError, /approval review timeout/);
  stall.release();
  await delay(20);
  assert.equal(h.r.available, false);
});
