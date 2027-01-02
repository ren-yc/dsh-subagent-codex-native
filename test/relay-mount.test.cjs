'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { fixture, until } = require('./helpers.cjs');

const relay = { provider: 'codex-native-relay', model: 'codex-relay-v1', preset: 'codex-native-relay', maxDepth: 1 };
const matching = {
  provider: 'spawn', toolName: 'subagent_codex', agentPreset: relay.preset,
  agentOptions: { provider: relay.provider, model: relay.model }, maxDepth: 1,
};
class Context {
  static root = Symbol('root');
  static isolate = Symbol('isolate');
}
const root = {};
const toolsLabel = Symbol('tools');
const scopeOf = (ctx) => ctx.scope;
function activeContext({ rootKey = root, label = toolsLabel, scope, active = true } = {}) {
  return {
    [Context.root]: rootKey, [Context.isolate]: { tools: label }, scope,
    get(name) {
      if (name === 'tools' && active) return new Proxy({}, {});
      if (name === 'subagents') return { getProvider: () => ({ name: 'spawn' }) };
    },
  };
}
function row(id, config = {}, { context = activeContext(), disabled, dispose } = {}) {
  const counts = { disposed: 0, refreshed: 0 };
  const entry = {
    options: { id, name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'codex', toolName: 'subagent_codex', ...config } },
    context,
    get disabled() { return Boolean(this.options.disabled); },
    async refresh() { counts.refreshed += 1; },
  };
  if (disabled !== undefined) entry.options.disabled = disabled;
  entry.fiber = {
    ctx: context, uid: 1, state: 2, effectiveConfig: entry.options.config,
    async dispose() {
      counts.disposed += 1;
      if (dispose) await dispose(this, entry);
      else this.uid = null;
    },
  };
  entry.counts = counts;
  return entry;
}
async function flush() { for (let i = 0; i < 15; i += 1) await Promise.resolve(); }

function mountHarness({ entries = [], failMount = false, config = relay } = {}) {
  const file = path.join(__dirname, '../relay/mount-tool.cjs');
  const timers = [];
  const cleanups = [];
  const counts = { outerDisposed: 0, innerDisposed: 0, mounted: 0 };
  const sandbox = {
    require: createRequire(file), module: { exports: {} },
    setTimeout(fn) { const timer = { fn, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.cleared = true; },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  let injectCallback;
  const loader = { entries: () => entries, import: async (name) => name.endsWith('dsh-scope') ? { scopeOf } : { Context } };
  const ctx = {
    ...activeContext(),
    get(name) { return name === 'loader' ? loader : activeContext().get(name); },
    effect(fn) { cleanups.push(fn()); },
    inject(_services, fn) {
      injectCallback = fn;
      return { uid: 1, async dispose() { this.uid = null; counts.outerDisposed += 1; } };
    },
  };
  const scoped = {
    ...activeContext(),
    plugin() {
      counts.mounted += 1;
      return {
        uid: 1, state: 2, await: async () => { if (failMount) throw new Error('registration failed'); },
        async dispose() { this.uid = null; counts.innerDisposed += 1; },
      };
    },
  };
  ctx.plugin = (...args) => scoped.plugin(...args);
  const pending = sandbox.module.exports.mountRelaySubagentTool(ctx, config);
  return { pending, timers, counts, cleanups, ctx,
    remount: () => sandbox.module.exports.mountRelaySubagentTool(ctx, config),
    deliverServices: async () => { injectCallback(scoped); await flush(); } };
}

test('delegation mount timeout disposes injection and cannot register on late services', async () => {
  const h = mountHarness();
  h.timers[0].fn();
  const result = await h.pending;
  assert.equal(result.mounted, false);
  assert.match(result.error, /timed out/);
  assert.equal(h.counts.outerDisposed, 1);
  await h.deliverServices();
  assert.equal(h.counts.mounted, 0);
});

test('disposing a pending delegation mount settles it and clears its timer', async () => {
  const h = mountHarness();
  await h.cleanups[0]();
  const result = await h.pending;
  assert.match(result.error, /mount disposed/);
  assert.equal(h.timers[0].cleared, true);
  await h.deliverServices();
  assert.equal(h.counts.mounted, 0);
  assert.equal(h.counts.outerDisposed, 1);
});

test('disposing a mounted delegation tool releases both fibers once', async () => {
  const h = mountHarness();
  await h.deliverServices();
  assert.equal((await h.pending).mounted, true);
  await h.cleanups[0]();
  await h.cleanups[0]();
  assert.equal(h.counts.outerDisposed, 1);
  assert.equal(h.counts.innerDisposed, 1);
  assert.equal(h.timers[0].cleared, true);
  await h.deliverServices();
  assert.equal(h.counts.mounted, 1);
});

test('a row restoration failure does not poison later mounts in the same scope', async () => {
  const entry = row('restore-once');
  const entries = [entry];
  const h = mountHarness({ entries });
  await h.deliverServices();
  assert.equal((await h.pending).mounted, true);
  const failure = new Error('synthetic row refresh failure');
  entry.refresh = async () => {
    if (++entry.counts.refreshed === 1) throw failure;
  };
  await assert.rejects(h.cleanups[0](), (error) => {
    assert.match(error.message, /row restoration failed/);
    assert.equal(error.errors[0], failure);
    return true;
  });
  assert.equal(h.counts.outerDisposed, 1);
  assert.equal(h.counts.innerDisposed, 1);
  await entry.refresh();
  const current = row('current-conflict');
  entries.splice(0, 1, current);
  const remounted = h.remount();
  await h.deliverServices();
  const result = await remounted;
  assert.equal(result.mounted, true, result.error);
  assert.deepEqual([...result.disabledRows], ['current-conflict']);
  assert.equal(current.counts.disposed, 1, 'the new mount inspects current Loader rows');
  await h.cleanups[1]();
  assert.equal(current.counts.refreshed, 1);
});

test('a replacement releases its ownership when predecessor row restoration fails', async () => {
  const entry = row('replacement-restore-once');
  const originalOptions = entry.options;
  const entries = [entry];
  const h = mountHarness({ entries });
  await h.deliverServices();
  assert.equal((await h.pending).mounted, true);
  const failure = new Error('synthetic predecessor row refresh failure');
  entry.refresh = async () => {
    assert.equal(h.counts.innerDisposed, 1, 'the predecessor tool releases before row restoration');
    if (++entry.counts.refreshed === 1) throw failure;
  };
  const replacement = h.remount();
  await h.deliverServices();
  const failed = await replacement;
  assert.equal(failed.mounted, false);
  assert.equal(failed.reused, false);
  assert.match(failed.error, /row restoration failed/);
  assert.equal(entry.options, originalOptions);
  assert.equal(entry.counts.refreshed, 1);
  assert.equal(h.counts.outerDisposed, 2, 'the failed replacement releases its injection');
  assert.equal(h.counts.innerDisposed, 1);
  assert.equal(h.counts.mounted, 1, 'a failed predecessor cannot install a replacement tool');
  const rejectedCleanup = h.cleanups[1]();
  assert.equal(h.cleanups[1](), rejectedCleanup, 'failed cleanup remains idempotent');
  await assert.rejects(rejectedCleanup, (error) => {
    assert.equal(error.errors[0].errors[0], failure, 'cleanup preserves the predecessor restoration error');
    return true;
  });
  await entry.refresh();
  const current = row('current-replacement-conflict');
  const currentOptions = current.options;
  entries.splice(0, 1, current);
  const remounted = h.remount();
  await h.deliverServices();
  const result = await remounted;
  assert.equal(result.mounted, true, result.error);
  assert.deepEqual([...result.disabledRows], ['current-replacement-conflict']);
  assert.equal(current.counts.disposed, 1, 'the recovered mount inspects current Loader rows');
  assert.equal(h.counts.mounted, 2);
  assert.equal(h.counts.innerDisposed, 1, 'only the recovered tool remains mounted');
  await h.cleanups[2]();
  await h.cleanups[2]();
  assert.equal(current.options, currentOptions);
  assert.equal(current.counts.refreshed, 1);
  assert.equal(h.counts.outerDisposed, 3);
  assert.equal(h.counts.innerDisposed, 2);
});

test('replacements release their injections but cannot bypass an unreleased predecessor tool', async () => {
  const entry = row('blocked-predecessor');
  const h = mountHarness({ entries: [entry] });
  const plugin = h.ctx.plugin;
  const failure = new Error('synthetic predecessor tool disposal failure');
  h.ctx.plugin = (...args) => {
    const fiber = plugin(...args);
    fiber.dispose = async () => { throw failure; };
    return fiber;
  };
  await h.deliverServices();
  assert.equal((await h.pending).mounted, true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const replacement = h.remount();
    await h.deliverServices();
    const result = await replacement;
    assert.equal(result.mounted, false);
    assert.match(result.error, /delegation tool cleanup failed/);
    assert.equal(h.counts.outerDisposed, attempt + 2, 'each failed replacement releases its own injection');
    assert.equal(h.counts.innerDisposed, 0);
    assert.equal(h.counts.mounted, 1, 'the unreleased predecessor continues to block mounting');
    assert.equal(entry.disabled, true);
    assert.equal(entry.counts.refreshed, 0, 'rows remain disabled while the predecessor tool is live');
  }
});

test('disposal during conflicting row teardown restores its exact options before finishing', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entry = row('old-codex-row', {}, { dispose: async (fiber) => { await gate; fiber.uid = null; } });
  const originalOptions = entry.options;
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  assert.equal(entry.options.disabled, true);
  const cleanup = h.cleanups[0]();
  release();
  await cleanup;
  const result = await h.pending;
  assert.equal(result.mounted, false);
  assert.equal(entry.options.disabled, undefined);
  assert.equal(entry.options, originalOptions);
  assert.equal(entry.counts.refreshed, 1);
  assert.equal(h.counts.mounted, 0);
  assert.equal(h.timers[0].cleared, true);
});

test('concurrent service arrivals share one conflict teardown and one mounted tool', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entry = row('conflict', {}, { dispose: async (fiber) => { await gate; fiber.uid = null; } });
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  await h.deliverServices();
  release();
  assert.equal((await h.pending).mounted, true);
  assert.equal(entry.counts.disposed, 1);
  assert.equal(h.counts.mounted, 1);
  await h.deliverServices();
  assert.equal(h.counts.mounted, 1);
  await h.cleanups[0]();
  assert.equal(entry.counts.refreshed, 1);
});

for (const order of ['matching-first', 'conflicting-first']) {
  test('all same-layer conflicts are disabled before relay row reuse: ' + order, async () => {
    const keeper = row('keeper', matching);
    const conflict = row('conflict');
    const original = conflict.options;
    const h = mountHarness({ entries: order === 'matching-first' ? [keeper, conflict] : [conflict, keeper] });
    assert.notEqual(h.ctx.get('tools'), h.ctx.get('tools'));
    await h.deliverServices();
    const result = await h.pending;
    assert.equal(result.reused, true);
    assert.equal(result.mounted, false);
    assert.deepEqual([...result.disabledRows], ['conflict']);
    assert.equal(conflict.fiber, undefined);
    assert.equal(keeper.counts.disposed, 0);
    await h.cleanups[0]();
    assert.equal(conflict.options, original);
    assert.equal(conflict.counts.refreshed, 1);
  });
}

test('stable Loader order keeps one matching row and releases every other enabled conflict', async () => {
  const entries = [row('first', matching), row('other-matching', matching), row('other-provider'), row('disabled', {}, { disabled: true }), row('last-provider')];
  const originals = entries.map((entry) => entry.options);
  const h = mountHarness({ entries });
  await h.deliverServices();
  const result = await h.pending;
  assert.equal(result.reused, true);
  assert.deepEqual([...result.disabledRows], ['other-matching', 'other-provider', 'last-provider']);
  assert.equal(entries[3].options, originals[3]);
  assert.equal(entries[3].counts.disposed, 0);
  await h.cleanups[0]();
  for (let i = 0; i < entries.length; i += 1) assert.equal(entries[i].options, originals[i]);
});

for (const [label, override] of [
  ['implicit host depth', { maxDepth: undefined }],
  ['different explicit depth', { maxDepth: 2 }],
  ['model selection', { modelSelection: true }],
  ['other preset selection', { allowedAgentPresets: [relay.preset, 'other-preset'] }],
  ['extra model options', { agentOptions: { ...matching.agentOptions, reasoningEffort: 'low' } }],
]) {
  test('relay row with ' + label + ' is replaced instead of reused', async () => {
    const entry = row('custom-relay', { ...matching, ...override });
    if (override.maxDepth === undefined && Object.hasOwn(override, 'maxDepth')) delete entry.options.config.maxDepth;
    const h = mountHarness({ entries: [entry] });
    await h.deliverServices();
    const result = await h.pending;
    assert.equal(result.reused, false);
    assert.equal(result.mounted, true);
    assert.equal(entry.counts.disposed, 1);
    await h.cleanups[0]();
  });
}

test('explicit provider-managed depth and the sole relay preset remain reusable', async () => {
  const entry = row('keeper', { ...matching, maxDepth: 'provider-managed', allowedAgentPresets: [relay.preset] });
  const h = mountHarness({ entries: [entry], config: { ...relay, maxDepth: 'provider-managed' } });
  await h.deliverServices();
  assert.equal((await h.pending).reused, true);
  await h.cleanups[0]();
});

test('a configured relay row whose active config differs is replaced', async () => {
  const entry = row('changing-route', matching);
  entry.fiber.effectiveConfig = { ...matching, modelSelection: true };
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  const result = await h.pending;
  assert.equal(result.reused, false);
  assert.equal(result.mounted, true);
  assert.equal(entry.counts.disposed, 1);
  await h.cleanups[0]();
});

test('a keeper renamed during conflict teardown cannot be reported as reused', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const keeper = row('keeper', matching);
  const conflict = row('conflict', {}, { dispose: async (fiber) => { await gate; fiber.uid = null; } });
  const original = conflict.options;
  const h = mountHarness({ entries: [keeper, conflict] });
  await h.deliverServices();
  keeper.options = { ...keeper.options, config: { ...matching, toolName: 'another-tool' } };
  release();
  const result = await h.pending;
  assert.match(result.error, /keeper changed/);
  assert.equal(result.reused, false);
  assert.equal(result.mounted, false);
  assert.equal(conflict.options, original);
});

for (const [label, context] of [
  ['another application root', activeContext({ rootKey: {} })],
  ['another tools isolation', activeContext({ label: Symbol('other-tools') })],
  ['a nearer scope', activeContext({ scope: { name: 'child' } })],
  ['an independent scope', activeContext({ scope: { name: 'sibling' } })],
  ['an inactive tools service', activeContext({ active: false })],
]) {
  test('same-name row in ' + label + ' is left intact', async () => {
    const entry = row('separate', matching, { context });
    const original = entry.options;
    const h = mountHarness({ entries: [entry] });
    await h.deliverServices();
    const result = await h.pending;
    assert.equal(result.mounted, true);
    assert.equal(result.reused, false);
    assert.equal(result.disabledRows.length, 0);
    await h.cleanups[0]();
    assert.equal(entry.options, original);
    assert.equal(entry.counts.disposed, 0);
  });
}

test('registration ownership is read from the active fiber rather than Entry.context', async () => {
  const entry = row('keeper', matching);
  entry.context = activeContext({ scope: {} });
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  assert.equal((await h.pending).reused, true);
  await h.cleanups[0]();
});

for (const mutate of [false, true]) {
  test('unload preserves an external options update ' + (mutate ? 'in place' : 'by replacement'), async () => {
    const entry = row('conflict');
    const h = mountHarness({ entries: [entry] });
    await h.deliverServices();
    assert.equal((await h.pending).mounted, true);
    if (mutate) entry.options.config.provider = 'external-provider';
    else entry.options = { ...entry.options, config: { ...entry.options.config, provider: 'external-provider' } };
    const external = entry.options;
    await h.cleanups[0]();
    assert.equal(entry.options, external);
    assert.equal(entry.options.config.provider, 'external-provider');
    assert.equal(entry.counts.refreshed, 0);
  });
}

test('row updates during teardown fail the mount without rolling back external options', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entry = row('conflict', {}, { dispose: async (fiber) => { await gate; fiber.uid = null; } });
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  const external = { ...entry.options, config: { ...matching } };
  entry.options = external;
  release();
  const result = await h.pending;
  assert.match(result.error, /changed while being disabled/);
  assert.equal(result.mounted, false);
  assert.equal(result.reused, false);
  assert.equal(entry.options, external);
  assert.equal(entry.counts.refreshed, 0);
});

test('unreleased conflict fiber fails mount and restores earlier changes', async () => {
  const first = row('first');
  const failed = row('failed', {}, { dispose: async () => {} });
  const original = [first.options, failed.options];
  const h = mountHarness({ entries: [first, failed] });
  await h.deliverServices();
  const result = await h.pending;
  assert.match(result.error, /did not release/);
  assert.equal(result.mounted, false);
  assert.equal(result.reused, false);
  assert.equal(h.counts.mounted, 0);
  assert.equal(first.options, original[0]);
  assert.equal(failed.options, original[1]);
});

test('failed delegation registration releases its fibers before restoring conflicting rows', async () => {
  const entry = row('conflict');
  const original = entry.options;
  const h = mountHarness({ entries: [entry], failMount: true });
  entry.refresh = async () => {
    assert.equal(h.counts.outerDisposed, 1);
    assert.equal(h.counts.innerDisposed, 1);
  };
  await h.deliverServices();
  assert.match((await h.pending).error, /registration failed/);
  assert.equal(entry.options, original);
});

test('timeout during an external row import does not wait forever or mutate its eventual row', async () => {
  let release;
  const entry = row('initializing');
  entry._initTask = new Promise((resolve) => { release = resolve; });
  const original = entry.options;
  const h = mountHarness({ entries: [entry] });
  await h.deliverServices();
  h.timers[0].fn();
  assert.match((await h.pending).error, /timed out/);
  release();
  await flush();
  assert.equal(entry.options, original);
  assert.equal(entry.counts.disposed, 0);
  assert.equal(h.counts.mounted, 0);
});

const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
for (const install of installs) {
  const anchor = createRequire(path.join(install, 'package.json'));
  const load = (name) => import(pathToFileURL(anchor.resolve(name)).href);
  const version = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8')).version;
  const systemPrompt = {
    tools: () => () => {}, context: () => () => {}, section: () => () => {},
    getContextOrder: () => 10, getSectionOrder: () => 10,
  };

  test('DSH ' + version + ': independent relay delegates through native registry and host pipeline for root and nested calls', async (t) => {
    const [cordis, toolApi, pipeline] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'),
    ]);
    const ctx = new cordis.Context();
    t.after(() => ctx.fiber.dispose());
    const activations = [];
    let hostDefaultDepth = 6;
    ctx.provide('systemPrompt', systemPrompt);
    const subagents = {
      resolveMaxDepth: (value) => value === 'provider-managed' ? undefined : value ?? hostDefaultDepth,
      async startActivation(request) { activations.push(request); return { name: `worker-${activations.length}` }; },
    };
    const services = { name: 'reloadable-subagents-contract', apply(serviceCtx) { serviceCtx.provide('subagents', subagents); } };
    let serviceFiber = ctx.plugin(services);
    await serviceFiber.await();
    await ctx.plugin(toolApi.ToolsService).await();
    const native = new pipeline.NativeToolRegistry();
    ctx.tools.setRoot(native);
    const wrapped = new WeakMap();
    let source;
    const onHost = (definition) => {
      if (!definition) return undefined;
      if (!wrapped.has(definition)) wrapped.set(definition, {
        ...definition, origin: definition, resolveHost: (_args, exec) => exec.agent?.selectedHost,
      });
      return wrapped.get(definition);
    };
    const hosts = {
      include(registry) { source = registry; return () => { source = undefined; }; },
      get: (name, scope) => onHost(source?.get(name, scope)),
      getAll: (scope) => (source?.getAll(scope) || []).map(onHost),
    };
    ctx.tools.setHosts(hosts);
    const executions = [];
    ctx.on('tools/pre-execute', (exec, next) => { executions.push(exec); return next(); });
    ctx.tools.register({
      name: 'ordinary_local', description: 'A local test tool.', parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'local',
    });
    const { mountRelaySubagentTool } = require('../relay/mount-tool.cjs');
    let outcome;
    const owner = ctx.plugin({
      name: 'relay-host-contract-owner', inject: ['tools', 'subagents'],
      async apply(ownerCtx) { outcome = await mountRelaySubagentTool(ownerCtx, relay); },
    });
    await owner.await();
    assert.equal(outcome.mounted, true, outcome.error);
    assert.equal(ctx.tools.get('subagent_codex').host, 'independent');
    const signal = new AbortController().signal;
    const remote = { id: 'remote-test-host' };
    const agents = [{ id: 'local-lead' }, { id: 'remote-lead', selectedHost: remote }];
    const args = { description: 'Check native delegation', prompt: ['Self-contained task', '  preserved indentation'].join(String.fromCharCode(10)) };
    for (const agent of agents) {
      hostDefaultDepth += 3;
      const batch = await ctx.tools.execute({
        agent, signal, calls: [{ type: 'tool-call', id: `root-${agent.id}`, name: 'subagent_codex', arguments: JSON.stringify(args) }],
      });
      assert.equal(batch.results[0].result.isError, false, JSON.stringify(batch));
      assert.equal(activations.at(-1).parent, agent);
      assert.equal(activations.at(-1).provider, 'spawn');
      assert.equal(activations.at(-1).agentPreset, relay.preset);
      assert.deepEqual(activations.at(-1).agentOptions, matching.agentOptions);
      assert.equal(activations.at(-1).maxDepth, 1);
      assert.equal(activations.at(-1).prompt[0].text, args.prompt);
      assert.equal(executions.at(-1).host, undefined);
    }
    const nestedPipeline = new pipeline.ToolExecutionPipeline(ctx, { get: (name, scope) => hosts.get(name, scope) });
    for (const agent of agents) {
      const prepared = await nestedPipeline.prepare({
        callId: `nested-${agent.id}`, rootCallId: 'outer-program', name: 'subagent_codex', arguments: args,
        agent, signal, parent: { token: {}, host: remote },
      });
      assert.equal(prepared.kind, 'dispatch');
      assert.equal(prepared.exec.host, undefined);
      const result = await nestedPipeline.complete(prepared.exec, await nestedPipeline.dispatch(prepared.exec));
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(activations.at(-1).parent, agent);
    }
    assert.equal(activations.length, 4);
    const ordinaryLocal = await ctx.tools.execute({
      signal, agent: agents[0], calls: [{ type: 'tool-call', id: 'ordinary-local', name: 'ordinary_local', arguments: '{}' }],
    });
    assert.equal(ordinaryLocal.results[0].result.isError, false);
    const ordinaryRemote = await ctx.tools.execute({
      signal, agent: agents[1], calls: [{ type: 'tool-call', id: 'ordinary-remote', name: 'ordinary_local', arguments: '{}' }],
    });
    assert.equal(ordinaryRemote.results[0].result.isError, true);
    assert.equal(ordinaryRemote.results[0].result.error?.info?.code, 'HOST_UNSUPPORTED');
    const ordinaryNested = await nestedPipeline.prepare({
      callId: 'ordinary-nested', name: 'ordinary_local', arguments: {}, agent: agents[0], signal, parent: { token: {}, host: remote },
    });
    assert.equal(ordinaryNested.kind, 'final-result');
    assert.equal(ordinaryNested.result.isError, true);
    await serviceFiber.dispose();
    assert.equal(ctx.tools.get('subagent_codex'), undefined);
    serviceFiber = ctx.plugin(services);
    await serviceFiber.await();
    await flush();
    assert.equal(ctx.tools.getAll().filter((definition) => definition.name === 'subagent_codex').length, 1);
    const reloaded = await ctx.tools.execute({
      signal, agent: agents[1], calls: [{ type: 'tool-call', id: 'after-service-reload', name: 'subagent_codex', arguments: JSON.stringify(args) }],
    });
    assert.equal(reloaded.results[0].result.isError, false, JSON.stringify(reloaded));
    assert.equal(activations.length, 5);
    await owner.dispose();
  });

  test('DSH ' + version + ': real Loader rows reuse only fixed routes in their registration scope without YAML commits', async (t) => {
    const [cordis, toolApi, pipeline, loaderModule, scopes] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'),
      load('@deepseek-ai/cordis-plugin-loader'), load('@deepseek-ai/dsh-scope'),
    ]);
    const ctx = new cordis.Context();
    t.after(() => ctx.fiber.dispose());
    ctx.provide('systemPrompt', systemPrompt);
    ctx.provide('profileContext', { installAnchor: path.join(install, 'package.json') });
    const provider = { name: 'spawn', continuable: true, inheritsParentContext: false, capabilities: { agentPreset: true, agentOptions: true, depthLimit: true } };
    let hostDepth = 1;
    const requests = [];
    ctx.provide('agentPresets', {});
    ctx.provide('subagents', {
      getProvider: (name) => name === 'spawn' ? provider : undefined, maxActiveSubagents: 8,
      resolveMaxDepth: (value) => value === 'provider-managed' ? undefined : value ?? hostDepth,
      async startActivation(request) { requests.push(request); return { name: `fixed-${requests.length}` }; },
    });
    await ctx.plugin(toolApi.ToolsService).await();
    ctx.tools.setRoot(new pipeline.NativeToolRegistry());
    await ctx.plugin(loaderModule.default, { baseUrl: pathToFileURL(path.join(install, 'package.json')).href }).await();
    const loader = ctx.get('loader');
    let commits = 0;
    loader.commit = () => { commits += 1; };
    await loader.create({ id: 'fixed', name: '@deepseek-ai/dsh-tool-subagent', config: { ...matching } });
    await loader.create({ id: 'implicit', name: '@deepseek-ai/dsh-tool-subagent', config: { ...matching, maxDepth: undefined } });
    await loader.create({ id: 'duplicate', name: '@deepseek-ai/dsh-tool-subagent', config: { ...matching } });
    await loader.await();
    const rows = [...loader.entries()];
    assert.equal(rows.length, 3);
    assert.equal(loader.resolve('fixed').fiber.state, 2);
    const originals = rows.map((entry) => entry.options);
    const beforeMountCommits = commits;
    const nearAgent = { id: 'near-agent' };
    const near = scopes.createScope(ctx, nearAgent);
    t.after(() => near.dispose());
    near.ctx.get('tools').register({
      name: 'subagent_codex', description: 'A nearer tool.', parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: () => 'near',
    });
    let result;
    const { mountRelaySubagentTool } = require('../relay/mount-tool.cjs');
    const owner = ctx.plugin({
      name: 'real-loader-mount-owner', inject: ['tools', 'subagents', 'loader'],
      async apply(ownerCtx) { result = await mountRelaySubagentTool(ownerCtx, relay); },
    });
    await owner.await();
    assert.equal(result.reused, true, result.error);
    assert.deepEqual(result.disabledRows, ['implicit', 'duplicate']);
    assert.equal(loader.resolve('fixed').fiber.state, 2);
    assert.equal(loader.resolve('implicit').fiber, undefined);
    assert.equal(loader.resolve('duplicate').fiber, undefined);
    assert.equal(ctx.tools.getAll().filter((definition) => definition.name === 'subagent_codex').length, 1);
    assert.equal(ctx.tools.get('subagent_codex', nearAgent).description, 'A nearer tool.');
    assert.equal(commits, beforeMountCommits);
    hostDepth = 9;
    const delegated = await ctx.tools.execute({
      signal: new AbortController().signal, agent: {
        id: 'lead', options: { provider: 'parent-provider', model: 'parent-model' },
        model: { current: () => ({ provider: 'parent-provider', model: 'parent-model' }) },
      },
      calls: [{ type: 'tool-call', id: 'fixed-depth-call', name: 'subagent_codex', arguments: JSON.stringify({ description: 'Fixed depth', prompt: 'task' }) }],
    });
    assert.equal(delegated.results[0].result.isError, false, JSON.stringify(delegated));
    assert.equal(requests.at(-1).maxDepth, 1);
    await owner.dispose();
    assert.equal(commits, beforeMountCommits);
    rows.forEach((entry, index) => assert.equal(entry.options, originals[index]));
    assert.equal(loader.resolve('fixed').fiber.state, 2);
  });

  test('DSH ' + version + ': shared tools without a scope resolver never transfer another scope owner', async (t) => {
    const [{ Context }, { ToolsService }, { NativeToolRegistry }, { createScope }] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'), load('@deepseek-ai/dsh-scope'),
    ]);
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    ctx.provide('systemPrompt', systemPrompt);
    ctx.provide('subagents', {});
    await ctx.plugin(ToolsService).await();
    ctx.tools.setRoot(new NativeToolRegistry());
    const nestedAgent = { id: 'nested-mount-agent' };
    const nested = createScope(ctx, nestedAgent);
    t.after(() => nested.dispose());
    const { mountRelaySubagentTool } = require('../relay/mount-tool.cjs');
    const mount = async (scope) => {
      let result;
      const fiber = scope.plugin({ async apply(child) { result = await mountRelaySubagentTool(child, relay); } });
      await fiber.await();
      assert.equal(result.mounted, true, result.error);
      return fiber;
    };
    const first = await mount(ctx);
    const rootTool = ctx.tools.get('subagent_codex');
    const near = await mount(nested.ctx);
    assert.equal(ctx.tools.get('subagent_codex'), rootTool);
    assert.notEqual(ctx.tools.get('subagent_codex', nestedAgent), rootTool);
    await near.dispose();
    assert.equal(ctx.tools.get('subagent_codex'), rootTool);
    await first.dispose();
    assert.equal(ctx.tools.get('subagent_codex'), undefined);
  });

  for (const fullHost of [false, true]) {
    for (const unload of ['old-first', 'new-first']) {
      test('DSH ' + version + ': overlapping ' + (fullHost ? 'exported plugins' : 'tool owners') + ' transfer ownership with ' + unload + ' unload', async (t) => {
        const [cordis, toolApi, pipeline, loaderModule, llm] = await Promise.all([
          load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'),
          load('@deepseek-ai/cordis-plugin-loader'), load('@deepseek-ai/dsh-llm'),
        ]);
        const f = fixture();
        const ctx = new cordis.Context();
        t.after(() => ctx.fiber.dispose());
        ctx.provide('systemPrompt', systemPrompt);
        ctx.provide('profileContext', { installAnchor: path.join(install, 'package.json') });
        const presets = new Set();
        ctx.provide('agentPresets', { async register(def) {
          assert.equal(presets.has(def.id), false);
          presets.add(def.id);
          return () => presets.delete(def.id);
        } });
        const requests = [];
        ctx.provide('subagents', {
          getProvider: () => ({ name: 'spawn', continuable: true, capabilities: { agentPreset: true, agentOptions: true, depthLimit: true } }),
          resolveMaxDepth: (depth) => depth, maxActiveSubagents: 8,
          async startActivation(request) { requests.push(request); return { name: 'overlap-worker' }; },
        });
        await ctx.plugin(toolApi.ToolsService).await();
        ctx.tools.setRoot(new pipeline.NativeToolRegistry());
        await ctx.plugin(llm.LlmRuntime).await();
        await ctx.plugin(loaderModule.default, { baseUrl: pathToFileURL(path.join(install, 'package.json')).href }).await();
        const loader = ctx.get('loader');
        let commits = 0;
        loader.commit = () => { commits += 1; };
        await loader.create({ id: 'legacy-row', name: '@deepseek-ai/dsh-tool-subagent', config: {
          ...matching, agentPreset: 'legacy-preset',
        } });
        await loader.await();
        const entry = loader.resolve('legacy-row');
        const original = entry.options;
        const baseline = ctx.tools.get('subagent_codex');
        commits = 0;
        const { mountRelaySubagentTool } = require('../relay/mount-tool.cjs');
        const plugin = require('../index.cjs');
        const mount = async (depth) => {
          let result;
          const fiber = ctx.plugin({ name: 'overlapping-owner-' + depth, async apply(child) {
            if (fullHost) plugin.apply(child, { codexBin: process.execPath, launcher: process.execPath,
              launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], fixedVersion: '0.179.0',
              workspaceRoots: [f.cwd], relay: { enabled: true, maxDepth: depth } });
            else result = await mountRelaySubagentTool(child, { ...relay, maxDepth: depth });
          } });
          await fiber.await();
          if (fullHost) await until(() => ctx.get('codexNativeRelay')?.config.relay.maxDepth === depth
            && ctx.get('codexNativeRelay')?.subagentTool?.mounted, 'new host relay mount');
          else assert.equal(result.mounted, true, result.error);
          return fiber;
        };
        const unique = () => assert.equal(ctx.tools.getAll().filter((d) => d.name === 'subagent_codex').length, 1);
        const checkDepth = async (depth) => {
          unique();
          await ctx.tools.get('subagent_codex').execute({ prompt: 'controlled delegation' }, { agent: { id: 'lead' } });
          assert.equal(requests.at(-1).maxDepth, depth);
        };
        const old = await mount(1);
        const oldBroker = fullHost && ctx.get('codexNativeRelay').broker;
        await checkDepth(1);
        const fresh = await mount(3);
        const freshBroker = fullHost && ctx.get('codexNativeRelay').broker;
        await checkDepth(3);
        assert.equal(entry.disabled, true);
        if (unload === 'old-first') {
          await old.dispose();
          await checkDepth(3);
          if (fullHost) {
            assert.equal(ctx.get('codexNativeRelay').broker, freshBroker);
            assert.equal(oldBroker.disposed, true);
            assert.equal(freshBroker.disposed, false);
          }
          await fresh.dispose();
        } else {
          await fresh.dispose();
          if (fullHost) {
            await until(() => ctx.get('codexNativeRelay')?.broker === oldBroker && oldBroker.subagentTool?.mounted, 'previous live host restored');
            await checkDepth(1);
            assert.equal(oldBroker.disposed, false);
          }
          unique();
          await old.dispose();
        }
        unique();
        assert.equal(entry.options, original);
        assert.equal(entry.fiber.state, 2);
        assert.equal(ctx.tools.get('subagent_codex').description, baseline.description);
        assert.equal(ctx.get('codexNativeRelay'), undefined);
        assert.equal(presets.size, 0);
        assert.equal(commits, 0);
      });
    }
  }
}
