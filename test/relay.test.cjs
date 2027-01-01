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
const { normalizeRelayConfig, relayPresetDefinition } = require('../relay/host.cjs');
const toolsPlugin = require('../relay/tools.cjs');

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function childContext(header) {
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => id === header.id ? { header } : undefined };
      return undefined;
    },
  };
}

function childHeader(overrides = {}) {
  return {
    id: 'child-1',
    parentSession: 'parent-1',
    cwd: 'C:/workspace',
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
      { role: 'user', content: [{ type: 'text', text: 'do the probe task' }], source: { kind: 'agent-message' } },
    ],
    ...overrides,
  };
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
  assert.equal(definition.plugins[0].name, '@deepseek-ai/dsh-tool-registry-native');
  assert.equal(definition.plugins[1].name, RELAY_TOOLS_SUBPATH);
  assert.deepEqual(definition.plugins.map((row) => row.name).sort(), [
    '@deepseek-ai/dsh-tool-registry-native',
    RELAY_TOOLS_SUBPATH,
  ]);
});

test('relay adapter emits standard text stream for session-title without worker work', async () => {
  const header = childHeader();
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(header) });
  const adapter = new RelayLlmAdapter({ broker });
  const chunks = await collect(adapter.stream(firstRequest({ purpose: 'session-title' })));
  assert.equal(chunks[0].type, 'block-start');
  assert.equal(chunks[0].blockType, 'text');
  assert.equal(chunks[1].type, 'text-delta');
  assert.match(chunks[1].text, /do the probe task/);
  assert.equal(chunks[2].type, 'block-end');
  assert.deepEqual(chunks[3], { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(broker.getState('child-1'), undefined);
});

test('relay adapter rejects auxiliary compaction requests', async () => {
  const header = childHeader();
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(header) });
  const adapter = new RelayLlmAdapter({ broker });
  await assert.rejects(() => collect(adapter.stream(firstRequest({ purpose: 'compaction' }))), /auxiliary purpose/);
  assert.equal(broker.getState('child-1'), undefined);
});

test('relay adapter streams a complete tool-call block then a final text block', async () => {
  const header = childHeader();
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(header) });
  const adapter = new RelayLlmAdapter({ broker });
  const first = await collect(adapter.stream(firstRequest()));
  assert.equal(first.length, 4);
  assert.deepEqual(first[0], { type: 'block-start', index: 0, blockType: 'tool-call' });
  assert.equal(first[1].type, 'tool-call-delta');
  assert.equal(first[1].name, TOOL_NAME);
  assert.equal(first[1].argumentsDelta, JSON.stringify({ action: 'advance' }));
  assert.equal(first[2].type, 'block-end');
  assert.equal(first[2].block.type, 'tool-call');
  assert.equal(first[2].block.id, first[1].id);
  assert.deepEqual(first[3], { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(broker.getState('child-1').adapterCalls, 1);
  assert.deepEqual(broker.getState('child-1').toolNames, [TOOL_NAME]);

  const result = broker.probeStep({
    agentId: 'child-1',
    args: { action: 'advance' },
    exec: { agent: { id: 'child-1' } },
    visibleTools: [TOOL_NAME],
    hiddenToolsVisible: { bash: false },
  });
  const toolMessage = {
    role: 'tool',
    toolCallId: first[2].block.id,
    isError: false,
    source: { kind: 'tool', callId: first[2].block.id },
    content: [{ type: 'text', text: JSON.stringify(result) }],
  };
  const second = await collect(adapter.stream(firstRequest({
    messages: [
      firstRequest().messages[1],
      { role: 'assistant', content: [first[2].block], source: { kind: 'model', provider: PROVIDER, model: MODEL } },
      toolMessage,
    ],
  })));
  assert.equal(second.length, 4);
  assert.equal(second[0].type, 'block-start');
  assert.equal(second[0].blockType, 'text');
  assert.match(second[1].text, /^RELAY_PROBE_OK/);
  assert.match(second[1].text, /child_session=child-1/);
  assert.equal(second[2].type, 'block-end');
  assert.deepEqual(second[3], { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(broker.getState('child-1').phase, 'completed');
  assert.match(broker.getState('child-1').finalText, /RELAY_PROBE_OK/);
});

test('relay adapter requires the relay tool and a delegated child session', async () => {
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(childHeader()) });
  const adapter = new RelayLlmAdapter({ broker });
  await assert.rejects(
    () => collect(adapter.stream(firstRequest({ tools: [{ name: 'bash', description: 'hidden', parameters: { type: 'object' } }] }))),
    /did not offer the required tool/,
  );
  const parentBroker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(childHeader({ parentSession: undefined })) });
  const parentAdapter = new RelayLlmAdapter({ broker: parentBroker });
  await assert.rejects(() => collect(parentAdapter.stream(firstRequest())), /parent session/);
  await assert.rejects(() => collect(adapter.stream(firstRequest({ sessionId: undefined }))), /session id is required/);
  for (const origin of ['side', 'rewind']) {
    const sideBroker = new RelayBroker({
      config: { relay: {} },
      logger: null,
      ctx: childContext(childHeader({ origin })),
    });
    await assert.rejects(() => collect(new RelayLlmAdapter({ broker: sideBroker }).stream(firstRequest())), /origin=/);
    assert.equal(sideBroker.getState('child-1'), undefined, `state must not be created for ${origin} session`);
  }
  const otherPresetBroker = new RelayBroker({
    config: { relay: {} },
    logger: null,
    ctx: childContext(childHeader({ agentPreset: 'standard' })),
  });
  await assert.rejects(() => collect(new RelayLlmAdapter({ broker: otherPresetBroker }).stream(firstRequest())), /requires preset/);
  assert.equal(otherPresetBroker.getState('child-1'), undefined);
  const noDepthBroker = new RelayBroker({
    config: { relay: {} },
    logger: null,
    ctx: childContext(childHeader({ delegationDepth: 0 })),
  });
  await assert.rejects(() => collect(new RelayLlmAdapter({ broker: noDepthBroker }).stream(firstRequest())), /delegationDepth/);
  assert.equal(noDepthBroker.getState('child-1'), undefined);
});

test('relay adapter implements LlmAdapter image pricing and target defaults', async () => {
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(childHeader()) });
  const adapter = new RelayLlmAdapter({ broker });
  assert.equal(adapter.imageRequestPricing(PROVIDER, MODEL), undefined);
  const image = { width: 640, height: 480, bytes: 12345 };
  assert.deepEqual(adapter.imageRequestTarget(PROVIDER, MODEL, image), {
    width: 640,
    height: 480,
    maxImageBytes: 12345,
    imageTargetBytes: 12345,
  });
});

test('relay adapter works with real DSH LlmRuntime image pricing lookup', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { LlmRuntime } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/dsh-llm')).href);
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(childHeader()) });
  const adapter = new RelayLlmAdapter({ broker });
  const runtimeLike = { adapters: new Map([[PROVIDER, { adapter }]]) };
  assert.doesNotThrow(() => LlmRuntime.prototype.imageRequestPricing.call(runtimeLike, PROVIDER, MODEL));
});

test('host preset registration is cleaned up when fiber disposes mid-register or register fails', async (t) => {
  const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
  if (!installs.length) {
    t.skip('Pass --dsh PATH to validate against a real installed DSH');
    return;
  }
  const anchor = createRequire(path.join(installs[0], 'package.json'));
  const { Context } = await import(pathToFileURL(anchor.resolve('@deepseek-ai/cordis')).href);
  const { applyRelayHost } = require('../relay/host.cjs');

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
        applyRelayHost(c, { relay: normalizeRelayConfig({ enabled: true }), workspaceRoots: ['C:/workspace'] });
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

test('lastUserText ignores runtime context and skill-catalog messages', () => {
  const messages = [
    { role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'real task' }] },
    { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'cwd context' }] },
  ];
  assert.equal(lastUserText(messages), 'real task');
});

test('relay tool registers and verifies child identity and hidden-tool enforcement', async () => {
  const header = childHeader();
  const broker = new RelayBroker({ config: { relay: {} }, logger: null, ctx: childContext(header) });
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
  assert.ok(registered.has(TOOL_NAME));
  const def = registered.get(TOOL_NAME);
  assert.equal(def.isConcurrencySafe({}), false);
  await assert.rejects(() => def.execute({}, {}), /calling child Agent/);
  broker.ensureSession('child-1');
  const result = await def.execute({ action: 'advance' }, { agent: { id: 'child-1' } });
  assert.equal(result.status, 'probe-ok');
  assert.deepEqual(result.visibleTools, [TOOL_NAME]);
  assert.equal(result.hiddenToolsVisible.bash, false);
  assert.equal(result.hiddenToolsVisible.read, false);
  assert.equal(result.hiddenToolsVisible.workflow, false);
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(registered.has(TOOL_NAME), false);
});
