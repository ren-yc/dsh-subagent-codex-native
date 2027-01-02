'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { AppServerClient, Controller, fixture, until, testProcessIdentity } = require('./helpers.cjs');
const { applyRelayHost, normalizeRelayConfig } = require('../relay/host.cjs');
const { RelayHostRegistry } = require('../relay/host-registry.cjs');
const { RelayLlmAdapter } = require('../relay/adapter.cjs');
const { PRESET_ID, PROVIDER, MODEL, SERVICE_NAME, TOOL_NAME } = require('../relay/constants.cjs');
const { sessionPersistenceFixture } = require('./session-persistence.cjs');
const toolsPlugin = require('../relay/tools.cjs');

const retiredServerProcess = { pid: 42, platform: 'linux', startTime: '987654' };
const processIdentity = {
  ...testProcessIdentity,
  async inspectProcessIdentity(identity) {
    // Manually seeded starts below model a receiver whose exit is confirmed
    // once the fixture's separate retirement promise settles.
    if (identity.pid === retiredServerProcess.pid && identity.platform === retiredServerProcess.platform
      && identity.startTime === retiredServerProcess.startTime) return 'gone';
    return testProcessIdentity.inspectProcessIdentity(identity);
  },
};

const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
test('Session routing reserves the nearest live scope before checking broker availability', () => {
  const root = {};
  const context = (scope) => ({ [Symbol.for('cordis.root')]: root, scope });
  const scopes = { scopeOf: (ctx) => ctx.scope, scopeChainOf(scope) {
    const chain = [];
    for (; scope; scope = scope.parent) chain.push(scope);
    return chain;
  } };
  const registry = new RelayHostRegistry(context(), undefined, scopes);
  const parentScope = {};
  const childScope = { parent: parentScope };
  const live = { ctx: context({ parent: childScope }), session: { header: {} } };
  const addOwner = (scope) => {
    const broker = { ctx: context(scope), resolveSessionContext: () => undefined };
    const owner = { broker };
    const slot = { owners: [owner], active: owner };
    registry.owners.add(owner);
    registry.slots.set(scope, slot);
    return { owner, broker, slot };
  };
  const rootHost = addOwner();
  const parent = addOwner(parentScope);
  const child = addOwner(childScope);
  child.broker.resolveSessionContext = () => live;
  child.broker.suspended = true;
  child.slot.active = undefined;
  assert.ok(registry.brokerForSession('child') === undefined, 'a suspended owner can still discover its Session');
  rootHost.broker.resolveSessionContext = () => live;
  assert.ok(registry.brokerForSession('child') === undefined, 'an available ancestor cannot bypass the pending scope');
  assert.equal(registry.brokerForSessionGuard('child'), child.broker);
  assert.equal(registry.brokerForContext(live.ctx, [rootHost.broker, parent.broker, child.broker]), child.broker);
  child.broker.suspended = false;
  child.slot.active = child.owner;
  assert.equal(registry.brokerForSession('child'), child.broker);
  assert.ok(registry.brokerForSession('child', [rootHost.broker, parent.broker]) === undefined,
    'adapter candidate filtering cannot change scope ownership');
  child.owner.disposed = child.broker.disposed = true;
  assert.equal(registry.brokerForSession('child'), parent.broker, 'final unmount releases the scope before slot removal');
  assert.equal(registry.brokerForSessionGuard('child'), parent.broker);
  parent.owner.disposed = parent.broker.disposed = true;
  assert.equal(registry.brokerForSession('child'), rootHost.broker);
});

if (!installs.length) test('Host scope integration requires an installed DSH', (t) => {
  t.skip('Pass --dsh PATH to validate against a real installed DSH');
});
async function hostFixture(t, install) {
  const anchor = createRequire(path.join(install, 'package.json'));
  const load = (name) => import(pathToFileURL(anchor.resolve('@deepseek-ai/' + name)).href);
  const [{ Context }, { ToolsService }, { NativeToolRegistry }, { LlmRuntime, LlmAdapter }, scopes, loaderModule, registryPlugin] = await Promise.all([
    load('cordis'), load('dsh-tools'), load('dsh-tools/pipeline'), load('dsh-llm'), load('dsh-scope'),
    load('cordis-plugin-loader'), load('dsh-tool-registry-native'),
  ]);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('profileContext', { installAnchor: path.join(install, 'package.json') });
  ctx.provide('systemPrompt', { tools: () => () => {}, context: () => () => {}, section: () => () => {},
    getContextOrder: () => 10, getSectionOrder: () => 10 });
  const agents = new Map();
  const sessions = new Map();
  ctx.provide('agents', { get: (id) => agents.get(id) });
  ctx.provide('sessions', { get: (id) => sessions.get(id) });
  const presets = new Map();
  ctx.provide('agentPresets', { async register(definition) {
    assert.equal(presets.has(definition.id), false);
    presets.set(definition.id, definition);
    return () => presets.delete(definition.id);
  } });
  const activations = [];
  ctx.provide('subagents', { resolveMaxDepth: (value) => value, async startActivation(request) {
    activations.push(request); return { name: 'scoped-worker' };
  } });
  await ctx.plugin(ToolsService).await();
  ctx.tools.setRoot(new NativeToolRegistry());
  await ctx.plugin(LlmRuntime).await();
  await ctx.plugin(loaderModule.default, { baseUrl: pathToFileURL(path.join(install, 'package.json')).href }).await();
  let commits = 0;
  ctx.get('loader').commit = () => { commits += 1; };
  const mount = async (f, scope = ctx, { sessionOnly = false, persistence, maxDepth = 1 } = {}) => {
    const config = { codexBin: process.execPath, launcher: process.execPath,
      launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], fixedVersion: '0.179.0',
      workspaceRoots: [f.cwd], workerEnv: f.workerEnv, sandbox: 'workspace-write', networkAccess: false,
      relay: normalizeRelayConfig({ enabled: true, waitSliceMs: 20, maxDepth,
        ...sessionOnly ? {} : { stateDir: path.join(f.root, 'state') } }) };
    let handle;
    const fiber = scope.plugin({ name: 'relay-host-regression', apply(child) {
      handle = applyRelayHost(child, config, { deps: { AppServerClient, Controller, processIdentity } });
      if (persistence) handle.broker.storeOptions.recordApi = persistence.recordApi;
    } });
    await fiber.await();
    await handle.ready;
    await until(() => handle.broker.subagentTool?.mounted, 'scoped Host delegation mount');
    return { ...handle, fiber, config };
  };
  const child = (f, id, childContext = ctx, parentSession = 'lead') => {
    const header = { id, cwd: f.cwd, parentSession, origin: 'subagent', delegationDepth: 1, agentPreset: PRESET_ID, isSeeded: false };
    const persistence = sessionPersistenceFixture(header);
    const agent = { id, session: persistence.session };
    const workerScope = scopes.createScope(childContext, agent, { parent: scopes.scopeOf(childContext) });
    t.after(() => workerScope.dispose());
    const context = workerScope.ctx.extend({ get(name) {
      if (name === 'sessionPersistence') return persistence.backend;
      return workerScope.ctx.get(name);
    } });
    agent.ctx = context;
    agents.set(id, agent);
    sessions.set(id, agent.session);
    return { ...persistence, agent };
  };
  const run = async (broker, agent, messages) => {
    for (let i = 0; i < 30; i += 1) {
      agent.session.deriveMessages = () => messages;
      const tool = agent.ctx.get('tools')?.get(TOOL_NAME, agent);
      const result = tool ? await tool.execute({}, { agent })
        : await broker.step({ sessionId: agent.id, messages, exec: { agent } });
      if (!['running', 'uncertain'].includes(result.status)) return result;
    }
    assert.fail('scoped worker did not settle');
  };
  const transcript = (f) => {
    const file = path.join(f.codexHome, 'rpc.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  return { ctx, agents, sessions, presets, scopes, mount, child, run, transcript, activations, registryPlugin, LlmAdapter, commits: () => commits };
}

for (const install of installs) {
  for (const history of ['empty', 'previous turn']) {
    test('ancestor Host fallback retains scoped retirement with ' + history + ' history', async (t) => {
      const h = await hostFixture(t, install);
      const f = fixture();
      const lead = { id: 'retiring-scoped-lead' };
      const scope = h.scopes.createScope(h.ctx, lead);
      t.after(() => scope.dispose());
      const live = h.child(f, 'ancestor-retiring-worker', scope.ctx, lead.id);
      const root = await h.mount(f, h.ctx, { sessionOnly: true, persistence: live });
      const scoped = await h.mount(f, scope.ctx, { sessionOnly: true, persistence: live });
      const service = h.ctx.get(SERVICE_NAME);
      assert.equal(service.brokerForSession(live.agent.id), scoped.broker);
      const state = scoped.broker.ensureSession(live.agent.id);
      const threadId = 'thread-retiring';
      const previousTurnId = history === 'empty' ? null : 'previous-turn';
      fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify({ nextThread: 2, nextTurn: 2,
        threads: { [threadId]: { id: threadId, cwd: f.cwd, turns: previousTurnId
          ? [{ id: previousTurnId, status: 'completed', items: [] }] : [] } } }));
      const messages = [{ id: 'pending-input', role: 'user', content: [{ type: 'text', text: 'pending ancestor instruction' }] }];
      live.agent.session.deriveMessages = () => messages;
      Object.assign(state, { threadId, durableBound: true, loadedFromStore: true, phase: 'uncertain',
        lastTurnId: previousTurnId, turnsOnThread: previousTurnId ? 1 : 0, processedIds: new Set(['pending-input']),
        inflightOp: { kind: 'start', clientId: 'pending-client', text: 'pending ancestor instruction',
          messageIds: ['pending-input'], expectedPrevTurnId: previousTurnId, expectedTurnId: null,
          startedAt: Date.now(), serverProcess: retiredServerProcess } });
      await scoped.broker.persistDurable(state);
      await scoped.broker.store.appendChain;
      let retire;
      const retired = new Promise((resolve) => { retire = resolve; });
      t.after(retire);
      state.runtime = { client: { retired }, dispose() {} };
      await scoped.fiber.dispose();
      assert.equal(scoped.broker.disposed, true, 'the scoped Host is finally unmounted');
      assert.equal(service.brokerForSession(live.agent.id), root.broker, 'the running root Host takes over through ancestor fallback');
      assert.equal(scoped.broker.retiredTransportPending(live.agent.id), true);
      assert.equal(root.broker.pendingRetirements.size, 0, 'fallback does not activate or copy from the retired scoped owner');
      assert.equal(root.broker.retiredTransportPending(live.agent.id), true);
      const result = await root.broker.step({ sessionId: live.agent.id, messages, exec: { agent: live.agent } });
      assert.equal(result.status, 'uncertain');
      const pending = root.broker.getState(live.agent.id);
      assert.equal(pending.inflightOp.clientId, 'pending-client');
      assert.equal(pending.processedIds.has('pending-input'), true);
      assert.equal(root.broker.pendingInputs(pending, messages).pending.length, 0);
      assert.equal(h.transcript(f).filter((rpc) => rpc.method === 'turn/start').length, 0);
      assert.ok(h.transcript(f).some((rpc) => rpc.method === 'thread/turns/list' && rpc.params.itemsView === 'full'));
      const unrelated = h.child(f, 'unrelated-root-worker');
      assert.equal(root.broker.retiredTransportPending(unrelated.agent.id), false);
      assert.equal(root.broker.retiredTransportPending(live.agent.id), true, 'other sessions cannot clear the retirement');
      retire();
      await scoped.broker.retirement;
      assert.equal(root.broker.retiredTransportPending(live.agent.id), false);
      await root.broker.reconcilePendingState(pending, pending.runtime, f.cwd, null);
      assert.equal(pending.inflightOp, undefined);
      assert.equal(pending.processedIds.has('pending-input'), false);
      assert.equal(root.broker.pendingInputs(pending, messages).pending.length, 1);
      assert.equal((await h.run(root.broker, live.agent, messages)).status, 'completed');
      assert.equal(h.transcript(f).filter((rpc) => rpc.method === 'turn/start'
        && rpc.params.input[0].text === 'pending ancestor instruction').length, 1);
      await root.fiber.dispose();
    });
  }

  for (const handoff of ['confirmed', 'restored', 'reloaded']) {
    const held = handoff !== 'confirmed';
    test('Host retirement ' + handoff + ' preserves start delivery evidence across ownership changes', async (t) => {
      const h = await hostFixture(t, install);
      const f = fixture();
      const live = h.child(f, 'retiring-worker');
      const old = await h.mount(f, h.ctx, { persistence: live });
      const state = old.broker.ensureSession(live.agent.id);
      const threadId = 'thread-existing';
      const messages = [{ id: 'pending-input', role: 'user', content: [{ type: 'text', text: 'pending handoff instruction' }] }];
      live.agent.session.deriveMessages = () => messages;
      fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify({ nextThread: 2, nextTurn: 2,
        threads: { [threadId]: { id: threadId, cwd: f.cwd, turns: [{ id: 'previous-turn', status: 'completed', items: [] }] } } }));
      Object.assign(state, { threadId, durableBound: true, loadedFromStore: true, phase: 'uncertain',
        lastTurnId: 'previous-turn', turnsOnThread: 1, processedIds: new Set(['pending-input']),
        inflightOp: { kind: 'start', clientId: 'pending-client', text: 'pending handoff instruction',
          messageIds: ['pending-input'], expectedPrevTurnId: 'previous-turn', expectedTurnId: null,
          startedAt: Date.now(), serverProcess: retiredServerProcess } });
      await old.broker.persistDurable(state);
      await old.broker.store.appendChain;
      let retire;
      const retired = new Promise((resolve) => { retire = resolve; });
      t.after(retire);
      state.runtime = { client: { retired }, dispose() {} };
      if (handoff === 'reloaded') await old.fiber.dispose();
      let activated = false;
      const mounting = h.mount(f, h.ctx, { persistence: live }).then((handle) => { activated = true; return handle; });
      await until(() => old.broker.suspended || (handoff === 'reloaded' && old.broker.disposed), 'old Host retired for handoff');
      assert.equal(activated, false);
      assert.equal(old.broker.retiredTransportPending(live.agent.id), true);
      if (!held) retire();
      const replacement = await mounting;
      assert.equal(replacement.broker.retiredTransportPending(live.agent.id), held);
      let active = replacement;
      if (held) {
        const check = async (broker) => {
          const result = await broker.step({ sessionId: live.agent.id, messages, exec: { agent: live.agent } });
          assert.equal(result.status, 'uncertain');
          const pending = broker.getState(live.agent.id);
          assert.equal(pending.inflightOp.clientId, 'pending-client');
          assert.equal(pending.processedIds.has('pending-input'), true);
          assert.equal(h.transcript(f).filter((rpc) => rpc.method === 'turn/start').length, 0);
        };
        await check(replacement.broker);
        if (handoff === 'restored') {
          await replacement.fiber.dispose();
          await until(() => h.ctx.get(SERVICE_NAME)?.broker === old.broker, 'old Host restored with pending retirement');
          active = old;
          await check(old.broker);
        }
        retire();
      }
      await active.broker.retirement;
      const result = await h.run(active.broker, live.agent, messages);
      assert.equal(result.status, 'completed');
      assert.equal(result.threadId, threadId);
      assert.equal(h.transcript(f).filter((rpc) => rpc.method === 'turn/start').length, 1);
      assert.equal(active.broker.pendingRetirements.size, 0);
      if (handoff !== 'restored') await replacement.fiber.dispose();
      await old.fiber.dispose();
    });
  }

  test('Host scope resolution retries after a transient loader import failure', async (t) => {
    const anchor = createRequire(path.join(install, 'package.json'));
    const load = (name) => import(pathToFileURL(anchor.resolve('@deepseek-ai/' + name)).href);
    const [{ Context }, scopes] = await Promise.all([load('cordis'), load('dsh-scope')]);
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    let imports = 0;
    const failure = new Error('synthetic scope import failure');
    ctx.provide('loader', { async import(name) {
      assert.equal(name, '@deepseek-ai/dsh-scope');
      if (++imports === 1) throw failure;
      return scopes;
    } });
    ctx.provide('llm', { registerAdapter: () => () => {} });
    ctx.provide('agentPresets', { register: () => () => {} });
    const config = { workspaceRoots: [process.cwd()], relay: normalizeRelayConfig({ enabled: true, registerSubagentTool: false }) };
    const mount = () => {
      let handle;
      const fiber = ctx.plugin({ apply(child) { handle = applyRelayHost(child, config); } });
      return { fiber, handle: () => handle };
    };
    const first = mount();
    await first.fiber.await();
    await assert.rejects(first.handle().ready, (error) => error === failure);
    await first.fiber.dispose();
    const second = mount();
    await second.fiber.await();
    await second.handle().ready;
    assert.equal(imports, 2);
    assert.equal(ctx.get(SERVICE_NAME).broker, second.handle().broker);
    await second.fiber.dispose();
  });

  for (const sessionOnly of [true, false]) {
    test('restored Host rechecks worker authority and persisted cursors with ' + (sessionOnly ? 'Session-only' : 'dual storage'), async (t) => {
      const h = await hostFixture(t, install);
      const f = fixture();
      const live = h.child(f, 'restored-worker');
      const old = await h.mount(f, h.ctx, { sessionOnly, persistence: live });
      const state = old.broker.ensureSession(live.agent.id);
      const threadId = 'thread-existing';
      const turns = [{ id: 'turn-old', status: 'completed', items: [
        { id: 'old-user', type: 'userMessage', clientId: 'old-client', content: [{ type: 'text', text: 'already processed' }] },
        { id: 'old-answer', type: 'agentMessage', text: 'OLD RESULT' },
      ] }];
      const server = { nextThread: 2, nextTurn: 3, threads: { [threadId]: { id: threadId, cwd: f.cwd, turns } } };
      fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify(server));
      Object.assign(state, { threadId, durableBound: true, loadedFromStore: true, lastTurnId: 'turn-old',
        turnsOnThread: 1, processedIds: new Set(['old-input']), processedCount: 1 });
      await old.broker.persistDurable(state);
      await old.broker.store.appendChain;
      const messages = [{ id: 'old-input', role: 'user', content: [{ type: 'text', text: 'already processed' }] }];
      const before = await h.run(old.broker, live.agent, messages);
      assert.equal(before.text, 'OLD RESULT');
      assert.equal(old.broker.adapterSnapshot(live.agent.id).text, 'OLD RESULT');
      old.broker.nextToolCall(live.agent.id);
      const receipt = state.adapterCallReceipt;
      receipt.finished = true;
      state.inflightOp = { kind: 'start', clientId: 'old-client', messageIds: ['old-input'], text: 'already processed', startedAt: Date.now() };
      await old.broker.persistDurable(state);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      t.after(() => release());
      const lock = old.broker.withChildLock(live.agent.id, () => gate);
      const lateSignal = new AbortController();
      const queued = old.broker.step({ sessionId: live.agent.id, messages: [...messages,
        { id: 'queued-input', role: 'user', content: [{ type: 'text', text: 'queued before replacement' }] }],
        exec: { agent: live.agent, signal: lateSignal.signal } });
      const rejected = assert.rejects(queued, { name: 'RelaySuspendedError' });
      const replacement = await h.mount(f, h.ctx, { sessionOnly, persistence: live });
      assert.equal(old.broker.adapterSnapshot(live.agent.id), undefined);
      turns.push({ id: 'turn-current', status: 'completed', items: [{ id: 'new-answer', type: 'agentMessage', text: 'CURRENT RESULT' }] });
      fs.writeFileSync(path.join(f.codexHome, 'state.json'), JSON.stringify(server));
      const latest = await h.run(replacement.broker, live.agent, messages);
      assert.equal(latest.text, 'CURRENT RESULT');
      const current = replacement.broker.getState(live.agent.id);
      current.processedIds.add('replacement-input');
      current.processedCount = 2;
      await replacement.broker.persistDurable(current);
      await replacement.broker.store.appendChain;
      await replacement.fiber.dispose();
      await until(() => h.ctx.get(SERVICE_NAME)?.broker === old.broker && old.broker.subagentTool?.mounted, 'old Host restored');
      assert.equal(old.broker.adapterSnapshot(live.agent.id), undefined);
      assert.equal(state.adapterCallReceipt, undefined);
      lateSignal.abort();
      release();
      await lock;
      await rejected;
      await old.broker.hydrateState(state);
      assert.equal(state.inflightOp, undefined);
      messages.push({ id: 'replacement-input', role: 'user', content: [{ type: 'text', text: 'processed by replacement' }] });
      const adapter = new RelayLlmAdapter({ broker: old.broker });
      const chunks = [];
      for await (const chunk of adapter.stream({ sessionId: live.agent.id, provider: PROVIDER, model: MODEL, messages, tools: [{ name: TOOL_NAME }] })) chunks.push(chunk);
      assert.equal(chunks[0].blockType, 'tool-call');
      const count = h.transcript(f).filter((rpc) => rpc.method === 'thread/turns/list').length;
      const result = await h.run(old.broker, live.agent, messages);
      assert.equal(result.status, 'completed');
      assert.equal(result.turnId, 'turn-current');
      assert.equal(result.text, 'CURRENT RESULT');
      assert.ok(h.transcript(f).filter((rpc) => rpc.method === 'thread/turns/list').length > count);
      assert.deepEqual([...state.processedIds], ['old-input', 'replacement-input']);
      assert.equal(state.cancelledInputIds.size, 0);
      assert.deepEqual(h.transcript(f).filter((rpc) => ['thread/start', 'turn/start', 'turn/steer'].includes(rpc.method)), []);
      messages.push({ id: 'fresh-input', role: 'user', content: [{ type: 'text', text: 'fresh execution after restore' }] });
      const executed = await h.run(old.broker, live.agent, messages);
      assert.equal(executed.status, 'completed');
      assert.equal(executed.threadId, threadId);
      const starts = h.transcript(f).filter((rpc) => rpc.method === 'turn/start');
      assert.equal(starts.length, 1);
      assert.equal(starts[0].params.input[0].text, 'fresh execution after restore');
      assert.equal(h.commits(), 0);
      await old.fiber.dispose();
    });

    test('a pending Stop cannot cancel fresh work after Host restoration with ' + (sessionOnly ? 'Session-only' : 'dual storage'), async (t) => {
      const h = await hostFixture(t, install);
      const f = fixture();
      const live = h.child(f, 'restored-stop-worker');
      const old = await h.mount(f, h.ctx, { sessionOnly, persistence: live });
      const message = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] });
      const messages = [message('seed-input', 'seed task before handoff')];
      const first = await h.run(old.broker, live.agent, messages);
      assert.equal(first.status, 'completed');
      await old.broker.store.appendChain;
      messages.push(message('cancelled-input', 'cancelled task before handoff'));
      let releaseLock, releaseAbort, entered;
      const gate = new Promise((resolve) => { releaseLock = resolve; });
      const abortGate = new Promise((resolve) => { releaseAbort = resolve; });
      const locked = new Promise((resolve) => { entered = resolve; });
      t.after(() => { releaseLock(); releaseAbort(); });
      const lock = old.broker.withChildLock(live.agent.id, async () => { entered(); await gate; });
      await locked;
      const queued = old.broker.step({ sessionId: live.agent.id, messages: [...messages], exec: { agent: live.agent } })
        .then((result) => ({ result }), (error) => ({ error }));
      const withChildLock = old.broker.withChildLock.bind(old.broker);
      // Let the old lock settle, but hold the abort caller's completion until
      // the restored lifecycle has executed and persisted its fresh input.
      old.broker.withChildLock = (...args) => withChildLock(...args).then(
        async (result) => { await abortGate; return result; },
        async (error) => { await abortGate; throw error; },
      );
      // Persist the Stop record now, delaying its acknowledgement past restore.
      const persist = old.broker.store.persist.bind(old.broker.store);
      old.broker.store.persist = (...args) => persist(...args).then(async (result) => { await abortGate; return result; });
      const stopping = old.broker.abortChild(live.agent.id, 'Stop pending across Host handoff')
        .then((result) => ({ result }), (error) => ({ error }));
      old.broker.store.persist = persist;
      old.broker.withChildLock = withChildLock;
      const state = old.broker.getState(live.agent.id);
      assert.equal(state.abortRequested, true);
      await state.cancellationWrite;
      await old.broker.store.cancellationAppendChain;
      await old.broker.store.appendChain;
      const records = async () => {
        const handle = await live.backend.open(live.agent.id, 'read');
        try { return (await handle.read(0, live.session.seq)).events; }
        finally { await handle.close(); }
      };
      const cancellationRecords = (events) => events.filter((event) => event.type.endsWith('/relay-cancellation'));
      const stateRecords = (events) => events.filter((event) => event.type.endsWith('/relay-state'));
      assert.ok(cancellationRecords(await records()).some((event) => event.data.cancelledInputIds.includes('cancelled-input')));
      assert.equal(stateRecords(await records()).at(-1).data.interruptPending, true);

      const replacement = await h.mount(f, h.ctx, { sessionOnly, persistence: live });
      messages.push(message('replacement-input', 'completed task from replacement'));
      const completed = await h.run(replacement.broker, live.agent, messages);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.threadId, first.threadId);
      await replacement.broker.persistDurable(replacement.broker.getState(live.agent.id));
      await replacement.broker.store.appendChain;
      const newer = stateRecords(await records()).at(-1).data;
      assert.equal(newer.phase, 'completed');
      assert.equal(newer.interruptPending, false);
      assert.ok(newer.processedIds.includes('replacement-input'));
      await replacement.fiber.dispose();
      await until(() => h.ctx.get(SERVICE_NAME)?.broker === old.broker && old.broker.subagentTool?.mounted, 'old Host restored after pending Stop');
      messages.push(message('fresh-input', 'fresh task after pending Stop handoff'));
      const working = h.run(old.broker, live.agent, messages);
      releaseLock();
      await lock;
      const result = await working;
      assert.equal(result.status, 'completed');
      assert.equal(result.threadId, first.threadId);
      assert.equal(state.abortRequested, false);
      assert.equal(state.interruptPending, false);
      await old.broker.store.appendChain;
      const persisted = await old.broker.store.loadForSession(live.agent.id);
      assert.equal(persisted.phase, 'completed');
      assert.ok(persisted.processedIds.has('fresh-input'));
      assert.ok(persisted.cancelledInputIds.has('cancelled-input'));
      assert.equal(persisted.cancelledInputIds.has('fresh-input'), false);
      assert.equal(persisted.cancelledInputIds.has('replacement-input'), false);
      const durableEvents = await records();
      assert.ok(stateRecords(durableEvents).at(-1).data.processedIds.includes('fresh-input'));
      assert.ok(cancellationRecords(durableEvents).every((event) => !event.data.cancelledInputIds.includes('fresh-input')));
      if (!sessionOnly) {
        const snapshot = old.broker.store.getSnapshot(live.agent.id);
        assert.ok(snapshot.processedIds.includes('fresh-input'));
        assert.equal(snapshot.cancelledInputIds.includes('fresh-input'), false);
      }
      const beforeLateAbort = JSON.stringify(old.broker.serializableState(state));
      const beforeLateEvents = JSON.stringify(live.session.events);
      const interrupts = () => h.transcript(f).filter((rpc) => rpc.method === 'turn/interrupt').length;
      const beforeLateInterrupts = interrupts();
      releaseAbort();
      assert.equal((await stopping).error?.name, 'RelaySuspendedError');
      assert.equal((await queued).error?.name, 'RelaySuspendedError');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(state.abortRequested, false);
      assert.equal(state.cancellationPersistenceError, undefined);
      assert.equal(JSON.stringify(old.broker.serializableState(state)), beforeLateAbort);
      assert.equal(JSON.stringify(live.session.events), beforeLateEvents);
      assert.equal(interrupts(), beforeLateInterrupts);
      const starts = h.transcript(f).filter((rpc) => rpc.method === 'turn/start');
      assert.deepEqual(starts.map((rpc) => rpc.params.input[0].text), [
        'seed task before handoff', 'completed task from replacement', 'fresh task after pending Stop handoff',
      ]);
      assert.equal(h.commits(), 0);
      await old.fiber.dispose();
    });
  }

  for (const routing of ['scope hierarchy', 'parent Session']) {
    test('scoped Host handoff never routes child execution to root through ' + routing, async (t) => {
      const h = await hostFixture(t, install);
      const rootFiles = fixture();
      const childFiles = fixture();
      const scopedLead = { id: 'handoff-lead' };
      const scope = h.scopes.createScope(h.ctx, scopedLead);
      t.after(() => scope.dispose());
      const leadSession = { id: scopedLead.id, header: { id: scopedLead.id } };
      h.agents.set(scopedLead.id, { id: scopedLead.id, ctx: scope.ctx, session: leadSession });
      h.sessions.set(scopedLead.id, leadSession);
      const presetScope = h.scopes.createScope(routing === 'scope hierarchy' ? scope.ctx : h.ctx, {},
        routing === 'scope hierarchy' ? { parent: scopedLead } : undefined);
      t.after(() => presetScope.dispose());
      const live = h.child(childFiles, 'handoff-worker', presetScope.ctx, scopedLead.id);
      const root = await h.mount(rootFiles);
      const old = await h.mount(childFiles, scope.ctx, { persistence: live });
      await presetScope.ctx.plugin(h.registryPlugin, { allow: [TOOL_NAME] }).await();
      await presetScope.ctx.plugin(toolsPlugin).await();
      const stepTool = h.ctx.tools.get(TOOL_NAME, live.agent);
      assert.ok(stepTool);
      const service = h.ctx.get(SERVICE_NAME);
      assert.equal(service.brokerForSession(live.agent.id), old.broker);
      const calls = { metadata: 0, stream: 0 };
      class OrdinaryAdapter extends h.LlmAdapter {
        providerInfo(provider) { return { id: provider, name: 'Ordinary handoff test provider' }; }
        async resolveModel(provider, model) { calls.metadata += 1; return { provider, id: model, name: model }; }
        async *stream() { calls.stream += 1; yield { type: 'finish', reason: { kind: 'stop' } }; }
      }
      h.ctx.get('llm').registerAdapter(['ordinary-provider'], new OrdinaryAdapter());
      const ordinaryRoute = { provider: 'ordinary-provider', model: 'ordinary-model' };
      const runPreStep = (agent, modelSelection) => h.ctx.waterfall(h.scopes.scopeTarget({}, agent), 'agent/pre-step', {
        agent, modelSelection, messages: [],
      }, async () => {
        await h.ctx.get('llm').prepareCall(modelSelection);
        return { kind: 'enter', messages: [] };
      });
      const collect = async (request) => {
        const chunks = [];
        for await (const chunk of h.ctx.get('llm').stream(request)) chunks.push(chunk);
        return chunks;
      };
      const messages = [{ id: 'before-handoff', role: 'user', content: [{ type: 'text', text: 'before handoff' }] }];
      const first = await h.run(old.broker, live.agent, messages);
      assert.equal(first.status, 'completed');
      await old.broker.store.appendChain;

      // Hold the actual registration fiber's asynchronous cleanup, leaving
      // the updater between suspending the old broker and activating the next.
      const registration = [...h.ctx.registry.values()].flatMap((runtime) => [...runtime.fibers])
        .find((fiber) => fiber.parent === old.fiber.ctx && fiber.name === 'codex-native-relay-host-owner');
      assert.ok(registration);
      let release, teardownStarted = false;
      const gate = new Promise((resolve) => { release = resolve; });
      registration.ctx.effect(() => async () => { teardownStarted = true; await gate; }, 'held registration teardown');
      const request = { provider: PROVIDER, model: MODEL, sessionId: live.agent.id, messages, tools: [{ name: TOOL_NAME }] };
      const replacing = h.mount(childFiles, scope.ctx, { persistence: live });
      let replacement;
      try {
        await until(() => teardownStarted, 'old scoped registration teardown');
        assert.equal(old.broker.suspended, true);
        assert.equal(root.broker.suspended, false);
        assert.equal(service.broker, root.broker);
        const pending = scope.ctx.get(SERVICE_NAME);
        assert.ok(pending.broker !== old.broker);
        assert.equal(pending.broker.suspended, true);
        assert.equal(typeof pending.step, 'function');
        assert.ok(service.brokerForSession(live.agent.id) === undefined);
        await assert.rejects(stepTool.execute({}, { agent: live.agent }), /no Host owns this child Session scope/);
        await assert.rejects(() => collect({ ...request, ...ordinaryRoute }), /do not support model switching.*Restore/);
        await assert.rejects(() => collect({ ...request, provider: PROVIDER, model: 'other-model' }), /do not support model switching.*Restore/);
        for (const route of [ordinaryRoute, { provider: PROVIDER, model: MODEL }]) {
          await assert.rejects(() => collect({ ...request, ...route, purpose: 'compaction' }), /compaction is not supported/);
        }
        await assert.rejects(() => runPreStep(live.agent, ordinaryRoute), /do not support model switching.*Restore/);
        await assert.rejects(() => runPreStep(live.agent, { provider: PROVIDER, model: MODEL }), /no Host owns this child Session scope/);
        assert.deepEqual(calls, { metadata: 0, stream: 0 });
        await assert.rejects(() => collect(request), /no Host owns this child Session scope/);
        assert.equal(root.broker.getState(live.agent.id), undefined);
        assert.deepEqual(h.transcript(rootFiles), []);
        const ordinary = h.child(childFiles, 'handoff-ordinary', presetScope.ctx, scopedLead.id);
        ordinary.session.header = Object.freeze({ ...ordinary.session.header, origin: 'user' });
        assert.equal((await collect({ ...request, ...ordinaryRoute, sessionId: ordinary.agent.id, purpose: 'compaction' }))[0].reason.kind, 'stop');
        assert.equal((await runPreStep(ordinary.agent, ordinaryRoute)).kind, 'enter');
        assert.deepEqual(calls, { metadata: 2, stream: 1 }, 'non-relay Sessions pass both guards during handoff');
      } finally {
        release();
        replacement = await replacing;
      }
      assert.equal(service.brokerForSession(live.agent.id), replacement.broker);
      const chunks = [];
      for await (const chunk of h.ctx.get('llm').stream(request)) chunks.push(chunk);
      assert.equal(chunks[0].blockType, 'tool-call');
      messages.push({ id: 'after-handoff', role: 'user', content: [{ type: 'text', text: 'after handoff' }] });
      const result = await h.run(replacement.broker, live.agent, messages);
      assert.equal(result.status, 'completed');
      assert.equal(result.threadId, first.threadId);
      assert.deepEqual(h.transcript(childFiles).filter((rpc) => rpc.method === 'turn/start')
        .map((rpc) => rpc.params.input[0].text), ['before handoff', 'after handoff']);
      assert.equal(root.broker.getState(live.agent.id), undefined);
      await replacement.fiber.dispose();
      assert.equal(service.brokerForSession(live.agent.id), old.broker);
      await old.fiber.dispose();
      assert.equal(service.brokerForSession(live.agent.id), root.broker);
      assert.equal((await collect(request))[0].blockType, 'tool-call', 'final scoped unmount restores the ancestor route');
      assert.equal((await runPreStep(live.agent, { provider: PROVIDER, model: MODEL })).kind, 'enter');
      assert.equal(h.commits(), 0);
    });
  }

  for (const unload of ['root-first', 'child-first']) {
    test('scoped Hosts coexist on the default route and unload independently: ' + unload, async (t) => {
      const h = await hostFixture(t, install);
      const rootFiles = fixture();
      const childFiles = fixture();
      const scopedLead = { id: 'scoped-lead' };
      const scope = h.scopes.createScope(h.ctx, scopedLead);
      t.after(() => scope.dispose());
      const leadSession = { id: scopedLead.id, header: { id: scopedLead.id } };
      h.agents.set(scopedLead.id, { id: scopedLead.id, ctx: scope.ctx, session: leadSession });
      h.sessions.set(scopedLead.id, leadSession);
      const root = await h.mount(rootFiles);
      const rootTool = h.ctx.tools.get('subagent_codex');
      const child = await h.mount(childFiles, scope.ctx, { maxDepth: 3 });
      assert.equal(h.ctx.get(SERVICE_NAME).broker, root.broker);
      assert.equal(scope.ctx.get(SERVICE_NAME).broker, child.broker);
      assert.equal(root.broker.suspended, false);
      assert.equal(h.ctx.tools.get('subagent_codex'), rootTool);
      const childTool = h.ctx.tools.get('subagent_codex', scopedLead);
      assert.notEqual(childTool, rootTool);
      assert.equal(h.ctx.tools.getAll().filter((tool) => tool.name === 'subagent_codex').length, 1);
      assert.equal(h.ctx.tools.getAll(scopedLead).filter((tool) => tool.name === 'subagent_codex').length, 1);
      await rootTool.execute({ prompt: 'root task' }, { agent: { id: 'root-lead' } });
      await childTool.execute({ prompt: 'child task' }, { agent: scopedLead });
      assert.deepEqual(h.activations.map((request) => request.maxDepth), [1, 3]);
      assert.equal(h.presets.size, 1);
      const presetKey = {};
      const ordinaryPresetScope = h.scopes.createScope(h.ctx, presetKey);
      t.after(() => ordinaryPresetScope.dispose());
      await ordinaryPresetScope.ctx.plugin(h.registryPlugin, { allow: [TOOL_NAME] }).await();
      await ordinaryPresetScope.ctx.plugin(toolsPlugin).await();
      const rootWorker = h.child(rootFiles, 'root-worker', ordinaryPresetScope.ctx);
      const childWorker = h.child(childFiles, 'scoped-worker', ordinaryPresetScope.ctx, scopedLead.id);
      const stepTool = h.ctx.tools.get(TOOL_NAME, rootWorker.agent);
      assert.ok(stepTool);
      assert.equal(h.ctx.tools.get(TOOL_NAME, childWorker.agent), stepTool);
      const sharedService = h.ctx.get(SERVICE_NAME);
      assert.equal(sharedService.brokerForSession(rootWorker.agent.id), root.broker);
      assert.equal(sharedService.brokerForSession(childWorker.agent.id), child.broker);
      const request = (agent) => ({ provider: PROVIDER, model: MODEL, sessionId: agent.id, messages: [], tools: [{ name: TOOL_NAME }] });
      for (const agent of [rootWorker.agent, childWorker.agent]) {
        const chunks = [];
        for await (const chunk of h.ctx.get('llm').stream(request(agent))) chunks.push(chunk);
        assert.equal(chunks[0].blockType, 'tool-call');
      }
      const rootMessages = [{ id: 'root-input', role: 'user', content: [{ type: 'text', text: 'root worker task' }] }];
      const childMessages = [{ id: 'child-input', role: 'user', content: [{ type: 'text', text: 'child worker task' }] }];
      assert.equal((await h.run(root.broker, rootWorker.agent, rootMessages)).status, 'completed');
      assert.equal((await h.run(child.broker, childWorker.agent, childMessages)).status, 'completed');
      assert.equal(root.broker.getState(childWorker.agent.id), undefined);
      assert.equal(child.broker.getState(rootWorker.agent.id), undefined);
      assert.deepEqual([...root.broker.getState(rootWorker.agent.id).processedIds], ['root-input']);
      assert.deepEqual([...child.broker.getState(childWorker.agent.id).processedIds], ['child-input']);
      const first = unload === 'root-first' ? root : child;
      const remaining = unload === 'root-first' ? child : root;
      await first.fiber.dispose();
      assert.equal(remaining.broker.disposed, false);
      assert.equal(remaining.broker.suspended, false);
      assert.equal(h.presets.size, 1);
      if (unload === 'root-first') {
        assert.equal(h.ctx.tools.get('subagent_codex'), undefined);
        assert.equal(h.ctx.tools.get('subagent_codex', scopedLead), childTool);
        assert.equal(scope.ctx.get(SERVICE_NAME).broker, child.broker);
        assert.equal((await h.run(child.broker, childWorker.agent, childMessages)).status, 'completed');
      } else {
        assert.equal(h.ctx.tools.get('subagent_codex'), rootTool);
        assert.equal(h.ctx.get(SERVICE_NAME).broker, root.broker);
        assert.equal((await h.run(root.broker, rootWorker.agent, rootMessages)).status, 'completed');
      }
      await remaining.fiber.dispose();
      assert.equal(h.ctx.get(SERVICE_NAME), undefined);
      assert.equal(h.presets.size, 0);
      assert.equal(h.ctx.get('llm').listProviders().length, 0);
      assert.equal(h.commits(), 0);
    });
  }
}
