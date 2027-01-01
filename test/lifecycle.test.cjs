'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness, AppServerClient, Controller, plain, until, fixture, context, delay } = require('./helpers.cjs');
const plugin = require('../index.cjs');
async function start(h, task = {}, tid) {
  tid ||= await h.controller.startThread({});
  const turn = await h.controller.startTurnForThread(tid, { prompt: JSON.stringify(task) });
  await h.controller.waitForTurn(tid, turn, 2);
  return h.controller.report(tid, turn);
}
function questionHarness(t) {
  const f = fixture();
  // Exercise Controller questions independently of plugin configuration and the caller's environment.
  const config = { workspaceRoots: [f.cwd], sandbox: 'workspace-write', networkAccess: true };
  const client = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0', defaultCwd: f.cwd,
    prefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], env: f.workerEnv });
  const controller = new Controller({ config, client });
  t.after(() => { controller.dispose(); client.dispose(); });
  return { ...f, controller, client, transcript() {
    const file = path.join(f.codexHome, 'rpc.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map(JSON.parse) : [];
  } };
}
function noInjectedFields(value) {
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    assert.ok(!/^(?:baseInstructions|developerInstructions|systemPrompt|base_instructions|developer_instructions|instructions_file|dynamicTools|history|messages)$/.test(k), 'unexpected Codex injection field: ' + k);
    noInjectedFields(v);
  }
}

test('stdio lifecycle: exact prompt, explicit turn sandbox, continuation, early events and deduplicated output', async t => {
  const h = harness(t);
  const first = await start(h, { mode: 'output' });
  assert.equal(first.status, 'completed');
  assert.equal(first.commands_run, 1);
  assert.equal(first.command_results.length, 1);
  assert.equal(first.command_results[0].status, 'completed');
  assert.equal(first.command_results[0].exit_code, 0);
  assert.equal(first.command_results[0].output_truncated, true);
  assert.ok(first.command_results[0].output.endsWith('\nend'));
  assert.equal(first.file_changes.length, 1);
  assert.equal(first.file_changes[0].kind, 'update');
  const second = await start(h, { early: true }, first.thread_id);
  assert.equal(second.status, 'completed');
  assert.equal(second.latest_message, 'mock completed');
  assert.notEqual(first.turn_id, second.turn_id);
  assert.equal(h.transcript().filter(m => m.method === 'thread/start').length, 1);
  assert.equal(h.transcript().filter(m => m.method === 'thread/resume').length, 0);
  const turns = h.transcript().filter(m => m.method === 'turn/start');
  for (const m of turns) {
    noInjectedFields(m.params);
    assert.deepEqual(m.params.sandboxPolicy.writableRoots, [h.cwd]);
    assert.equal(m.params.sandboxPolicy.networkAccess, true);
    assert.equal(m.params.approvalPolicy, 'on-request');
  }
  assert.equal(turns[0].params.input[0].text, JSON.stringify({ mode: 'output' }));
  for (const m of h.transcript().filter(m => m.method)) noInjectedFields(m.params);
});

test('turn/start failure retains prior turn output and the thread remains usable', async t => {
  const h = harness(t);
  const first = await start(h, { mode: 'output' });
  h.control({ failStart: true });
  await assert.rejects(() => h.controller.startTurnForThread(first.thread_id, { prompt: 'next' }), /synthetic turn\/start failure/);
  const after = h.controller.report(first.thread_id);
  assert.equal(after.turn_id, first.turn_id);
  assert.equal(after.status, 'completed');
  assert.deepEqual(after.command_results, first.command_results);
  assert.equal(after.latest_message, first.latest_message);
  h.control({});
  assert.equal((await start(h, {}, first.thread_id)).status, 'completed');
});

test('failed turn reports its error, clears pending questions and can continue', async t => {
  const h = questionHarness(t);
  const first = await start(h, { mode: 'failed' });
  await until(() => h.controller.report(first.thread_id).status === 'failed', 'failed completion');
  const failed = h.controller.report(first.thread_id);
  assert.equal(failed.error, 'synthetic turn failure');
  assert.equal(failed.latest_message, 'partial result before failure');
  assert.equal(h.controller.threads.get(first.thread_id).activeTurnId, null);
  assert.equal(h.controller.pendingFor(first.thread_id).length, 0);
  await until(() => h.transcript().some(m => m.result?.answers), 'mock received terminal question cleanup');
  assert.deepEqual(h.transcript().filter(m => m.result?.answers).map(m => m.result), [{ answers: {} }]);
  const next = await start(h, {}, first.thread_id);
  assert.equal(next.status, 'completed');
  assert.notEqual(next.turn_id, failed.turn_id);
  assert.equal(next.error, undefined);
  assert.equal(next.pending_requests, undefined);
  assert.equal(next.latest_message, 'mock completed');
});

test('failed completion before the turn/start response retains its error', async t => {
  const h = harness(t);
  const first = await start(h, { mode: 'failed', early: true });
  assert.equal(first.status, 'failed');
  assert.equal(first.error, 'synthetic turn failure');
  assert.equal(first.latest_message, 'partial result before failure');
  assert.equal(h.controller.pendingFor(first.thread_id).length, 0);
  const next = await start(h, {}, first.thread_id);
  assert.equal(next.status, 'completed');
  assert.equal(next.error, undefined);
});

test('app-server crash resumes the persisted thread in the next process generation', async t => {
  const h = harness(t);
  const first = await start(h, { mode: 'crash' });
  await until(() => h.client.proc === null, 'crash exit');
  assert.equal(h.controller.report(first.thread_id).status, 'interrupted');
  assert.equal((await start(h, {}, first.thread_id)).status, 'completed');
  assert.equal(h.client.generation, 2);
  const resumes = h.transcript().filter(m => m.method === 'thread/resume');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].params.threadId, first.thread_id);
  assert.equal(resumes[0].params.excludeTurns, true);
  for (const m of h.transcript().filter(m => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) assert.equal(m.params.approvalPolicy, 'on-request');
});

test('fresh controller resumes across plugin restart, recovers cwd and hydrates results', async t => {
  const h = harness(t);
  const first = await start(h, { mode: 'output' });
  h.controller.dispose(); h.client.dispose();
  await delay(100);
  const client = new AppServerClient({ launcher: process.execPath, prefixArgs: h.config.launcherPrefixArgs, fixedVersion: '0.179.0', defaultCwd: h.cwd, extraArgs: h.config.extraArgs });
  const controller = new Controller({ config: { ...h.config, workspaceRoots: [h.root] }, client });
  t.after(() => { controller.dispose(); client.dispose(); });
  await controller.ensureLoaded(first.thread_id);
  const recovered = controller.report(first.thread_id);
  assert.equal(recovered.cwd, h.cwd);
  assert.equal(recovered.latest_message, 'output complete');
  assert.equal(recovered.commands_run, 1);
  assert.equal(recovered.file_changes.length, 1);
  await assert.rejects(() => controller.ensureLoaded('missing-thread'), /cannot be resumed/);
  const id = await controller.startTurnForThread(first.thread_id, { prompt: 'continue after restart' });
  await controller.waitForTurn(first.thread_id, id, 2);
  assert.equal(controller.report(first.thread_id).status, 'completed');
});

test('concurrent resume calls are deduplicated; steer and interrupt act on the active turn', async t => {
  const h = harness(t);
  const first = await start(h);
  h.controller.threads.get(first.thread_id).loaded = false;
  await Promise.all([h.controller.ensureLoaded(first.thread_id), h.controller.ensureLoaded(first.thread_id)]);
  assert.equal(h.transcript().filter(m => m.method === 'thread/resume').length, 1);
  const held = await h.controller.startTurnForThread(first.thread_id, { prompt: '{"mode":"hold"}' });
  await assert.rejects(() => h.controller.startTurnForThread(first.thread_id, { prompt: 'busy' }), /already has an active turn/);
  await h.controller.steer(first.thread_id, 'finish now');
  await h.controller.waitForTurn(first.thread_id, held, 2);
  assert.equal(h.controller.report(first.thread_id).latest_message, 'finish now');
  const next = await h.controller.startTurnForThread(first.thread_id, { prompt: '{"mode":"hold"}' });
  const ignored = await h.controller.interruptExpectedTurn(first.thread_id, held);
  assert.equal(ignored.interrupted, false);
  assert.equal(h.controller.threads.get(first.thread_id).activeTurnId, next);
  const interrupted = await h.controller.interruptNow(first.thread_id);
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.turn_id, next);
  assert.equal(h.controller.report(first.thread_id).status, 'interrupted');
});

test('questions preserve metadata, validate the entire answer set and redact secret replies', async t => {
  const h = questionHarness(t);
  const questions = [
    { id: 'choice', header: 'Choose', question: 'Which?', options: [{ label: 'Exact label', description: 'option detail' }], isOther: false, isSecret: false },
    { id: 'secret', header: 'Secret', question: 'Synthetic value?', options: [], isOther: true, isSecret: true },
  ];
  const result = await start(h, { mode: 'question', questions });
  assert.equal(result.status, 'waitingForInput');
  const pending = result.pending_requests[0];
  assert.equal(pending.is_blocking, true);
  assert.deepEqual(plain(pending.questions), questions);
  assert.throws(() => h.controller.respond(pending.request_id, {}), /missing answer/);
  for (const answers of [
    null, [], new Date(), Object.assign(Object.create({ inherited: true }), { choice: 'Exact label', secret: 'value' }),
    Object.assign(Object.create(Object.create(null)), { choice: 'Exact label', secret: 'value' }),
    { choice: 'Exact label' }, { choice: 'wrong', secret: 'synthetic-secret' },
    { choice: ['Exact label', 'another'], secret: 'synthetic-secret' },
    { choice: 'Exact label', secret: 123 }, { choice: 'Exact label', secret: [] },
    { choice: 'Exact label', secret: '' },
    { choice: 'Exact label', secret: 'synthetic-secret', unknown: 'extra' },
    ...['__proto__', 'constructor', 'prototype'].map((key) => JSON.parse(`{"choice":"Exact label","secret":"value","${key}":"extra"}`)),
  ]) assert.throws(() => h.controller.respond(pending.request_id, answers));
  assert.equal(h.controller.pendingFor(result.thread_id).length, 1);
  await h.controller.respond(pending.request_id, { choice: 'Exact label', secret: 'synthetic-secret' });
  assert.throws(() => h.controller.respond(pending.request_id, {}), /already answered/);
  await h.controller.waitForTurn(result.thread_id, result.turn_id, 2);
  const final = h.controller.report(result.thread_id);
  assert.equal(final.status, 'completed');
  assert.equal(final.latest_message, 'answers accepted: choice,secret');
  assert.ok(!JSON.stringify(final).includes('synthetic-secret'));
  assert.ok(!JSON.stringify(h.transcript()).includes('synthetic-secret'));
});

test('automatic empty answers require the expected live question and are delivered exactly once', async t => {
  const h = questionHarness(t);
  const result = await start(h, { mode: 'question', questions: [{ id: 'q', question: 'Choose', options: [{ label: 'Exact label' }] }] });
  const requestId = result.pending_requests[0].request_id;
  assert.throws(() => h.controller.respondEmpty(requestId), /expected thread and turn/);
  assert.throws(() => h.controller.respondEmpty(requestId, 'other-thread', result.turn_id), /expected thread and turn/);
  assert.throws(() => h.controller.respondEmpty(requestId, result.thread_id, 'other-turn'), /expected thread and turn/);
  assert.equal(await h.controller.respondEmpty(requestId, result.thread_id, result.turn_id), result.thread_id);
  assert.equal(h.controller.pendingFor(result.thread_id).length, 0);
  assert.throws(() => h.controller.respondEmpty(requestId, result.thread_id, result.turn_id), /already answered/);
  await h.controller.waitForTurn(result.thread_id, result.turn_id, 2);
  assert.equal(h.controller.report(result.thread_id).status, 'completed');
  assert.deepEqual(h.transcript().filter(m => m.result?.answers).map(m => m.result), [{ answers: {} }]);
});

test('question delivery rejects stale lifecycle state and retains requests after delivery failure', async t => {
  const h = questionHarness(t);
  const result = await start(h, { mode: 'question', questions: [{ id: 'q', question: 'Choose', options: [{ label: 'Exact label' }] }] });
  const requestId = result.pending_requests[0].request_id;
  const entry = h.controller.requests.get(requestId);
  const state = h.controller.threads.get(result.thread_id);
  const automatic = () => h.controller.respondEmpty(requestId, result.thread_id, result.turn_id);
  const manual = () => h.controller.respond(requestId, { q: 'Exact label' });
  for (const [target, key, value] of [
    [entry, 'proc', {}], [entry, 'gen', entry.gen - 1],
    [h.client, 'disposed', true], [state, 'loaded', false], [state, 'loadedGen', -1],
    [state, 'turnId', 'new-turn'], [state, 'activeTurnId', 'new-turn'],
    [state, 'status', 'completed'], [entry, 'method', 'unexpected-method'],
  ]) {
    const old = target[key];
    target[key] = value;
    try {
      assert.throws(automatic, /restarted or closed|stale/);
      assert.throws(manual, /restarted or closed|stale/);
      assert.equal(h.controller.requests.get(requestId), entry);
    } finally { target[key] = old; }
  }
  for (const [key, value] of [['killed', true], ['exitCode', 0]]) {
    const old = h.client.proc[key];
    h.client.proc[key] = value;
    try {
      assert.throws(automatic, /restarted or closed/);
      assert.throws(manual, /restarted or closed/);
      assert.equal(h.controller.requests.get(requestId), entry);
    } finally { h.client.proc[key] = old; }
  }
  const respondTo = h.client.respondToConfirmed;
  for (const deliver of [() => false, () => { throw new Error('synthetic answer write failure'); }]) {
    h.client.respondToConfirmed = deliver;
    try {
      await assert.rejects(automatic, /restarted or closed|synthetic answer write failure/);
      await assert.rejects(manual, /restarted or closed|synthetic answer write failure/);
      assert.equal(h.controller.requests.get(requestId), entry);
    } finally { h.client.respondToConfirmed = respondTo; }
  }
  assert.deepEqual(h.transcript().filter(m => m.result?.answers), []);
  h.controller.lifetimeCtrl.abort(new Error('synthetic disposal'));
  assert.throws(automatic, /restarted or closed/);
  assert.throws(manual, /restarted or closed/);
  assert.equal(h.controller.requests.get(requestId), entry);
  h.controller.dispose();
  assert.throws(automatic, /unknown or already answered/);
});

test('manual question answers reject prototype question ids', async t => {
  const h = questionHarness(t);
  for (const id of ['__proto__', 'constructor', 'prototype']) {
    const result = await start(h, { mode: 'question', questions: [{ id, question: 'Synthetic question' }] });
    assert.throws(() => h.controller.respond(result.pending_requests[0].request_id, JSON.parse(`{"${id}":"value"}`)), /invalid question id/);
    await h.controller.interruptNow(result.thread_id);
  }
});

test('question cleanup on interrupt and stale process answers cannot be sent', async t => {
  const h = questionHarness(t);
  const result = await start(h, { mode: 'question', questions: [{ id: 'q', question: 'q' }] });
  const pending = result.pending_requests[0];
  const entry = h.controller.requests.get(pending.request_id);
  entry.proc = {};
  assert.throws(() => h.controller.respond(pending.request_id, { q: 'value' }), /restarted or closed/);
  await h.controller.interruptNow(result.thread_id);
  assert.equal(h.controller.pendingFor(result.thread_id).length, 0);
});

function publicHarness(t) {
  const f = fixture();
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const ctx = context();
  plugin.apply(ctx.ctx, { workspaceRoots: [f.cwd], launcher: process.execPath, launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')] });
  t.after(() => { ctx.dispose(); process.env.CODEX_HOME = old; });
  const call = (name, args = {}, signal) => ctx.tools.get('codex_' + name).execute(args, { signal });
  const transcript = () => { const p = path.join(f.codexHome, 'rpc.jsonl'); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; };
  return { ...f, call, transcript };
}

test('public cancellation while a foreign turn is active does not send an interrupt', async t => {
  const h = publicHarness(t);
  const first = await h.call('run', { prompt: '{"mode":"hold"}', wait_seconds: 0 });
  fs.writeFileSync(path.join(h.codexHome, 'control.json'), '{"listDelay":80}');
  const abort = new AbortController();
  const cancelled = h.call('run', { thread_id: first.thread_id, prompt: 'cancelled attempt' }, abort.signal);
  await until(() => h.transcript().some(m => m.method === 'thread/turns/list'));
  abort.abort(new Error('synthetic cancellation'));
  assert.equal((await cancelled).status, 'aborted');
  assert.equal(h.transcript().filter(m => m.method === 'turn/interrupt').length, 0);
  await h.call('interrupt', { thread_id: first.thread_id });
});

test('public cancellation after starting its own turn interrupts exactly that turn', async t => {
  const h = publicHarness(t);
  const abort = new AbortController();
  const running = h.call('run', { prompt: '{"mode":"hold"}', wait_seconds: 2 }, abort.signal);
  const status = await until(async () => (await h.call('status')).threads.find(s => s.status === 'inProgress'));
  abort.abort(new Error('synthetic cancellation'));
  assert.equal((await running).status, 'aborted');
  // Cancellation may return before the child has read a fire-and-forget interrupt.
  await until(() => h.transcript().some(m => m.method === 'turn/interrupt'), 'mock received owned interrupt');
  const interrupts = h.transcript().filter(m => m.method === 'turn/interrupt');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].params.turnId, status.turn_id);
});

test('real stdio approvals fail closed without auxiliary services', async t => {
  const h = harness(t);
  for (const [method, params, expected] of [
    ['item/commandExecution/requestApproval', { command: 'npm test' }, { decision: 'decline' }],
    ['item/fileChange/requestApproval', { fileChanges: { 'hello.txt': { kind: 'update', diff: '+new' } } }, { decision: 'decline' }],
    ['execCommandApproval', { command: 'npm test' }, { decision: { denied: { rejection: 'Denied by policy' } } }],
    ['applyPatchApproval', { fileChanges: { 'hello.txt': { kind: 'update' } } }, { decision: { denied: { rejection: 'Denied by policy' } } }],
  ]) {
    const result = await start(h, { mode: 'approval', method, params });
    assert.equal(result.latest_message, 'approval response: ' + JSON.stringify(expected));
    assert.equal(result.approval_mode, 'dsh-auxiliary-unavailable');
  }
});

test('public cancelled start waiting on a thread lock never interrupts the first caller turn', async t => {
  const h = publicHarness(t);
  const seed = await h.call('run', { prompt: 'seed', wait_seconds: 2 });
  fs.writeFileSync(path.join(h.codexHome, 'control.json'), '{"startDelay":100}');
  const first = h.call('run', { thread_id: seed.thread_id, prompt: '{"mode":"hold"}', wait_seconds: 0 });
  await until(() => h.transcript().filter(m => m.method === 'turn/start').length === 2, 'first start sent');
  const abort = new AbortController();
  const second = h.call('run', { thread_id: seed.thread_id, prompt: 'cancelled waiter' }, abort.signal);
  abort.abort(new Error('cancelled lock waiter'));
  assert.equal((await second).status, 'aborted');
  const owned = await first;
  assert.equal(owned.status, 'inProgress');
  assert.equal(h.transcript().filter(m => m.method === 'turn/start').length, 2);
  assert.equal(h.transcript().filter(m => m.method === 'turn/interrupt').length, 0);
  await h.call('interrupt', { thread_id: seed.thread_id });
});

test('public cancellation while its turn/start response is delayed interrupts only the new turn', async t => {
  const h = publicHarness(t);
  const seed = await h.call('run', { prompt: 'seed', wait_seconds: 2 });
  fs.writeFileSync(path.join(h.codexHome, 'control.json'), '{"startDelay":100}');
  const abort = new AbortController();
  const running = h.call('run', { thread_id: seed.thread_id, prompt: '{"mode":"hold"}' }, abort.signal);
  await until(() => h.transcript().filter(m => m.method === 'turn/start').length === 2, 'delayed response');
  abort.abort(new Error('cancelled pending response'));
  assert.equal((await running).status, 'aborted');
  await until(() => h.transcript().some(m => m.method === 'turn/interrupt'), 'owned interrupt');
  const interrupts = h.transcript().filter(m => m.method === 'turn/interrupt');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].params.threadId, seed.thread_id);
  assert.notEqual(interrupts[0].params.turnId, seed.turn_id);
});

test('public respond validates options, permits isOther text, and never returns secret answers', async t => {
  const h = publicHarness(t);
  const questions = [{ id: 'q', question: 'Synthetic input', options: [{ label: 'Listed', description: '' }], isOther: true, isSecret: true }];
  const pending = await h.call('run', { prompt: JSON.stringify({ mode: 'question', questions }), wait_seconds: 2 });
  const request_id = pending.pending_requests[0].request_id;
  const result = await h.call('respond', { request_id, answers: { q: 'synthetic-free-secret' }, wait_seconds: 2 });
  assert.equal(result.status, 'completed');
  assert.ok(!JSON.stringify(result).includes('synthetic-free-secret'));
  const status = await h.call('status');
  assert.ok(!JSON.stringify(status).includes('synthetic-free-secret'));
});
