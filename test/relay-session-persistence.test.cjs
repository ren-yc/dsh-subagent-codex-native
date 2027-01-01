'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { fixture } = require('./helpers.cjs');
const { RelayStateStore, RECORD_TYPE, CANCELLATION_RECORD_TYPE } = require('../relay/store.cjs');

for (const backendName of ['jsonl', 'sqlite']) {
  test(`Session-only records prove durability through the real DSH ${backendName} backend`, { timeout: 20000 }, async (t) => {
    const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
    if (!installs.length) { t.skip('Pass --dsh PATH to validate public Session persistence'); return; }
    const anchor = createRequire(path.join(installs[0], 'package.json'));
    const load = (name) => import(pathToFileURL(anchor.resolve(`@deepseek-ai/${name}`)).href);
    const [{ Context }, sessionApi, { PersistedSessionDataService }, backendPlugin] = await Promise.all([
      load('cordis'), load('dsh-session-store'), load('dsh-session-data-persisted'), load(`dsh-session-persistence-${backendName}`),
    ]);
    const f = fixture();
    const root = new Context();
    const mounted = root.plugin(backendPlugin, { root: path.join(f.root, 'sessions'), compression: 'none' });
    t.after(async () => { await root.fiber.dispose(); });
    await mounted.await();
    let session;
    let data;
    let detach;
    const childFiber = root.plugin({
      name: 'test-persisted-relay-child',
      async apply(childCtx) {
        const sessionData = new PersistedSessionDataService(childCtx);
        const sessions = new sessionApi.SessionStore(childCtx);
        data = await sessionData.create(`relay-${backendName}-child`, {
          cwd: f.cwd, parentSession: 'lead', origin: 'subagent', delegationDepth: 1, agentPreset: 'codex-native-relay',
        });
        session = sessions.prepare(data, { mode: 'create' });
        await data.flush();
        detach = sessions.enter(session);
        sessions.announce(session);
      },
    });
    await childFiber.await();
    t.after(async () => { detach?.(); await data?.close(); });
    const childCtx = childFiber.ctx;
    const agent = { id: session.id, session, ctx: childCtx };
    const store = new RelayStateStore({
      ctx: childCtx, recordApi: sessionApi, resolveSessionContext: () => ({ agent, ctx: childCtx, session }),
    });
    const current = { sessionId: session.id, threadId: 'real-backend-thread', durableBound: true, phase: 'running',
      processedIds: new Set(['delivered']), cancelledInputIds: new Set(['stopped']), revision: 0 };
    assert.equal(await store.persist(current, { required: true }), true);
    assert.equal(await store.persistCancelledInputs(current), true);
    const read = await childCtx.get('sessionPersistence').open(session.id, 'read');
    let events;
    try { events = (await read.read()).events; } finally { await read.close(); }
    const records = events.filter((event) => event.type === RECORD_TYPE || event.type === CANCELLATION_RECORD_TYPE);
    assert.equal(records.length, 2);
    assert.ok(records.every((event) => event.ignorable === true && typeof event.data.proofId === 'string'));
    const recovered = await new RelayStateStore({ ctx: childCtx, recordApi: sessionApi }).loadForSession(session.id);
    assert.equal(recovered.threadId, current.threadId);
    assert.deepEqual([...recovered.processedIds], ['delivered']);
    assert.deepEqual([...recovered.cancelledInputIds], ['stopped']);
  });
}
