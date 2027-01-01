'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const {
  MODEL,
  PRESET_ID,
  PROVIDER,
  RELAY_TOOLS_SUBPATH,
  SERVICE_NAME,
  TOOL_NAME,
} = require('../relay/constants.cjs');
const { RelayBroker } = require('../relay/broker.cjs');
const { RelayLlmAdapter, lastUserText } = require('../relay/adapter.cjs');
const { normalizeRelayConfig, relayPresetDefinition, applyRelayHost } = require('../relay/host.cjs');
const toolsPlugin = require('../relay/tools.cjs');
const { fixture } = require('./helpers.cjs');

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function childContext(header, extra = {}) {
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => id === header.id ? { header, deriveMessages: () => extra.messages || [] } : undefined };
      if (name === 'sandboxPolicy' && extra.sandboxMode) return { resolve: () => ({ mode: extra.sandboxMode }) };
      if (name in extra) return extra[name];
      return undefined;
    },
    on() { return () => {}; },
  };
}

function childHeader(overrides = {}) {
  return {
    id: 'child-1',
    parentSession: 'parent-1',
    cwd: process.cwd(),
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: PRESET_ID,
    isSeeded: false,
    ...overrides,
  };
}

function firstRequest(overrides = {}) {
  return {
    provider: PROVIDER,
    model: MODEL,
    sessionId: 'child-1',
    tools: [{ name: TOOL_NAME, description: 'relay step', parameters: { type: 'object' } }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'do the probe task' }], source: { kind: 'agent-message' } },
    ],
    ...overrides,
  };
}

function makeBroker(overrides = {}) {
  const f = fixture();
  const cwd = f.cwd;
  const header = childHeader({ cwd });
  const config = normalizeRelayConfig({ enabled: true });
  const baseConfig = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [cwd],
    sandbox: 'workspace-write',
    networkAccess: true,
    relay: config,
  };
  const deps = overrides.deps || makeMockDeps();
  return {
    broker: new RelayBroker({
      config: { relay: { ...config, ...overrides.relay } },
      baseConfig,
      deps,
      logger: null,
      ctx: childContext(header, overrides.ctxExtra || {}),
    }),
    cwd,
    header,
    f,
    config,
    baseConfig,
    deps,
  };
}

function makeMockDeps() {
  const runtimes = [];
  class FakeAppServerClient {
    constructor(opts) {
      this.opts = opts;
      this.generation = 1;
      this.listeners = new Set();
      this.proc = {};
    }
    onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    dispose() { this.disposed = true; }
  }
  class FakeController {
    constructor(opts) {
      this.config = opts.config;
      this.client = opts.client;
      this.calls = { startThread: 0, startTurn: 0, steer: 0, interrupt: 0, ensureLoaded: 0 };
      this.threads = new Map();
      this.running = false;
      this.prompts = [];
      runtimes.push(this);
    }
    dispose() {}
    confineCwd(cwd) { return cwd; }
    report(tid, turnId) {
      const s = this.threads.get(tid) || {};
      const turn = turnId || s.turnId;
      const items = (s.items || []).filter((i) => i.turnId === turn);
      const msgs = items.map((i) => i.item?.text).filter(Boolean);
      return {
        thread_id: tid,
        turn_id: turn,
        status: this.running ? 'inProgress' : (s.status || 'completed'),
        latest_message: msgs[msgs.length - 1],
        cwd: s.cwd,
      };
    }
    pendingFor() { return []; }
    respond() {}
    isThreadLoaded() { return true; }
    interruptExpectedTurn(tid) { this.calls.interrupt += 1; this.running = false; return Promise.resolve({ interrupted: true }); }
    effectiveApprovalPolicy() { return { granular: { sandbox_approval: true } }; }
    sandboxPolicyObject(cwd) { return { type: 'workspaceWrite', writableRoots: [cwd] }; }
    hasAuxApproval() { return false; }
    hasAuxMode() { return false; }
    auxState = 'none';
    setAuxReviewer() {}
    setAuxBroken() {}
    async startThread({ cwd }) {
      this.calls.startThread += 1;
      const tid = `mock-thread-${this.calls.startThread}`;
      this.threads.set(tid, { cwd, turnId: null, items: [], status: 'idle' });
      return tid;
    }
    async ensureLoaded() { this.calls.ensureLoaded += 1; }
    async startTurnForThread(tid, { prompt }) {
      this.calls.startTurn += 1;
      this.prompts.push(prompt);
      const s = this.threads.get(tid);
      s.turnId = `mock-turn-${this.calls.startTurn}`;
      s.status = 'inProgress';
      this.running = true;
      const t = s.turnId;
      // Complete after a small delay so bounded slice may observe completion.
      setTimeout(() => {
        s.items.push({ turnId: t, item: { type: 'agentMessage', text: `MOCK_CODEX_REPLY: ${prompt}` } });
        s.status = 'completed';
        this.running = false;
        for (const fn of this.client.listeners) fn({ method: 'turn/completed', params: { threadId: tid } });
      }, 60).unref?.();
      return t;
    }
    async steer(tid, prompt) {
      this.calls.steer += 1;
      this.prompts.push(prompt);
      const s = this.threads.get(tid);
      s.items.push({ turnId: s.turnId, item: { type: 'agentMessage', text: `STEERED: ${prompt}` } });
    }
    fireInterruptImmediate() { this.calls.interrupt += 1; this.running = false; return Promise.resolve(true); }
    waitForTurn(tid, turnId, seconds, signal) {
      return new Promise((resolve) => {
        const check = () => {
          const s = this.threads.get(tid);
          if (!this.running || signal?.aborted || s?.status !== 'inProgress') { clearInterval(timer); resolve(); }
        };
        const timer = setInterval(check, 10);
        timer.unref?.();
        signal?.addEventListener('abort', () => { clearInterval(timer); resolve(); }, { once: true });
        setTimeout(() => { clearInterval(timer); resolve(); }, seconds * 1000).unref?.();
      });
    }
  }
  makeMockDeps.runtimes = runtimes;
  return { AppServerClient: FakeAppServerClient, Controller: FakeController };
}

test('relay config defaults and validation', () => {
  const disabled = normalizeRelayConfig(undefined);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.provider, PROVIDER);
  assert.equal(disabled.model, MODEL);
  assert.equal(disabled.preset, PRESET_ID);
  assert.equal(disabled.waitSliceMs, 2000);
  assert.equal(disabled.stateDir, undefined);
  assert.throws(() => normalizeRelayConfig({ provider: '' }), /relay\.provider/);
  assert.throws(() => normalizeRelayConfig({ model: 1 }), /relay\.model/);
  assert.throws(() => normalizeRelayConfig({ preset: ' ' }), /relay\.preset/);
  assert.throws(() => normalizeRelayConfig({ waitSliceMs: 0 }), /waitSliceMs/);
  assert.throws(() => normalizeRelayConfig({ stateDir: 'relative/path' }), /stateDir/);
  const enabled = normalizeRelayConfig({ enabled: true, stateDir: process.cwd(), waitSliceMs: 25 });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.waitSliceMs, 25);
  assert.equal(enabled.stateDir, process.cwd());
  assert.throws(() => normalizeRelayConfig('yes'), /config\.relay must be an object/);
  assert.throws(() => normalizeRelayConfig({ enabled: 'yes' }), /config\.relay\.enabled must be a boolean/);
});

test('relay preset exposes only the relay step tool and no DSH shell/file tools', () => {
  const definition = relayPresetDefinition(normalizeRelayConfig({ enabled: true }));
  assert.equal(definition.id, PRESET_ID);
  assert.equal(definition.plugins.length, 2);
  assert.deepEqual(definition.plugins[0].config.allow, [TOOL_NAME]);
  assert.equal(definition.plugins[1].name, RELAY_TOOLS_SUBPATH);
});

test('relay adapter emits standard text stream for session-title without worker work', async () => {
  const { broker } = makeBroker();
  const adapter = new RelayLlmAdapter({ broker });
  const chunks = await collect(adapter.stream(firstRequest({ purpose: 'session-title' })));
  assert.equal(chunks[0].type, 'block-start');
  assert.equal(chunks[1].type, 'text-delta');
  assert.match(chunks[1].text, /do the probe task/);
  assert.deepEqual(chunks[3], { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(broker.getState('child-1'), undefined);
  broker.dispose();
});

test('relay adapter rejects auxiliary compaction requests and non-single relay tool lists', async () => {
  const { broker } = makeBroker();
  const adapter = new RelayLlmAdapter({ broker });
  await assert.rejects(() => collect(adapter.stream(firstRequest({ purpose: 'compaction' }))), /auxiliary purpose/);
  await assert.rejects(
    () => collect(adapter.stream(firstRequest({ tools: [{ name: TOOL_NAME }, { name: 'bash' }] }))),
    /must only be offered/,
  );
  broker.dispose();
});

test('relay adapter drives broker steps: running polls, completed yields final text', async () => {
  const { broker } = makeBroker({ relay: { waitSliceMs: 15 } });
  const adapter = new RelayLlmAdapter({ broker });
  const first = await collect(adapter.stream(firstRequest()));
  assert.deepEqual(first[0], { type: 'block-start', index: 0, blockType: 'tool-call' });
  assert.equal(first[1].type, 'tool-call-delta');
  assert.equal(first[1].name, TOOL_NAME);
  assert.equal(first[1].argumentsDelta, '{}');
  assert.deepEqual(first[3], { type: 'finish', reason: { kind: 'tool-calls' } });

  // Feed tool results until the adapter stops with text.
  const messages = [...firstRequest().messages];
  let lastAssistant;
  for (let i = 0; i < 50; i += 1) {
    const chunks = await collect(adapter.stream(firstRequest({ messages })));
    if (chunks[0].blockType === 'text') {
      lastAssistant = chunks[2].block;
      break;
    }
    const call = chunks[2].block;
    messages.push({ role: 'assistant', content: [call], source: { kind: 'model', provider: PROVIDER, model: MODEL } });
    const result = await broker.step({
      sessionId: 'child-1',
      messages,
      exec: { agent: { id: 'child-1' } },
      visibleTools: [TOOL_NAME],
      hiddenToolsVisible: {},
    });
    messages.push({
      role: 'tool',
      toolCallId: call.id,
      source: { kind: 'tool', callId: call.id },
      content: [{ type: 'text', text: JSON.stringify(result) }],
    });
  }
  assert.ok(lastAssistant, 'relay adapter should produce a final text answer');
  assert.match(lastAssistant.text, /MOCK_CODEX_REPLY/);
  const state = broker.getState('child-1');
  assert.equal(state.phase, 'completed');
  assert.ok(state.threadId.startsWith('mock-thread-'));
  assert.equal(state.turnsOnThread, 1);
  broker.dispose();
});

test('broker reuses one Codex thread for follow-up turns and steers new lead input mid-turn', async () => {
  const deps = makeMockDeps();
  const { broker, cwd } = makeBroker({ relay: { waitSliceMs: 40 }, deps });
  const first = await broker.step({
    sessionId: 'child-1',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'first task' }], source: { kind: 'agent-message' } }],
    exec: { agent: { id: 'child-1' } },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
  });
  const tid = first.threadId;
  assert.equal(first.status, 'running');
  assert.equal(broker.getState('child-1').turnsOnThread, 1);

  // Lead sends a follow-up message while the Codex turn is running.
  const afterLead = await broker.step({
    sessionId: 'child-1',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first task' }], source: { kind: 'agent-message' } },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'also check edge cases' }], source: { kind: 'agent-message' } },
    ],
    exec: { agent: { id: 'child-1' } },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
  });
  assert.ok(afterLead.threadId === tid, 'thread id must stay bound to the child');
  await new Promise((resolve) => setTimeout(resolve, 120));
  const second = await broker.step({
    sessionId: 'child-1',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first task' }], source: { kind: 'agent-message' } },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'also check edge cases' }], source: { kind: 'agent-message' } },
    ],
    exec: { agent: { id: 'child-1' } },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
  });
  assert.equal(second.threadId, tid);
  assert.equal(broker.getState('child-1').turnsOnThread, 1, 'same-thread follow-up uses steer or post-completion turn, not a new thread');

  // After settling, a new lead message starts a new turn on the SAME thread.
  const third = await broker.step({
    sessionId: 'child-1',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first task' }], source: { kind: 'agent-message' } },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'also check edge cases' }], source: { kind: 'agent-message' } },
      { id: 'u3', role: 'user', content: [{ type: 'text', text: 'continue with summary' }], source: { kind: 'agent-message' } },
    ],
    exec: { agent: { id: 'child-1' } },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: {},
  });
  assert.equal(third.threadId, tid);
  assert.equal(broker.getState('child-1').turnsOnThread, 2);
  assert.equal(cwd.length > 0, true);
  broker.dispose();
});

test('broker enforces permission intersection, hidden tool isolation and identity at step time', async () => {
  const { broker } = makeBroker({
    relay: { waitSliceMs: 20 },
    ctxExtra: { sandboxMode: 'read-only' },
  });
  broker.baseConfig.sandbox = 'workspace-write';
  await assert.rejects(
    () => broker.step({ sessionId: 'child-1', messages: [], exec: { agent: { id: 'child-1' } }, visibleTools: [TOOL_NAME, 'bash'], hiddenToolsVisible: {} }),
    /non-relay tools/,
  );
  await assert.rejects(
    () => broker.step({ sessionId: 'child-1', messages: [], exec: { agent: { id: 'other' } }, visibleTools: [TOOL_NAME], hiddenToolsVisible: {} }),
    /identity mismatch/,
  );
  assert.equal(broker.effectiveSandbox('child-1'), 'read-only', 'DSH read-only policy narrows workspace-write config');
  broker.dispose();
});

test('broker persists thread bindings and restores them across broker restarts', () => {
  const f = fixture();
  const dir = path.join(f.root, 'relay-state');
  const cwd = f.cwd;
  const header = childHeader({ cwd });
  const base = {
    baseConfig: { workspaceRoots: [cwd], sandbox: 'workspace-write', codexBin: process.execPath, launcher: process.execPath, launcherPrefixArgs: [], fixedVersion: '0.179.0' },
    deps: makeMockDeps(),
    logger: null,
  };
  const b1 = new RelayBroker({ config: { relay: { enabled: true, stateDir: dir } }, ...base, ctx: childContext(header) });
  const state = b1.ensureSession('child-1');
  state.threadId = 'persisted-thread-42';
  state.turnsOnThread = 3;
  state.processedIds.add('u1');
  state.finalText = 'saved answer';
  b1.persist(state);
  b1.dispose();

  const b2 = new RelayBroker({ config: { relay: { enabled: true, stateDir: dir } }, ...base, ctx: childContext(header) });
  const restored = b2.getState('child-1');
  assert.ok(restored);
  assert.equal(restored.threadId, 'persisted-thread-42');
  assert.equal(restored.turnsOnThread, 3);
  assert.equal(restored.processedIds.has('u1'), true);
  assert.equal(restored.finalText, 'saved answer');
  b2.dispose();
});

test('relay adapter rejects non-subagent sessions and invalid identities before creating state', async () => {
  for (const origin of ['side', 'rewind']) {
    const { broker } = makeBroker();
    const bad = childHeader({ origin });
    broker.sessionHeader = () => ({ ...bad });
    await assert.rejects(() => collect(new RelayLlmAdapter({ broker }).stream(firstRequest())), /origin=/);
    assert.equal(broker.getState('child-1'), undefined);
    broker.dispose();
  }
  const { broker } = makeBroker();
  const origHeader = broker.sessionHeader('child-1');
  broker.sessionHeader = () => ({ ...origHeader, agentPreset: 'standard' });
  await assert.rejects(() => collect(new RelayLlmAdapter({ broker }).stream(firstRequest())), /requires preset/);
  assert.equal(broker.getState('child-1'), undefined);
  broker.dispose();
});

test('lastUserText ignores runtime context and skill-catalog messages', () => {
  const messages = [
    { role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'real task' }] },
    { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }] },
    { role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'repeat warning' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'cwd context' }] },
  ];
  assert.equal(lastUserText(messages), 'real task');
});

test('relay adapter implements LlmAdapter image pricing and target defaults', () => {
  const { broker } = makeBroker();
  const adapter = new RelayLlmAdapter({ broker });
  assert.equal(adapter.imageRequestPricing(PROVIDER, MODEL), undefined);
  assert.deepEqual(adapter.imageRequestTarget(PROVIDER, MODEL, { width: 640, height: 480, bytes: 12345 }), {
    width: 640,
    height: 480,
    maxImageBytes: 12345,
    imageTargetBytes: 12345,
  });
  broker.dispose();
});

test('relay adapter works with real DSH LlmRuntime image pricing lookup', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { LlmRuntime } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/dsh-llm')).href);
  const { broker } = makeBroker();
  const adapter = new RelayLlmAdapter({ broker });
  const runtimeLike = { adapters: new Map([[PROVIDER, { adapter }]]) };
  assert.doesNotThrow(() => LlmRuntime.prototype.imageRequestPricing.call(runtimeLike, PROVIDER, MODEL));
  broker.dispose();
});

test('host preset registration is cleaned up when fiber disposes mid-register or register fails', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { Context } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);

  for (const fail of [false, true]) {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const routes = new Set();
    const presets = new Set();
    let signalStart;
    const started = new Promise((resolve) => { signalStart = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    ctx.provide('llm', {
      registerAdapter(ids) {
        for (const id of ids) routes.add(id);
        return () => { for (const id of ids) routes.delete(id); };
      },
    });
    ctx.provide('agentPresets', {
      async register(def) {
        signalStart();
        await gate;
        if (fail) throw new Error('synthetic preset conflict');
        presets.add(def.id);
        return async () => { presets.delete(def.id); };
      },
    });
    const fiber = ctx.plugin({
      name: 'relay-lifecycle-test',
      apply(c) {
        applyRelayHost(c, { relay: normalizeRelayConfig({ enabled: true }), workspaceRoots: [process.cwd()], codexBin: 'codex' });
      },
    });
    await started;
    const disposal = fiber.dispose();
    release();
    await disposal;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(routes.size, 0);
    assert.equal(presets.size, 0, `preset must not leak (fail=${fail})`);
    await ctx.fiber.dispose();
    assert.equal(presets.size, 0);
  }
});

test('relay tool registers and verifies child identity and hidden-tool enforcement', async () => {
  const taskMessages = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'run task' }], source: { kind: 'agent-message' } }];
  const { broker } = makeBroker({ ctxExtra: { messages: taskMessages } });
  const registered = new Map();
  const cleanups = [];
  const tools = {
    register(def) { registered.set(def.name, def); return () => registered.delete(def.name); },
    getAll(scope) { return scope?.id === 'child-1' ? [{ name: TOOL_NAME }] : []; },
    get(name, scope) { return name === TOOL_NAME && scope?.id === 'child-1' ? { name } : undefined; },
  };
  const ctx = {
    tools,
    get(name) {
      if (name === SERVICE_NAME) return broker;
      if (name === 'tools') return tools;
      return undefined;
    },
    effect(fn) { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); },
  };
  toolsPlugin.apply(ctx);
  const def = registered.get(TOOL_NAME);
  await assert.rejects(() => def.execute({}, {}), /calling child Agent/);
  const result = await def.execute({}, { agent: { id: 'child-1' } });
  assert.ok(result.threadId, 'tool should start a Codex thread for the child');
  assert.ok(result.threadId.length > 0);
  for (const cleanup of cleanups.reverse()) cleanup();
  broker.dispose();
});
