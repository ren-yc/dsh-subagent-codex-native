'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./helpers.cjs');
const { RECORD_TYPE, CANCELLATION_RECORD_TYPE, RelayStateStore } = require('../relay/store.cjs');

function state(overrides = {}) {
  return {
    sessionId: 'store-child',
    threadId: 'thread-original',
    durableBound: true,
    phase: 'running',
    processedIds: new Set(['delivered']),
    processedCount: 1,
    cancelledInputIds: new Set(),
    interruptPending: false,
    revision: 0,
    ...overrides,
  };
}

function harness({ stateDir, append, flush } = {}) {
  const events = [];
  const counts = { append: 0, flush: 0 };
  const session = { readEvents: async () => events };
  const sessions = {
    get: () => session,
    async flush(value) {
      counts.flush += 1;
      return flush ? flush(value, counts.flush) : true;
    },
  };
  const ctx = { get: (name) => name === 'sessions' ? sessions : undefined };
  const recordApi = {
    appendPluginRecord(value, type, data) {
      counts.append += 1;
      if (append) append(value, type, data, counts.append);
      events.push({ type, data, ignorable: true });
    },
  };
  return { events, counts, sessions, ctx, recordApi, store: new RelayStateStore({ stateDir, ctx, recordApi }) };
}

function event(data) {
  return { type: RECORD_TYPE, ignorable: true, data: { sessionId: 'store-child', threadId: 'thread-original', ...data } };
}

test('restored input cursor retains an explicitly rejected submission as undelivered', async () => {
  const h = harness();
  const current = state({ processedIds: new Set(['delivered', 'rejected']), inflightOp: { kind: 'start', messageIds: ['rejected'] } });
  await h.store.persist(current, { required: true, flush: true });
  current.processedIds.delete('rejected');
  current.inflightOp = undefined;
  current.phase = 'idle';
  await h.store.persist(current, { required: true, flush: true });

  const restored = await new RelayStateStore({ ctx: h.ctx, recordApi: h.recordApi }).loadForSession(current.sessionId);
  assert.deepEqual([...restored.processedIds], ['delivered']);
  assert.equal(restored.inflightOp, undefined);
  assert.equal(restored.threadId, current.threadId);
});

test('Stop cancellation tombstones survive restart in both durable state copies', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'relay-state');
  const h = harness({ stateDir });
  const current = state({
    phase: 'uncertain',
    processedIds: new Set(['delivered', 'cancelled-steer']),
    cancelledInputIds: new Set(['cancelled-steer']),
    interruptPending: true,
    inflightOp: { kind: 'steer', messageIds: ['cancelled-steer'], clientId: 'cancelled-client' },
  });
  await h.store.persist(current, { required: true, flush: true });
  const snap = JSON.parse(fs.readFileSync(path.join(stateDir, current.sessionId + '.json'), 'utf8'));
  await h.store.appendChain;
  assert.deepEqual(snap.cancelledInputIds, ['cancelled-steer']);
  assert.equal(snap.interruptPending, true);
  assert.deepEqual(h.events.at(-1).data.cancelledInputIds, ['cancelled-steer']);
  assert.equal(h.events.at(-1).data.interruptPending, true);

  const restored = await new RelayStateStore({ stateDir, ctx: h.ctx, recordApi: h.recordApi }).loadForSession(current.sessionId);
  assert.deepEqual([...restored.cancelledInputIds], ['cancelled-steer']);
  assert.equal(restored.interruptPending, true);
  assert.deepEqual(restored.inflightOp, current.inflightOp);
});

test('failed Session append is retried for an unchanged required state', async () => {
  const h = harness({ append(_session, _type, _data, attempt) { if (attempt === 1) throw new Error('synthetic append failure'); } });
  const current = state();
  await assert.rejects(() => h.store.persist(current, { required: true, flush: true }), /synthetic append failure/);
  assert.equal(current.lastLoggedSignature, undefined);
  await h.store.persist(current, { required: true, flush: true });
  assert.equal(h.counts.append, 2);
  assert.equal(h.events.length, 1);
  assert.equal(h.counts.flush, 1);
});

test('an unchanged state retries a failed Session flush without duplicating its plugin record', async () => {
  const h = harness({ flush: (_session, attempt) => attempt > 1 });
  const current = state();
  await assert.rejects(() => h.store.persist(current, { required: true, flush: true }), /durability listener/);
  await h.store.persist(current, { required: true, flush: true });
  assert.equal(h.counts.append, 1);
  assert.equal(h.counts.flush, 2);
  assert.equal(h.events.length, 1);
});

test('queued cursor updates preserve a reversion to an earlier committed signature', async () => {
  const h = harness();
  const current = state();
  await h.store.persist(current, { required: true });
  current.processedIds.add('temporary');
  const pending = h.store.persist(current, { required: true });
  current.processedIds.delete('temporary');
  const reverted = h.store.persist(current, { required: true });
  await Promise.all([pending, reverted]);
  assert.deepEqual(h.events.map((entry) => entry.data.processedIds), [['delivered'], ['delivered', 'temporary'], ['delivered']]);
  const restored = await h.store.loadForSession(current.sessionId);
  assert.deepEqual([...restored.processedIds], ['delivered']);
});

test('dual-copy recovery chooses one complete input state from the highest revision', async () => {
  for (const newer of ['snapshot', 'session']) {
    const h = harness();
    const previous = { revision: 10, processedIds: ['delivered', 'rolled-back'], processedCount: 2, cancelledInputIds: [], interruptPending: true, inflightOp: { kind: 'steer' } };
    const latest = { revision: 11, processedIds: ['delivered'], processedCount: 1, cancelledInputIds: ['cancelled'], interruptPending: false, inflightOp: null };
    h.events.push(event(newer === 'session' ? latest : previous));
    h.store.snapshots.set('store-child', { sessionId: 'store-child', threadId: 'thread-original', ...(newer === 'snapshot' ? latest : previous) });
    const restored = await h.store.loadForSession('store-child');
    assert.deepEqual([...restored.processedIds], ['delivered'], newer);
    assert.deepEqual([...restored.cancelledInputIds], ['cancelled'], newer);
    assert.equal(restored.processedCount, 1, newer);
    assert.equal(restored.interruptPending, false, newer);
    assert.equal(restored.inflightOp, undefined, newer);
    assert.equal(restored.revision, 11, newer);
  }
});

test('a legacy unbound tail record cannot replace a bound input cursor', async () => {
  const h = harness();
  h.events.push(event({ revision: 10, processedIds: ['delivered'], cancelledInputIds: ['cancelled'] }));
  h.events.push(event({ revision: 99, threadId: null, processedIds: [] }));
  const restored = await h.store.loadForSession('store-child');
  assert.equal(restored.threadId, 'thread-original');
  assert.deepEqual([...restored.processedIds], ['delivered']);
  assert.deepEqual([...restored.cancelledInputIds], ['cancelled']);
  assert.equal(restored.revision, 99);
});

test('a legacy unbound revision floor cannot override a newer snapshot input cursor', async () => {
  const h = harness();
  h.events.push(event({ revision: 10, processedIds: ['old-session-input'], cancelledInputIds: ['old-cancelled'], inflightOp: { kind: 'start' } }));
  h.events.push(event({ revision: 99, threadId: null, processedIds: [] }));
  h.store.snapshots.set('store-child', { sessionId: 'store-child', threadId: 'thread-original', revision: 80, processedIds: ['newer-snapshot-input'], cancelledInputIds: ['cancelled'], inflightOp: null });
  const restored = await h.store.loadForSession('store-child');
  assert.deepEqual([...restored.processedIds], ['newer-snapshot-input']);
  assert.deepEqual([...restored.cancelledInputIds], ['cancelled']);
  assert.equal(restored.inflightOp, undefined);
  assert.equal(restored.cursorRevision, 80);
  assert.equal(restored.revision, 99, 'new writes must advance past every observed record');
  const current = state(restored);
  await h.store.persist(current, { required: true, flush: true });
  assert.equal(h.events.at(-1).data.revision, 100);
  assert.deepEqual(h.events.at(-1).data.processedIds, ['newer-snapshot-input']);
});

test('an unbound-only Session history cannot replace a valid snapshot cursor', async () => {
  const h = harness();
  h.events.push(event({ revision: 99, threadId: null, processedIds: [] }));
  h.store.snapshots.set('store-child', { sessionId: 'store-child', threadId: 'thread-original', revision: 80, processedIds: ['snapshot-input'], cancelledInputIds: ['cancelled'] });
  const restored = await h.store.loadForSession('store-child');
  assert.equal(restored.threadId, 'thread-original');
  assert.deepEqual([...restored.processedIds], ['snapshot-input']);
  assert.deepEqual([...restored.cancelledInputIds], ['cancelled']);
  assert.equal(restored.cursorRevision, 80);
  assert.equal(restored.revision, 99);
});

test('conflicting Session cursors sharing a revision fail closed', async () => {
  const h = harness();
  h.events.push(event({ revision: 8, processedIds: ['first'] }));
  h.events.push(event({ revision: 8, processedIds: ['second'] }));
  await assert.rejects(() => h.store.loadForSession('store-child'), /conflicting input cursors at revision 8/);
});

test('conflicting snapshot and Session cursors sharing a revision fail closed', async () => {
  const h = harness();
  h.events.push(event({ revision: 8, processedIds: ['first'] }));
  h.store.snapshots.set('store-child', { sessionId: 'store-child', threadId: 'thread-original', revision: 8, processedIds: ['second'] });
  await assert.rejects(() => h.store.loadForSession('store-child'), /conflicting snapshot and Session input cursors at revision 8/);
});

test('changed lightweight state receives a strictly newer durable revision', async () => {
  const h = harness();
  const current = state();
  await h.store.persist(current, { required: true, lightweight: true });
  const firstRevision = current.revision;
  current.cancelledInputIds.add('cancelled');
  await h.store.persist(current, { required: true, lightweight: true });
  assert.ok(current.revision > firstRevision);
  assert.deepEqual(h.events.map((entry) => entry.data.revision), [firstRevision, current.revision]);
  await h.store.persist(current, { required: true, lightweight: true });
  assert.equal(h.events.length, 2, 'an identical state does not append another record');
});

test('Session signature compares the complete input set when length and last id stay unchanged', async () => {
  const h = harness();
  const current = state({ processedIds: new Set(['first', 'tail']) });
  await h.store.persist(current, { required: true });
  current.processedIds = new Set(['replacement', 'tail']);
  await h.store.persist(current, { required: true });
  assert.equal(h.events.length, 2);
  assert.deepEqual(h.events.at(-1).data.processedIds, ['replacement', 'tail']);
});

test('required persistence rejects when neither durable state copy is available', async () => {
  const store = new RelayStateStore({ ctx: { get() {} } });
  await assert.rejects(() => store.persist(state(), { required: true, flush: true }), /neither a snapshot nor a Session/);
  const h = harness();
  delete h.sessions.flush;
  await assert.rejects(() => h.store.persist(state(), { required: true, flush: true }), /durability listener/);
});

test('a durable snapshot allows required persistence to survive a Session append failure', async () => {
  const f = fixture();
  const h = harness({ stateDir: path.join(f.root, 'relay-state'), append() { throw new Error('synthetic Session unavailable'); } });
  const current = state();
  assert.equal(await h.store.persist(current, { required: true, flush: true }), true);
  assert.equal(h.store.getSnapshot(current.sessionId).threadId, current.threadId);
  assert.equal(fs.existsSync(path.join(f.root, 'relay-state', current.sessionId + '.json')), true);
});

test('a flushed Session record allows required persistence to survive a snapshot failure', async () => {
  const f = fixture();
  const h = harness({ stateDir: path.join(f.root, 'relay-state') });
  h.store.writeAtomic = () => { throw new Error('synthetic snapshot unavailable'); };
  assert.equal(await h.store.persist(state(), { required: true, flush: true }), true);
  assert.equal(h.events.length, 1);
  assert.equal(h.counts.flush, 1);
  const failing = harness({ stateDir: path.join(f.root, 'failing-state'), append() { throw new Error('synthetic append unavailable'); } });
  failing.store.writeAtomic = h.store.writeAtomic;
  await assert.rejects(() => failing.store.persist(state(), { required: true, flush: true }), /synthetic append unavailable/);
});

test('unbound Stop cancellation recovers independently from either durable copy', async () => {
  for (const source of ['snapshot', 'session']) {
    const f = fixture();
    const stateDir = path.join(f.root, 'relay-state');
    const h = harness({ stateDir });
    const current = state({ threadId: null, durableBound: false, processedIds: new Set(), cancelledInputIds: new Set(['stopped-before-binding']) });
    await h.store.persistCancelledInputs(current, { flush: true });
    await h.store.cancellationAppendChain;
    assert.equal(current.revision, 0, 'cancellation records do not participate in binding revisions');
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].type, CANCELLATION_RECORD_TYPE);
    assert.equal(Object.hasOwn(h.events[0].data, 'threadId'), false);
    assert.equal(fs.existsSync(path.join(stateDir, current.sessionId + '.json')), false);
    const recovered = source === 'snapshot'
      ? new RelayStateStore({ stateDir })
      : new RelayStateStore({ ctx: h.ctx, recordApi: h.recordApi });
    const restored = await recovered.loadForSession(current.sessionId);
    assert.equal(restored.threadId, null);
    assert.deepEqual([...restored.cancelledInputIds], ['stopped-before-binding']);
  }
});

test('independent cancellation records accumulate without replacing a bound cursor', async () => {
  const h = harness();
  h.events.push(event({ revision: 10, processedIds: ['delivered'], cancelledInputIds: [] }));
  h.events.push(event({ revision: 99, threadId: null, processedIds: [] }));
  const current = state({ threadId: null, cancelledInputIds: new Set(['first-stop']) });
  await h.store.persistCancelledInputs(current, { flush: true });
  current.cancelledInputIds.clear();
  current.cancelledInputIds.add('second-stop');
  await h.store.persistCancelledInputs(current, { flush: true });
  const restored = await new RelayStateStore({ ctx: h.ctx, recordApi: h.recordApi }).loadForSession(current.sessionId);
  assert.equal(restored.threadId, 'thread-original');
  assert.equal(restored.cursorRevision, 10);
  assert.equal(restored.revision, 99);
  assert.deepEqual([...restored.processedIds], ['delivered']);
  assert.deepEqual([...restored.cancelledInputIds].sort(), ['first-stop', 'second-stop']);
});

test('cancellation Session writes bypass a blocked ordinary state append chain and retry failed flush', async () => {
  const h = harness({ flush: (_session, attempt) => attempt > 1 });
  h.store.appendChain = new Promise(() => {});
  const current = state({ threadId: null, cancelledInputIds: new Set(['stop-now']) });
  await assert.rejects(() => h.store.persistCancelledInputs(current, { flush: true }), /durability listener/);
  await h.store.persistCancelledInputs(current, { flush: true });
  assert.equal(h.counts.append, 1);
  assert.equal(h.counts.flush, 2);
});

test('unbound cancellation requires one durable path and retries a failed append', async () => {
  const current = state({ threadId: null, cancelledInputIds: new Set(['stop-now']) });
  const h = harness({ append(_session, _type, _data, attempt) { if (attempt === 1) throw new Error('cancel append unavailable'); } });
  await assert.rejects(() => h.store.persistCancelledInputs(current, { flush: true }), /cancel append unavailable/);
  await h.store.persistCancelledInputs(current, { flush: true });
  assert.equal(h.counts.append, 2);
  const unavailable = new RelayStateStore({});
  await assert.rejects(() => unavailable.persistCancelledInputs(current, { flush: true }), /neither.*snapshot.*Session/);

  const f = fixture();
  const snapshotOnly = harness({ stateDir: path.join(f.root, 'snapshot-only'), append() { throw new Error('Session unavailable'); } });
  assert.equal(await snapshotOnly.store.persistCancelledInputs(current, { flush: true }), true);
  const sessionOnly = harness({ stateDir: path.join(f.root, 'session-only') });
  sessionOnly.store.writeAtomic = () => { throw new Error('snapshot unavailable'); };
  assert.equal(await sessionOnly.store.persistCancelledInputs(current, { flush: true }), true);
});

test('corrupt cancellation snapshots and malformed Session cancellation records fail closed', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'state');
  const dir = path.join(stateDir, 'cancellations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'store-child.json'), '{invalid');
  const store = new RelayStateStore({ stateDir });
  await assert.rejects(() => store.loadForSession('store-child'), /corrupt.*cancellation|cancellation.*corrupt/);
  await assert.rejects(async () => store.persistCancelledInputs(state({ cancelledInputIds: new Set(['cancelled']) })), /corrupt.*cancellation|cancellation.*corrupt/);

  for (const data of [
    { version: 1, sessionId: 'wrong-child', cancelledInputIds: ['cancelled'] },
    { version: 1, sessionId: 'store-child', cancelledInputIds: [null] },
    { version: 2, sessionId: 'store-child', cancelledInputIds: ['cancelled'] },
  ]) {
    const h = harness();
    h.events.push({ type: CANCELLATION_RECORD_TYPE, ignorable: true, data });
    await assert.rejects(() => h.store.loadForSession('store-child'), /cancellation/);
  }
});

test('hydration cannot discard a cancellation saved while Session history is being read', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'state');
  const h = harness({ stateDir });
  let reads = 0;
  let entered;
  let release;
  const reading = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const session = { async readEvents() {
    reads += 1;
    const previous = h.events.slice();
    if (reads === 2) { entered(); await gate; }
    return previous;
  } };
  h.sessions.get = () => session;
  const loading = h.store.loadForSession('store-child');
  await reading;
  const current = state({ threadId: null, cancelledInputIds: new Set(['first-stop']) });
  await h.store.persistCancelledInputs(current);
  release();
  assert.deepEqual([...(await loading).cancelledInputIds], ['first-stop']);
  current.cancelledInputIds = new Set(['second-stop']);
  await h.store.persistCancelledInputs(current);
  const recovered = await new RelayStateStore({ stateDir }).loadForSession('store-child');
  assert.deepEqual([...recovered.cancelledInputIds].sort(), ['first-stop', 'second-stop']);
});

test('Session replacement after a failed flush re-appends both unchanged durable record types', async () => {
  for (const kind of ['state', 'cancellation']) {
    const h = harness({ flush: (_session, attempt) => attempt > 1 });
    let session = { events: [], readEvents() { return this.events; } };
    h.sessions.get = () => session;
    h.recordApi.appendPluginRecord = (target, type, data) => target.events.push({ type, data, ignorable: true });
    const current = state({ cancelledInputIds: new Set(['cancelled']) });
    const persist = () => kind === 'state'
      ? h.store.persist(current, { required: true, flush: true })
      : h.store.persistCancelledInputs(current);
    await assert.rejects(persist, /durability listener/);
    session = { events: [], readEvents() { return this.events; } };
    await persist();
    assert.equal(session.events.length, 1, kind);
    const restored = await new RelayStateStore({ ctx: h.ctx, recordApi: h.recordApi }).loadForSession(current.sessionId);
    assert.deepEqual([...restored.cancelledInputIds], ['cancelled']);
  }
});

test('a durable snapshot completes state and cancellation writes while Session flush is pending', { timeout: 2000 }, async () => {
  const f = fixture();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ stateDir: path.join(f.root, 'state'), flush: () => gate });
  const current = state({ cancelledInputIds: new Set(['cancelled']) });
  try {
    assert.equal(await h.store.persist(current, { required: true, flush: true }), true);
    assert.equal(await h.store.persistCancelledInputs(current), true);
    const recovered = await new RelayStateStore({ stateDir: path.join(f.root, 'state') }).loadForSession(current.sessionId);
    assert.deepEqual([...recovered.cancelledInputIds], ['cancelled']);
  } finally {
    release(true);
  }
  await Promise.all([h.store.appendChain, h.store.cancellationAppendChain]);
});
