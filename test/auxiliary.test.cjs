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
  assert.equal((await status()).approval_mode, 'local-deterministic-sandbox');
  const aux = auxiliary();
  ctx.activate({ auxiliaryModel: aux.services.auxiliaryModel });
  assert.equal((await status()).approval_mode, 'local-deterministic-sandbox');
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
  const rpc = h.transcript();
  for (const msg of rpc.filter(m => ['thread/start', 'turn/start'].includes(m.method))) assert.equal(msg.params.approvalPolicy, 'on-request');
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

test('broken auxiliary mode rejects even an allowlisted command without deterministic fallback', async t => {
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
  const aux = auxiliary({ beforeVerdict: () => verdictGate });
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
  releaseVerdict();
  await until(() => aux.calls[0].streamFinished && h.controller._reviewChains.size === 0, 'delayed review settled');
  // A round trip ensures the mock logged any earlier response before we count it.
  await h.client.call('thread/turns/list', { threadId: tid, limit: 1 });
  assert.deepEqual(replies().map(m => m.result), [{ decision: 'decline' }]);
  assert.equal(aux.calls.length, 1);
});
