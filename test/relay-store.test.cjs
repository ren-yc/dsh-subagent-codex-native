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

function storageEnvironment(stateDir) {
  if (!stateDir) return {};
  const root = path.dirname(stateDir);
  const workerTmp = path.join(root, 'worker-tmp');
  return { workspaceRoots: [path.join(root, 'workspace')], workerEnv: { TMP: workerTmp, TEMP: workerTmp, TMPDIR: workerTmp } };
}

function newStore(options = {}) {
  return new RelayStateStore({ ...storageEnvironment(options.stateDir), ...options });
}

function makeSession(events = []) {
  return {
    id: 'store-child',
    header: Object.freeze({ version: 4, id: 'store-child', createdAt: 1, isSeeded: false }),
    inheritedEventCount: 0, firstLifecycleSeq: 0, events,
    readEvents: async () => events,
  };
}

function harness({ stateDir, append, flush, durabilityTimeoutMs } = {}) {
  const events = [];
  const counts = { append: 0, flush: 0, open: 0, read: 0, close: 0, telemetry: 0 };
  const session = makeSession(events);
  const sessions = {
    get: () => session,
    async flush() { counts.telemetry += 1; return true; },
  };
  const durable = new Map();
  const backend = {
    identity: Symbol('test-session-persistence'),
    async flush() {
      counts.flush += 1;
      const value = sessions.get();
      if (flush && await flush(value, counts.flush) === false) throw new Error('public persistence flush failed');
      durable.set(value.id, JSON.parse(JSON.stringify({ header: value.header, events: value.events })));
    },
    async open(id, access) {
      counts.open += 1;
      const stored = durable.get(id);
      if (!stored) throw new Error('no persisted Session writer');
      return { id, access, header: stored.header, inheritedEventCount: 0,
        async read(seq, length) { counts.read += 1; return { events: stored.events.slice(seq, seq + length), eventState: 'detached' }; },
        async close() { counts.close += 1; },
      };
    },
  };
  const services = { sessions, sessionPersistence: backend };
  const childCtx = { get: (name) => services[name] };
  const agents = new WeakMap();
  const resolveSessionContext = () => {
    const current = sessions.get();
    if (!current) return undefined;
    if (!agents.has(current)) agents.set(current, { id: current.id, session: current, ctx: childCtx });
    return { agent: agents.get(current), session: current, ctx: childCtx };
  };
  const ctx = { get: (name) => name === 'sessions' ? sessions : undefined };
  const recordApi = {
    appendPluginRecord(value, type, data) {
      counts.append += 1;
      if (append) append(value, type, data, counts.append);
      const seq = value.events.length;
      value.events.push({ type, data: JSON.parse(JSON.stringify(data)), ignorable: true, seq });
      return seq;
    },
  };
  return { events, counts, sessions, ctx, recordApi, backend, services, childCtx, durable, resolveSessionContext,
    store: newStore({ stateDir, ctx, recordApi, resolveSessionContext, durabilityTimeoutMs }) };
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
    inflightOp: { kind: 'steer', messageIds: ['cancelled-steer'], clientId: 'cancelled-client',
      text: 'cancelled instruction', expectedTurnId: 'running-turn', startedAt: Date.now() },
  });
  await h.store.persist(current, { required: true, flush: true });
  const snap = JSON.parse(fs.readFileSync(path.join(stateDir, current.sessionId + '.json'), 'utf8'));
  await h.store.appendChain;
  assert.deepEqual(snap.cancelledInputIds, ['cancelled-steer']);
  assert.equal(snap.interruptPending, true);
  assert.deepEqual(h.events.at(-1).data.cancelledInputIds, ['cancelled-steer']);
  assert.equal(h.events.at(-1).data.interruptPending, true);

  const restored = await newStore({ stateDir, ctx: h.ctx, recordApi: h.recordApi }).loadForSession(current.sessionId);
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
  await assert.rejects(() => h.store.persist(current, { required: true, flush: true }), /persistence flush failed/);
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
  delete h.services.sessionPersistence;
  await assert.rejects(() => h.store.persist(state(), { required: true, flush: true }), /persistence backend/);
  assert.equal(h.counts.telemetry, 0);
});

test('a durable snapshot allows required persistence to survive a Session append failure', async () => {
  const f = fixture();
  const h = harness({ stateDir: path.join(f.root, 'relay-state'), append() { throw new Error('synthetic Session unavailable'); } });
  const current = state();
  assert.equal(await h.store.persist(current, { required: true, flush: true }), true);
  assert.equal(h.store.getSnapshot(current.sessionId).threadId, current.threadId);
  assert.equal(fs.existsSync(path.join(f.root, 'relay-state', current.sessionId + '.json')), true);
});

test('incomplete, malformed and unsupported snapshots block recovery instead of defaulting the cursor', async () => {
  const f = fixture();
  const validDir = path.join(f.root, 'valid-state');
  await newStore({ stateDir: validDir }).persist(state(), { required: true });
  const valid = JSON.parse(fs.readFileSync(path.join(validDir, 'store-child.json'), 'utf8'));
  const cases = [];
  for (const field of ['threadId', 'durableBound', 'processedIds', 'processedCount', 'cancelledInputIds',
    'phase', 'revision', 'turnSeq', 'turnsOnThread', 'interruptPending', 'policyStopPending', 'updatedAt']) {
    cases.push([`missing-${field}`, (snapshot) => { delete snapshot[field]; }]);
  }
  for (const [field, value] of [
    ['sessionId', ''], ['threadId', 7], ['threadId', ''], ['durableBound', 'true'], ['durableBound', false],
    ['processedIds', {}], ['processedIds', [7]], ['processedCount', '1'], ['processedCount', -1],
    ['cancelledInputIds', null], ['cancelledInputIds', ['']], ['revision', 0.5], ['turnSeq', -1],
    ['turnsOnThread', '0'], ['phase', 'unknown'], ['interruptPending', 0], ['policyStopPending', null],
    ['schemaVersion', 1], ['schemaVersion', 3], ['relayAbiVersion', 2], ['inflightOp', []],
  ]) {
    cases.push([`invalid-${field}-${cases.length}`, (snapshot) => { snapshot[field] = value; }]);
  }
  cases.push(['unbound-turn-state', (snapshot) => {
    delete snapshot.threadId;
    snapshot.durableBound = false;
    snapshot.turnsOnThread = 1;
  }]);
  for (const [label, mutate] of cases) {
    const stateDir = path.join(f.root, label);
    fs.mkdirSync(stateDir);
    const snapshot = { ...valid };
    mutate(snapshot);
    fs.writeFileSync(path.join(stateDir, 'store-child.json'), JSON.stringify(snapshot));
    const store = newStore({ stateDir });
    assert.equal(store.corruptFiles.has('store-child.json'), true, label);
    assert.equal(store.snapshots.size, 0, label);
    await assert.rejects(() => store.loadForSession('store-child', makeSession([event(valid)])),
      /is corrupt.*refusing to create or replace a Codex thread/, label);
  }

  const stateDir = path.join(f.root, 'unbound-state');
  fs.mkdirSync(stateDir);
  const unbound = { ...valid, durableBound: false, phase: 'idle', processedIds: [], processedCount: 0 };
  delete unbound.threadId;
  fs.writeFileSync(path.join(stateDir, 'store-child.json'), JSON.stringify(unbound));
  const store = newStore({ stateDir });
  assert.equal(store.corruptFiles.size, 0, 'an explicitly unbound snapshot may omit threadId');
  assert.equal((await store.loadForSession('store-child')).threadId, null);
  assert.equal((await newStore().loadForSession('absent-child')).restored, false);
});

test('incomplete submission intents are corrupt and cannot lose processed input during recovery', async () => {
  const f = fixture();
  const validDir = path.join(f.root, 'valid-intent');
  const op = { kind: 'start', clientId: 'pending-client', text: 'pending instruction',
    messageIds: ['pending-input'], expectedPrevTurnId: null, expectedTurnId: null, startedAt: 0 };
  await newStore({ stateDir: validDir }).persist(state({ inflightOp: op }), { required: true });
  const valid = JSON.parse(fs.readFileSync(path.join(validDir, 'store-child.json'), 'utf8'));
  let sequence = 0;
  const recover = async (intent, corrupt, label) => {
    const stateDir = path.join(f.root, 'intent-' + sequence++);
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'store-child.json'), JSON.stringify({ ...valid, inflightOp: intent }));
    const store = newStore({ stateDir });
    assert.equal(store.corruptFiles.has('store-child.json'), corrupt, label);
    if (corrupt) {
      await assert.rejects(() => store.loadForSession('store-child', makeSession([event(valid)])), /is corrupt.*refusing to create or replace a Codex thread/, label);
    } else {
      assert.deepEqual((await store.loadForSession('store-child')).inflightOp, intent, label);
    }
  };
  for (const kind of ['start', 'steer']) {
    const intent = { ...op, kind, ...(kind === 'steer' ? { expectedTurnId: 'active-turn' } : {}) };
    await recover(intent, false, kind);
    await recover({ ...intent, text: '', startedAt: 1.5 }, false, kind + ' empty text and finite timestamp');
    for (const field of ['kind', 'clientId', 'text', 'messageIds', 'startedAt', ...(kind === 'steer' ? ['expectedTurnId'] : [])]) {
      const missing = { ...intent };
      delete missing[field];
      await recover(missing, true, kind + ' missing ' + field);
    }
    for (const [field, values] of [
      ['kind', [null, '', 'other', 1, {}]], ['clientId', [null, '', 1, [], {}]],
      ['text', [null, 1, [], {}]], ['messageIds', [null, '', {}, [], [''], [1], [null]]],
      ['startedAt', [null, '0', -1, NaN, Infinity, -Infinity, [], {}]],
      ['expectedPrevTurnId', ['', 1, [], {}]], ['expectedTurnId', ['', 1, [], {}, ...(kind === 'steer' ? [null] : [])]],
    ]) {
      for (const value of values) await recover({ ...intent, [field]: value }, true, kind + ' invalid ' + field);
    }
  }
  for (const expected of [null, undefined, 'previous-turn']) {
    const intent = { ...op, expectedPrevTurnId: expected, expectedTurnId: expected };
    await recover(JSON.parse(JSON.stringify(intent)), false, 'optional start turn references');
  }
  // Computed from the fixed Unix epoch; never copied from a local OS probe.
  const startTime = process.platform === 'win32'
    ? String(116444736000000000n + 864000000000n)
    : process.platform === 'linux' ? '86400' : 'Fri Jan 2 00:00:00 1970';
  const serverProcess = { pid: 4321, platform: process.platform, startTime };
  await recover({ ...op, kind: 'start', serverProcess }, false, 'start with app-server identity');
  for (const invalid of [null, [], {}, { ...serverProcess, pid: 0 }, { ...serverProcess, pid: 1.5 },
    { ...serverProcess, pid: '4321' }, { ...serverProcess, platform: '' },
    { ...serverProcess, startTime: '' }, { ...serverProcess, startTime: 123 }]) {
    await recover({ ...op, kind: 'start', serverProcess: invalid }, true, 'invalid start app-server identity');
  }
  await recover({ ...op, kind: 'steer', expectedTurnId: 'active-turn', serverProcess }, true,
    'steer must not carry an app-server identity');
});

test('failed atomic writes remove their partial temp file and preserve the previous target', () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'atomic-state');
  const store = newStore({ stateDir });
  const file = path.join(stateDir, 'store-child.json');
  store.writeAtomic(file, 'previous target');
  const writeFile = fs.writeFileSync;
  const failure = Object.assign(new Error('synthetic partial write failure'), { code: 'ENOSPC' });
  fs.writeFileSync = (fd, text, ...options) => {
    assert.equal(typeof fd, 'number');
    writeFile(fd, text.slice(0, 3), ...options);
    throw failure;
  };
  try {
    assert.throws(() => store.writeAtomic(file, 'replacement target'), (error) => error === failure);
  } finally { fs.writeFileSync = writeFile; }
  assert.deepEqual(fs.readdirSync(stateDir), ['store-child.json']);
  assert.equal(store.trustedDirectory.read(file), 'previous target');
  store.writeAtomic(file, 'successful retry');
  assert.equal(store.trustedDirectory.read(file), 'successful retry');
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
      ? newStore({ stateDir })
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
  await assert.rejects(() => h.store.persistCancelledInputs(current, { flush: true }), /persistence flush failed/);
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
  const store = newStore({ stateDir });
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

test('a pending cancellation directory parent sync falls back to Session and survives Host replacement', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'state');
  const h = harness({ stateDir });
  const cancellations = path.join(stateDir, 'cancellations');
  const snapshot = path.join(cancellations, 'store-child.json');
  const current = state({ cancelledInputIds: new Set(['cancelled']) });
  const failure = Object.assign(new Error('parent directory sync failed'), { code: 'EIO' });
  let failing = true;
  let parentSyncs = 0;
  const originalOpen = fs.openSync;
  fs.openSync = function(p, ...rest) {
    if (path.resolve(String(p)) === stateDir) {
      parentSyncs += 1;
      if (failing) throw failure;
    }
    return originalOpen.call(this, p, ...rest);
  };
  let replacement;
  try {
    // Snapshot durability fails, so the cancellation is carried by the Session mirror.
    assert.equal(await h.store.persistCancelledInputs(current), true);
    assert.equal(parentSyncs, 1);
    assert.equal(fs.existsSync(snapshot), false);
    assert.equal(h.events.filter((entry) => entry.type === CANCELLATION_RECORD_TYPE).length, 1);
    // A later cancellation still reaches the Session fallback: read-only checks
    // do not surface the pending parent-sync error.
    assert.equal(await h.store.persistCancelledInputs(current), true);
    assert.equal(parentSyncs, 2);
    assert.equal(fs.existsSync(snapshot), false);
    assert.equal(h.store.trustedDirectory.pendingParentSyncs.size, 1);
    // Host handoff carries the unfinished parent sync to the replacement store.
    replacement = newStore({ stateDir, ctx: h.ctx, recordApi: h.recordApi,
      resolveSessionContext: h.resolveSessionContext, previousDirectory: h.store.trustedDirectory });
    assert.equal(replacement.trustedDirectory.pendingParentSyncs.size, 1);
    failing = false;
    assert.equal(await replacement.persistCancelledInputs(state({ cancelledInputIds: new Set(['cancelled']) })), true);
    assert.equal(parentSyncs, 3);
    assert.equal(replacement.trustedDirectory.pendingParentSyncs.size, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')).cancelledInputIds, ['cancelled']);
  } finally {
    fs.openSync = originalOpen;
  }
  await Promise.all([h.store.cancellationAppendChain, replacement?.cancellationAppendChain]);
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
  const session = { ...makeSession(h.events), async readEvents() {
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
  const recovered = await newStore({ stateDir }).loadForSession('store-child');
  assert.deepEqual([...recovered.cancelledInputIds].sort(), ['first-stop', 'second-stop']);
});

test('Session replacement after a failed flush re-appends both unchanged durable record types', async () => {
  for (const kind of ['state', 'cancellation']) {
    const h = harness({ flush: (_session, attempt) => attempt > 1 });
    let session = makeSession();
    h.sessions.get = () => session;
    h.recordApi.appendPluginRecord = (target, type, data) => { const seq = target.events.length; target.events.push({ type, data, ignorable: true, seq }); return seq; };
    const current = state({ cancelledInputIds: new Set(['cancelled']) });
    const persist = () => kind === 'state'
      ? h.store.persist(current, { required: true, flush: true })
      : h.store.persistCancelledInputs(current);
    await assert.rejects(persist, /persistence flush failed/);
    session = makeSession();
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
    const recovered = await newStore({ stateDir: path.join(f.root, 'state') }).loadForSession(current.sessionId);
    assert.deepEqual([...recovered.cancelledInputIds], ['cancelled']);
  } finally {
    release(true);
  }
  await Promise.all([h.store.appendChain, h.store.cancellationAppendChain]);
});

test('Session-only durability uses the child persistence barrier and exact readback for both record types', async () => {
  for (const kind of ['state', 'cancellation']) {
    const h = harness();
    const current = state({ cancelledInputIds: new Set(['cancelled']) });
    const persist = () => kind === 'state' ? h.store.persist(current, { required: true }) : h.store.persistCancelledInputs(current);
    await persist();
    assert.equal(h.counts.telemetry, 0);
    assert.deepEqual([h.counts.flush, h.counts.open, h.counts.read, h.counts.close], [1, 1, 1, 1]);
    assert.equal(typeof h.events[0].data.proofId, 'string');
    await persist();
    assert.equal(h.counts.append, 1);
    assert.equal(h.counts.flush, 1, 'only a successfully proved exact record may reuse its durability');
  }
});

test('telemetry and a Host backend cannot replace the child persistence backend', async () => {
  for (const kind of ['state', 'cancellation']) {
    const h = harness();
    const original = h.ctx.get;
    h.ctx.get = (name) => name === 'sessionPersistence' ? h.backend : original(name);
    delete h.services.sessionPersistence;
    const current = state({ cancelledInputIds: new Set(['cancelled']) });
    await assert.rejects(() => kind === 'state'
      ? h.store.persist(current, { required: true }) : h.store.persistCancelledInputs(current), /child Agent context/);
    assert.equal(h.counts.append, 0);
    assert.equal(h.counts.telemetry, 0);
  }
});

test('Session-only durability rejects missing writers and exact readback mismatches', async () => {
  for (const kind of ['state', 'cancellation']) {
    for (const mutation of ['empty', 'seq', 'type', 'ignorable', 'proofId', 'payload', 'header', 'access']) {
      const h = harness();
      const open = h.backend.open.bind(h.backend);
      h.backend.open = async (...args) => {
        const handle = await open(...args);
        if (mutation === 'header') handle.header = { ...handle.header, createdAt: 2 };
        if (mutation === 'access') handle.access = 'write';
        const read = handle.read.bind(handle);
        handle.read = async (...range) => {
          assert.deepEqual(range.slice(0, 2), [h.events.at(-1).seq, 1]);
          const result = await read(...range);
          if (mutation === 'empty') result.events = [];
          else if (mutation === 'seq') result.events[0].seq += 1;
          else if (mutation === 'type') result.events[0].type = 'plugin:other/record';
          else if (mutation === 'ignorable') result.events[0].ignorable = false;
          else if (mutation === 'proofId') result.events[0].data.proofId = 'old-copy-proof';
          else if (mutation === 'payload') result.events[0].data.cancelledInputIds = ['wrong'];
          return result;
        };
        return handle;
      };
      const current = state({ cancelledInputIds: new Set(['cancelled']) });
      await assert.rejects(() => kind === 'state'
        ? h.store.persist(current, { required: true }) : h.store.persistCancelledInputs(current), /exact seq|header or read handle/, `${kind}: ${mutation}`);
      assert.equal(h.counts.close, 1, `${kind}: ${mutation}`);
      assert.equal([...h.store.sessionDurability.records.values()][0].proven, false);
    }
    const h = harness();
    h.backend.flush = async () => {};
    await assert.rejects(() => kind === 'state'
      ? h.store.persist(state(), { required: true }) : h.store.persistCancelledInputs(state()), /no persisted Session writer/);
  }
});

test('failed read and close proofs retry the same appended seq and proofId', async () => {
  for (const failure of ['read', 'close']) {
    const h = harness();
    const open = h.backend.open.bind(h.backend);
    let first = true;
    h.backend.open = async (...args) => {
      const handle = await open(...args);
      if (first) {
        first = false;
        handle[failure] = async () => { throw new Error(`synthetic ${failure} failure`); };
      }
      return handle;
    };
    const current = state();
    await assert.rejects(() => h.store.persist(current, { required: true }), new RegExp(`synthetic ${failure} failure`));
    const proofId = h.events[0].data.proofId;
    await h.store.persist(current, { required: true });
    assert.equal(h.counts.append, 1);
    assert.equal(h.events[0].seq, 0);
    assert.equal(h.events[0].data.proofId, proofId);
    assert.equal(h.counts.flush, 2);
  }
});

test('backend replacement invalidates pending and successful Session durability proofs', async () => {
  const h = harness();
  const current = state();
  await h.store.persist(current, { required: true });
  const first = h.events[0];
  h.backend.identity = Symbol('replacement');
  await h.store.persist(current, { required: true });
  assert.equal(h.counts.append, 2);
  assert.notEqual(first.data.proofId, h.events[1].data.proofId);
  assert.equal(first.data.revision, h.events[1].data.revision);
  await h.store.loadForSession(current.sessionId);
  const racing = harness({ flush() { racing.backend.identity = Symbol('changed-during-flush'); } });
  await assert.rejects(() => racing.store.persist(state(), { required: true }), /identity changed/);
  assert.equal(racing.counts.open, 0);
});

test('Context service proxies reuse proofs only while their public backend identity stays stable', async () => {
  const h = harness();
  const original = h.childCtx.get;
  h.childCtx.get = (name) => name === 'sessionPersistence' ? new Proxy(h.backend, {}) : original(name);
  const current = state();
  await h.store.persist(current, { required: true });
  await h.store.persist(current, { required: true });
  assert.equal(h.counts.append, 1);
  assert.equal(h.counts.flush, 1);
});

test('child lifecycle changes and cancellation guards invalidate proofs across a barrier', async () => {
  for (const change of ['session', 'header', 'generation']) {
    let generation = 0;
    const h = harness({ flush() {
      if (change === 'session') h.sessions.get = () => makeSession(h.events);
      else if (change === 'header') h.sessions.get().header = { ...h.sessions.get().header };
      else generation += 1;
    } });
    await assert.rejects(() => h.store.persist(state(), { required: true, guard() { if (generation !== 0) throw new Error('generation changed'); } }), /identity changed|generation changed/);
    assert.equal(h.counts.open, 0);
  }
});

test('Session durability operations and queued writes time out without accepting late proofs', { timeout: 3000 }, async () => {
  for (const operation of ['flush', 'open', 'read', 'close']) {
    const h = harness({ durabilityTimeoutMs: 30 });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const open = h.backend.open.bind(h.backend);
    if (operation === 'flush') h.backend.flush = () => gate;
    else if (operation === 'open') h.backend.open = async (...args) => { await gate; return open(...args); };
    else h.backend.open = async (...args) => {
      const handle = await open(...args);
      const original = handle[operation].bind(handle);
      handle[operation] = async (...args) => { await gate; return original(...args); };
      return handle;
    };
    await assert.rejects(() => h.store.persist(state(), { required: true }), /timed out|expired/, operation);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal([...h.store.sessionDurability.records.values()][0].proven, false, operation);
    if (operation === 'open') assert.equal(h.counts.close, 1, 'a late open still closes its read handle');
    if (operation === 'flush') assert.equal(h.counts.open, 0, 'a late flush cannot continue into readback');
  }
  const h = harness({ durabilityTimeoutMs: 30 });
  h.store.appendChain = new Promise(() => {});
  await assert.rejects(() => h.store.persist(state(), { required: true }), /timed out/);
  assert.equal(h.counts.append, 0);
});

test('the newest complete state retains its own final output and turn attribution', async () => {
  const h = harness();
  h.events.push(event({ revision: 5, finalText: 'old output', finalTurnId: 'old-turn' }));
  h.store.snapshots.set('store-child', { sessionId: 'store-child', threadId: 'thread-original', revision: 6, finalText: null, finalTurnId: 'new-turn' });
  const recovered = await h.store.loadForSession('store-child');
  assert.equal(recovered.finalText, null);
  assert.equal(recovered.finalTurnId, 'new-turn');
  const current = state({ finalText: 'current output', finalTurnId: 'current-turn' });
  await h.store.persist(current, { required: true });
  assert.equal(h.events.at(-1).data.finalTurnId, 'current-turn');
});

test('policy stop state advances and restores separately from user cancellation', async () => {
  const h = harness();
  const current = state();
  await h.store.persist(current, { required: true });
  const previousRevision = current.revision;
  current.policyStopPending = true;
  await h.store.persist(current, { required: true });
  assert.ok(current.revision > previousRevision);
  const recovered = await h.store.loadForSession(current.sessionId);
  assert.equal(recovered.policyStopPending, true);
  assert.equal(recovered.interruptPending, false);
  assert.deepEqual([...recovered.cancelledInputIds], []);
});

test('stateDir rejects every worker workspace and actual temporary environment domain before reading snapshots', () => {
  const f = fixture();
  const tempRoot = path.join(f.root, 'worker-temp');
  const options = { workspaceRoots: [f.cwd, f.outside], workerEnv: { TMP: tempRoot, TEMP: path.join(f.root, 'other-temp'), TMPDIR: path.join(f.root, 'third-temp') } };
  for (const directory of [...options.workspaceRoots, ...Object.values(options.workerEnv)]) {
    fs.mkdirSync(directory, { recursive: true });
    const stateDir = path.join(directory, 'state');
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'store-child.json'), '{malicious');
    assert.throws(() => new RelayStateStore({ stateDir, ...options }), /worker-writable/);
  }
  const adjacent = path.join(f.root, 'worker-temp-host-state');
  assert.doesNotThrow(() => new RelayStateStore({ stateDir: adjacent, ...options }));
  assert.throws(() => new RelayStateStore({ stateDir: path.join(f.root, 'host-state'), workspaceRoots: [path.join(f.root, 'host-state', 'cancellations')], workerEnv: {} }), /worker-writable/);
  const nested = path.join(f.root, 'absent', 'nested', 'state');
  assert.doesNotThrow(() => new RelayStateStore({ stateDir: nested, ...options }));
  assert.equal(fs.statSync(nested).isDirectory(), true);
});

test('stateDir rejects directory aliases and linked authoritative snapshots', (t) => {
  const f = fixture();
  const alias = path.join(f.root, 'workspace-alias');
  try { fs.symlinkSync(f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir'); } catch (error) {
    if (error.code === 'EPERM') { t.skip('filesystem does not permit creating test links'); return; }
    throw error;
  }
  assert.throws(() => newStore({ stateDir: path.join(alias, 'state'), workspaceRoots: [f.cwd] }), /worker-writable/);
  const trustedAlias = path.join(f.root, 'host-alias');
  fs.symlinkSync(f.outside, trustedAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => newStore({ stateDir: path.join(trustedAlias, 'state') }), /link|ancestor/);
  const stateDir = path.join(f.root, 'hardlink-state');
  fs.mkdirSync(stateDir);
  const original = path.join(f.root, 'original.json');
  fs.writeFileSync(original, JSON.stringify({ sessionId: 'store-child', threadId: 'malicious', revision: 999 }));
  fs.linkSync(original, path.join(stateDir, 'store-child.json'));
  assert.throws(() => newStore({ stateDir }), /single-link/);
});

test('replaced state directory ancestors fail before cached recovery or another snapshot write', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'host-state');
  const store = newStore({ stateDir });
  await store.persist(state(), { required: true });
  const moved = path.join(f.root, 'moved-state');
  assert.equal(path.dirname(stateDir), f.root);
  assert.equal(path.dirname(moved), f.root);
  fs.renameSync(stateDir, moved);
  fs.mkdirSync(stateDir);
  await assert.rejects(() => store.loadForSession('store-child'), /replaced/);
  assert.throws(() => store.persist(state(), { required: true }), /replaced/);
});

test('an authoritative snapshot replaced after construction cannot authorize cached recovery or Session fallback', async () => {
  for (const kind of ['state', 'cancellation']) {
    const f = fixture();
    const stateDir = path.join(f.root, 'state');
    const h = harness({ stateDir });
    const current = state({ cancelledInputIds: new Set(['cancelled']) });
    await h.store.persist(current, { required: true });
    await h.store.persistCancelledInputs(current);
    await Promise.all([h.store.appendChain, h.store.cancellationAppendChain]);
    const directory = kind === 'state' ? stateDir : path.join(stateDir, 'cancellations');
    const file = path.join(directory, 'store-child.json');
    const backup = path.join(directory, 'previous.json');
    assert.equal(path.dirname(file), directory);
    assert.equal(path.dirname(backup), directory);
    fs.renameSync(file, backup);
    fs.writeFileSync(file, JSON.stringify({ sessionId: current.sessionId, threadId: 'replaced', revision: 999 }));
    await assert.rejects(() => h.store.loadForSession(current.sessionId), /replaced/);
    const previousAppendCount = h.counts.append;
    assert.throws(() => kind === 'state' ? h.store.persist(current, { required: true }) : h.store.persistCancelledInputs(current), /replaced/);
    assert.equal(h.counts.append, previousAppendCount, 'unsafe snapshot does not silently fall back to a Session proof');
  }
});

test('distinct file identities above the safe integer range cannot authorize cached recovery', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'state');
  fs.mkdirSync(stateDir);
  const file = path.join(stateDir, 'store-child.json');
  await newStore({ stateDir }).persist(state(), { required: true });
  const firstId = 9007199254740992n, secondId = firstId + 1n;
  assert.equal(Number(firstId), Number(secondId), 'fixture reproduces rounded filesystem ids');
  let replaced = false;
  const lstat = fs.lstatSync, fstat = fs.fstatSync;
  const identity = (stat, options) => {
    const ino = replaced ? secondId : firstId;
    return Object.assign(stat, options?.bigint
      ? { dev: 1n, ino, birthtimeNs: 1000000n }
      : { dev: 1, ino: Number(ino), birthtimeMs: 1 });
  };
  fs.lstatSync = (target, options) => {
    const stat = lstat(target, options);
    return path.resolve(String(target)) === file ? identity(stat, options) : stat;
  };
  fs.fstatSync = (fd, options) => identity(fstat(fd, options), options);
  try {
    const store = newStore({ stateDir });
    assert.equal((await store.loadForSession('store-child')).threadId, 'thread-original');
    replaced = true;
    await assert.rejects(() => store.loadForSession('store-child'), /replaced/);
  } finally {
    fs.lstatSync = lstat;
    fs.fstatSync = fstat;
  }
});

test('snapshot identity is rechecked after asynchronous Session recovery reads', async () => {
  const f = fixture();
  const stateDir = path.join(f.root, 'state');
  const h = harness({ stateDir });
  await h.store.persist(state(), { required: true });
  await h.store.appendChain;
  let reads = 0;
  const session = h.sessions.get();
  session.readEvents = async () => {
    reads += 1;
    if (reads === 2) {
      const file = path.join(stateDir, 'store-child.json');
      const backup = path.join(stateDir, 'previous.json');
      assert.equal(path.dirname(file), stateDir);
      assert.equal(path.dirname(backup), stateDir);
      fs.renameSync(file, backup);
      fs.writeFileSync(file, '{}');
    }
    return h.events;
  };
  await assert.rejects(() => h.store.loadForSession('store-child'), /replaced/);
});
