'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
  const session = { id: header.id, header, deriveMessages: () => extra.messages || [] };
  const agent = { id: header.id, session };
  const sandboxPolicy = { resolve: () => ({ mode: extra.sandboxMode }) };
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => id === header.id ? session : undefined };
      if (name === 'agents') return { get: (id) => id === header.id ? agent : undefined };
      if (name === 'sandboxPolicy' && extra.sandboxMode) return sandboxPolicy;
      if (name in extra) return extra[name];
      return undefined;
    },
    on() { return () => {}; },
  };
  agent.ctx = ctx;
  return ctx;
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
  const config = normalizeRelayConfig({ enabled: true, stateDir: path.join(f.root, 'relay-state') });
  const baseConfig = {
    codexBin: process.execPath,
    launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
    fixedVersion: '0.179.0',
    workspaceRoots: [cwd],
    sandbox: 'workspace-write',
    networkAccess: true,
    workerEnv: f.workerEnv,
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

function makeMockDeps({ completionDelayMs = 60 } = {}) {
  const runtimes = [];
  const processes = new Map();
  class FakeAppServerClient {
    constructor(opts) {
      this.opts = opts;
      this.generation = 1;
      this.listeners = new Set();
      this.proc = { pid: 1000 + processes.size, exitCode: null, signalCode: null, killed: false };
      processes.set(this.proc.pid, this.proc);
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
    effectiveApprovalPolicy() { return 'on-request'; }
    sandboxPolicyObject(cwd) { return { type: 'workspaceWrite', writableRoots: [cwd] }; }
    hasAuxApproval() { return false; }
    auxState = 'none';
    setAuxReviewer() {}
    setAuxBroken() {}
    clearAuxReviewer() {}
    async startThread({ cwd }) {
      this.calls.startThread += 1;
      const tid = `mock-thread-${this.calls.startThread}`;
      this.threads.set(tid, { cwd, turnId: null, items: [], status: 'idle' });
      return tid;
    }
    async ensureLoaded() { this.calls.ensureLoaded += 1; }
    async getServerLatestTurn(tid) {
      const state = this.threads.get(tid);
      return state?.turnId ? { id: state.turnId, status: this.running ? 'inProgress' : state.status, items: [] } : null;
    }
    async startTurnForThread(tid, { prompt }) {
      this.calls.startTurn += 1;
      this.prompts.push(prompt);
      const s = this.threads.get(tid);
      s.turnId = `mock-turn-${this.calls.startTurn}`;
      s.status = 'inProgress';
      this.running = true;
      const t = s.turnId;
      // Complete after a small delay so bounded slice may observe completion.
      this.completeTurn = () => {
        s.items.push({ turnId: t, item: { type: 'agentMessage', text: `MOCK_CODEX_REPLY: ${prompt}` } });
        s.status = 'completed';
        this.running = false;
        for (const fn of this.client.listeners) fn({ method: 'turn/completed', params: { threadId: tid } });
      };
      if (completionDelayMs !== null) setTimeout(this.completeTurn, completionDelayMs).unref?.();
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
  return {
    AppServerClient: FakeAppServerClient,
    Controller: FakeController,
    processIdentity: {
      async captureProcessIdentity(pid) { return { pid, platform: 'linux', startTime: String(pid) }; },
      async inspectProcessIdentity(identity) {
        const proc = processes.get(identity.pid);
        return proc && proc.exitCode == null && proc.signalCode == null ? 'alive' : 'gone';
      },
    },
  };
}

test('relay config defaults and validation', () => {
  const disabled = normalizeRelayConfig(undefined);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.exposeDirectTools, false);
  assert.equal(disabled.registerSubagentTool, true);
  assert.equal(disabled.subagentToolName, 'subagent_codex');
  assert.equal(disabled.provider, PROVIDER);
  assert.equal(disabled.model, MODEL);
  assert.equal(disabled.preset, PRESET_ID);
  assert.equal(disabled.waitSliceMs, 8000);
  assert.equal(disabled.stateDir, undefined);
  assert.throws(() => normalizeRelayConfig({ provider: '' }), /relay\.provider/);
  assert.throws(() => normalizeRelayConfig({ model: 1 }), /relay\.model/);
  assert.throws(() => normalizeRelayConfig({ preset: ' ' }), /relay\.preset/);
  assert.throws(() => normalizeRelayConfig({ waitSliceMs: 0 }), /waitSliceMs/);
  assert.throws(() => normalizeRelayConfig({ stateDir: 'relative/path' }), /stateDir/);
  assert.throws(() => normalizeRelayConfig({ exposeDirectTools: 'yes' }), /exposeDirectTools/);
  assert.throws(() => normalizeRelayConfig({ registerSubagentTool: 1 }), /registerSubagentTool/);
  const enabled = normalizeRelayConfig({ enabled: true, stateDir: process.cwd(), waitSliceMs: 25, exposeDirectTools: true });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.exposeDirectTools, true);
  assert.equal(enabled.waitSliceMs, 25);
  assert.equal(enabled.stateDir, process.cwd());
  assert.throws(() => normalizeRelayConfig('yes'), /config\.relay must be an object/);
  assert.throws(() => normalizeRelayConfig({ enabled: 'yes' }), /config\.relay\.enabled must be a boolean/);
});

test('directTools config controls six-tool visibility with relay-aware defaults', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { Context } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
  const plugin = require('../index.cjs');

  for (const tc of [
    { cfg: {}, expectedTools: 6, expectedSubagent: false },
    { cfg: { relay: { enabled: true, registerSubagentTool: false } }, expectedTools: 0, expectedSubagent: false },
    { cfg: { relay: { enabled: true, exposeDirectTools: true, registerSubagentTool: false } }, expectedTools: 6, expectedSubagent: false },
    { cfg: { directTools: 'always', relay: { enabled: true, registerSubagentTool: false } }, expectedTools: 6, expectedSubagent: false },
    { cfg: { directTools: 'never' }, expectedTools: 0, expectedSubagent: false },
    { cfg: { relay: { enabled: true, registerSubagentTool: true } }, expectedTools: 0, expectedSubagent: true },
  ]) {
    const f = fixture();
    const ctx = new Context();
    t.after(async () => { await ctx.fiber.dispose(); });
    const registered = new Map();
    ctx.provide('tools', {
      register(def) { registered.set(def.name, def); return () => { registered.delete(def.name); }; },
      getAll() { return [...registered.values()]; },
      get(n) { return registered.get(n); },
    });
    ctx.provide('llm', { registerAdapter() { return () => {}; } });
    ctx.provide('agentPresets', { async register() { return async () => {}; }, async resolve() { return { id: 'codex-native-relay' }; } });
    ctx.provide('subagents', {
      getProvider: (name) => name === 'spawn' ? {
        name: 'spawn',
        continuable: true,
        inheritsParentContext: false,
        capabilities: { agentPreset: true, agentOptions: true, depthLimit: true },
      } : undefined,
      resolveMaxDepth: (d) => (typeof d === 'number' ? d : 1),
      on: () => () => {},
      maxActiveSubagents: 8,
    });
    ctx.provide('systemPrompt', { context() { return () => {}; }, section() { return () => {}; }, getContextOrder() { return 10; } });
    const profileDir = path.join(f.root, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const yamlPath = path.join(profileDir, 'cordis.patch.yml');
    fs.writeFileSync(yamlPath, '- id: existing-tool\n  name: "@deepseek-ai/dsh-tool-subagent"\n  config:\n    provider: codex\n    toolName: subagent_codex\n', 'utf8');
    const beforeYaml = fs.readFileSync(yamlPath, 'utf8');
    ctx.provide('profileContext', { installAnchor: path.join(installs[0], 'package.json'), dir: profileDir, home: f.root });
    ctx.plugin({
      name: 'test-plugin',
      apply(c) {
        plugin.apply(c, {
          workspaceRoots: [f.cwd],
          sandbox: 'workspace-write',
          launcher: process.execPath,
          launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')],
          fixedVersion: '0.179.0',
          ...tc.cfg,
        });
      },
    });
    // Allow async register + mount chain to settle.
    for (let i = 0; i < 100; i += 1) {
      if (tc.expectedSubagent && registered.has('subagent_codex') && registered.size === tc.expectedTools + 1) break;
      if (!tc.expectedSubagent && registered.size === tc.expectedTools) {
        await new Promise((r) => setTimeout(r, 150));
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(registered.has('codex_run') || registered.has('codex_native_run') || [...registered.keys()].some((k) => k.endsWith('run')), tc.expectedTools > 0);
    const directCount = [...registered.keys()].filter((k) => /(?:codex_run|codex_wait|codex_steer|codex_interrupt|codex_respond|codex_status|codex_native_run|codex_native_wait|codex_native_steer|codex_native_interrupt|codex_native_respond|codex_native_status)$/.test(k)).length;
    assert.equal(directCount, tc.expectedTools, `direct tools count for ${JSON.stringify(tc.cfg)}`);
    assert.equal(registered.has('subagent_codex'), tc.expectedSubagent, `subagent_codex visibility for ${JSON.stringify(tc.cfg)} (logs: ${JSON.stringify(tc.logs || [])})`);
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), beforeYaml, 'mounting must never write profile YAML files');
    await ctx.fiber.dispose();
  }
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

test('relay adapter rejects model changes through resolution and direct streams', async () => {
  const { broker } = makeBroker();
  const adapter = new RelayLlmAdapter({ broker });
  for (const route of [
    { provider: PROVIDER, model: 'other-model' },
    { provider: 'ordinary-provider', model: MODEL },
  ]) {
    await assert.rejects(() => adapter.resolveModel(route.provider, route.model), /do not support model switching.*Restore/);
    await assert.rejects(() => collect(adapter.stream(firstRequest(route))), /do not support model switching.*Restore/);
  }
  assert.equal(broker.getState('child-1'), undefined, 'invalid routes never create worker state');
  assert.equal((await adapter.resolveModel(PROVIDER, MODEL)).id, MODEL);
  broker.dispose();
});

test('relay adapter drives broker steps: running polls, completed yields final text', async () => {
  const { broker } = makeBroker({ relay: { waitSliceMs: 15 } });
  const adapter = new RelayLlmAdapter({ broker });
  const first = await collect(adapter.stream(firstRequest()));
  assert.deepEqual(first[0], { type: 'block-start', index: 0, blockType: 'tool-call' });
  assert.equal(first[1].type, 'tool-call-delta');
  assert.equal(first[1].name, TOOL_NAME);
  assert.deepEqual(JSON.parse(first[1].argumentsDelta), { poll: 1 });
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
  const deps = makeMockDeps({ completionDelayMs: null });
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
  makeMockDeps.runtimes[0].completeTurn();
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

test('broker rejects submission when app-server identity cannot be captured', async (t) => {
  const deps = makeMockDeps();
  deps.processIdentity.captureProcessIdentity = async () => null;
  const { broker } = makeBroker({ deps });
  t.after(() => broker.dispose());
  await assert.rejects(() => broker.step({ sessionId: 'child-1',
    messages: [{ id: 'identity-input', role: 'user', content: [{ type: 'text', text: 'must not submit' }],
      source: { kind: 'agent-message' } }], exec: { agent: { id: 'child-1' } } }),
  /cannot record app-server process identity before turn\/start/);
  assert.equal(makeMockDeps.runtimes[0].calls.startTurn, 0);
  assert.equal(broker.getState('child-1').inflightOp, undefined);
  assert.equal(broker.getState('child-1').processedIds.has('identity-input'), false);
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
    baseConfig: { workspaceRoots: [cwd], sandbox: 'workspace-write', codexBin: process.execPath, launcher: process.execPath, launcherPrefixArgs: [], fixedVersion: '0.179.0', workerEnv: f.workerEnv },
    deps: makeMockDeps(),
    logger: null,
  };
  const b1 = new RelayBroker({ config: { relay: { enabled: true, stateDir: dir } }, ...base, ctx: childContext(header) });
  const state = b1.ensureSession('child-1');
  state.threadId = 'persisted-thread-42';
  state.durableBound = true;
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

test('real Cordis relay guards reject switched routes and compaction before ordinary model calls', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const load = (name) => import(pathToFileURL(anchor.resolve(name)).href);
  const [{ Context }, { LlmAdapter, LlmRuntime }, { createScope, scopeTarget }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-llm'), load('@deepseek-ai/dsh-scope'),
  ]);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(LlmRuntime).await();
  ctx.provide('profileContext', { installAnchor: path.join(installs[0], 'package.json') });
  const calls = { metadata: 0, stream: 0 };
  class OrdinaryAdapter extends LlmAdapter {
    providerInfo(provider) { return { id: provider, name: 'Ordinary test provider' }; }
    async resolveModel(provider, model) {
      calls.metadata += 1;
      return { provider, id: model, name: model };
    }
    async *stream() {
      calls.stream += 1;
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const llm = ctx.get('llm');
  llm.registerAdapter(['ordinary-provider'], new OrdinaryAdapter());
  const headers = new Map([
    ['child-1', childHeader()],
    ['parent-1', childHeader({ id: 'parent-1', origin: 'user', parentSession: undefined, delegationDepth: 0, agentPreset: 'standard' })],
    ['other-child', childHeader({ id: 'other-child', agentPreset: 'other-preset' })],
    ['ordinary-session', childHeader({ id: 'ordinary-session', origin: 'user' })],
  ]);
  const sessions = new Map([...headers].map(([id, header]) => [id, { id, header }]));
  const agents = new Map([...sessions].map(([id, session]) => [id, { id, session, ctx }]));
  ctx.provide('sessions', { get: (id) => sessions.get(id) });
  ctx.provide('agents', { get: (id) => agents.get(id) });
  ctx.provide('tools', { register() { return () => {}; } });
  let registrationReady;
  const registered = new Promise((resolve) => { registrationReady = resolve; });
  ctx.provide('agentPresets', { async register() { registrationReady(); return async () => {}; } });
  const relay = normalizeRelayConfig({ enabled: true, registerSubagentTool: false });
  const hostFiber = ctx.plugin({
    name: 'relay-guard-host-test',
    apply(c) { applyRelayHost(c, { relay, workspaceRoots: [process.cwd()] }); },
  });
  await hostFiber.await();
  await registered;
  const presetKey = {};
  const presetScope = createScope(ctx, presetKey);
  await presetScope.ctx.plugin(toolsPlugin).await();
  const childKey = {};
  createScope(ctx, childKey, { parent: presetKey });
  const ordinaryKey = {};
  createScope(ctx, ordinaryKey);
  const ordinaryRoute = { provider: 'ordinary-provider', model: 'ordinary-model' };
  const runPreStep = (key, sessionId, route) => ctx.waterfall(scopeTarget({}, key), 'agent/pre-step', {
    agent: { id: sessionId }, modelSelection: route, messages: [],
  }, async () => {
    await llm.prepareCall(route);
    return { kind: 'enter', messages: [] };
  });

  await assert.rejects(() => runPreStep(childKey, 'child-1', ordinaryRoute), /do not support model switching.*Restore/);
  await assert.rejects(() => runPreStep(childKey, 'child-1', { provider: PROVIDER, model: 'other-model' }), /Restore/);
  assert.deepEqual(calls, { metadata: 0, stream: 0 }, 'pre-step guard runs before metadata resolution');
  assert.equal((await runPreStep(childKey, 'child-1', { provider: PROVIDER, model: MODEL })).kind, 'enter');
  for (const sessionId of ['parent-1', 'other-child', 'ordinary-session']) {
    assert.equal((await runPreStep(childKey, sessionId, ordinaryRoute)).kind, 'enter', 'shared preset scope still validates child identity');
  }
  assert.equal((await runPreStep(ordinaryKey, 'parent-1', ordinaryRoute)).kind, 'enter');
  calls.metadata = 0;

  for (const route of [ordinaryRoute, { provider: PROVIDER, model: MODEL }]) {
    await assert.rejects(async () => collect(llm.stream(firstRequest({ ...route, purpose: 'compaction' }))), /compaction is not supported.*without running \/compact/);
  }
  await assert.rejects(async () => collect(llm.stream(firstRequest(ordinaryRoute))), /do not support model switching.*Restore/);
  assert.deepEqual(calls, { metadata: 0, stream: 0 }, 'stream guard rejects compaction before resolving any ordinary model');
  const chunks = await collect(llm.stream(firstRequest()));
  assert.equal(chunks[2].block.name, TOOL_NAME, 'normal child continues through the relay adapter');
  for (const sessionId of ['parent-1', 'other-child', 'ordinary-session', 'unrelated-session']) {
    await collect(llm.stream(firstRequest({ ...ordinaryRoute, sessionId, purpose: 'compaction' })));
  }
  assert.deepEqual(calls, { metadata: 4, stream: 4 }, 'ordinary sessions retain their compaction and provider routes');
  await presetScope.dispose();
  assert.equal((await runPreStep(childKey, 'child-1', ordinaryRoute)).kind, 'enter', 'preset guard is removed with its scope');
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
    on() { return () => {}; },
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

test('in-memory disabling of conflicting loader tool row never writes YAML and restores on dispose', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { Context } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
  const loaderMod = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis-plugin-loader')).href);
  const includeMod = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis-plugin-include')).href);
  const { mountRelaySubagentTool } = require('../relay/mount-tool.cjs');

  const f = fixture();
  const profileDir = path.join(f.root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  // Mirror DSH profile node_modules layout so createResolve from profileDir can
  // resolve @deepseek-ai/dsh-tool-subagent from the DSH installation tree.
  const scopedDir = path.join(profileDir, 'node_modules', '@deepseek-ai');
  fs.mkdirSync(scopedDir, { recursive: true });
  let subagentDir = path.dirname(anchor.resolve('@deepseek-ai/dsh-tool-subagent'));
  while (true) {
    const manifest = path.join(subagentDir, 'package.json');
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === '@deepseek-ai/dsh-tool-subagent') break;
    const parent = path.dirname(subagentDir);
    assert.notEqual(parent, subagentDir, 'Cannot locate the dsh-tool-subagent package directory');
    subagentDir = parent;
  }
  fs.symlinkSync(subagentDir, path.join(scopedDir, 'dsh-tool-subagent'), 'junction');
  const rootYaml = path.join(profileDir, 'cordis.yml');
  const patchYaml = path.join(profileDir, 'cordis.patch.yml');
  fs.writeFileSync(rootYaml, '[]\n', 'utf8');
  const patchText = [
    '- id: tool-subagent-codex',
    '  name: "@deepseek-ai/dsh-tool-subagent"',
    '  config:',
    '    provider: codex',
    '    toolName: subagent_codex',
    '    maxDepth: provider-managed',
    '',
  ].join('\n');
  fs.writeFileSync(patchYaml, patchText, 'utf8');

  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); });

  // Provide minimal services from ONE parent plugin scope so every service consumer
  // (loader entries and our mount helper called on that scope) shares the same instances.
  const toolsRegistered = new Map();
  const { EventEmitter } = require('node:events');
  const subagentEvents = new EventEmitter();
  const toolsSvc = {
    register(d) { toolsRegistered.set(d.name, d); return () => toolsRegistered.delete(d.name); },
    getAll: () => [...toolsRegistered.values()],
    get: (n) => toolsRegistered.get(n),
  };
  const spawnProvider = { name: 'spawn', continuable: true, inheritsParentContext: false, capabilities: { agentPreset: true, agentOptions: true, depthLimit: true } };
  const subagentsSvc = {
    getProvider: (name) => name === 'codex' ? codexProvider : (name === 'spawn' ? spawnProvider : undefined),
    resolveMaxDepth: (d) => (typeof d === 'number' ? d : undefined),
    on: (ev, fn) => { subagentEvents.on(ev, fn); return () => subagentEvents.off(ev, fn); },
    maxActiveSubagents: 8,
  };
  const codexProvider = { name: 'codex', continuable: false, inheritsParentContext: false, capabilities: { depthLimit: true } };
  const promptSvc = { context() { return () => {}; }, getContextOrder() { return 10; } };

  let mountFiber;
  let scopeRef;
  await new Promise((resolve) => {
    ctx.plugin({
      name: 'svc-parent',
      apply(parentCtx) {
        scopeRef = parentCtx;
        parentCtx.provide('tools', toolsSvc);
        parentCtx.provide('subagents', subagentsSvc);
        parentCtx.provide('systemPrompt', promptSvc);
        parentCtx.provide('agentPresets', {});
        parentCtx.provide('profileContext', { installAnchor: path.join(installs[0], 'package.json'), dir: profileDir, home: f.root });
        parentCtx.plugin(loaderMod.default, { baseUrl: pathToFileURL(rootYaml).href });
        mountFiber = parentCtx.plugin({
          name: 'relay-mount-owner',
          inject: ['tools', 'subagents', 'systemPrompt', 'agentPresets', 'profileContext', 'loader'],
          apply(ownCtx) {
            // Defer until include entry's tool-subagent has mounted its external row.
            setTimeout(async () => {
              try {
                const res = await mountRelaySubagentTool(ownCtx, normalizeRelayConfig({ enabled: true }), ownCtx.logger);
                mountFiber.__mountResult = res;
              } catch (e) {
                mountFiber.__mountError = e;
              }
            }, 300);
          },
        });
        resolve();
      },
    });
  });
  await new Promise((r) => setTimeout(r, 80));
  ctx.get('loader').builtins.include = includeMod.Include || includeMod.default;
  ctx.get('loader').builtins.group = loaderMod.Group;
  const loaderSvc = ctx.get('loader');
  await loaderSvc.create({
    id: 'include',
    name: 'cordis:include',
    config: { path: pathToFileURL(patchYaml).href },
  });
  await loaderSvc.await();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(toolsRegistered.has('subagent_codex'), true, 'precondition: external provider codex tool row registered');

  // Wait for mountRelaySubagentTool to complete inside mount-owner fiber.
  for (let i = 0; i < 80 && !mountFiber.__mountResult && !mountFiber.__mountError; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(!mountFiber.__mountError, String(mountFiber.__mountError));
  const res = mountFiber.__mountResult;
  assert.ok(res, 'mount completed');
  assert.equal(res.mounted, true);
  assert.ok(res.disabledRows.includes('tool-subagent-codex'));
  assert.equal(toolsRegistered.has('subagent_codex'), true, 'relay subagent_codex is registered in the shared tools map');
  const relayDefRef = toolsRegistered.get('subagent_codex');

  // Disk YAML files MUST be byte-identical.
  assert.equal(fs.readFileSync(rootYaml, 'utf8'), '[]\n');
  assert.equal(fs.readFileSync(patchYaml, 'utf8'), patchText, 'cordis.patch.yml must remain byte-identical after in-memory override');

  // Dispose ONLY the mount owner fiber: relay's tool unregisters, and conflicting row is restored in memory.
  await mountFiber.dispose();
  await new Promise((r) => setTimeout(r, 200));
  assert.notEqual(toolsRegistered.get('subagent_codex'), relayDefRef, 'relay tool instance unregistered; original row definition (if provider re-present) restored, not relay');
  assert.equal(fs.readFileSync(patchYaml, 'utf8'), patchText, 'restoring original row in memory must never write YAML');

  await ctx.fiber.dispose();
  void scopeRef;
});
