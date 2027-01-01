'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function mountHarness({ entries = [] } = {}) {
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
  const ctx = {
    get: (name) => name === 'loader' ? { entries: () => entries } : undefined,
    effect(fn) { cleanups.push(fn()); },
    inject(_services, fn) {
      injectCallback = fn;
      return { async dispose() { counts.outerDisposed += 1; } };
    },
  };
  const scoped = {
    plugin() {
      counts.mounted += 1;
      return { uid: 1, await: async () => {}, async dispose() { counts.innerDisposed += 1; } };
    },
  };
  const pending = sandbox.module.exports.mountRelaySubagentTool(ctx, {
    provider: 'codex-native-relay', model: 'codex-relay-v1', preset: 'codex-native-relay',
  });
  return { pending, timers, counts, cleanups, deliverServices: () => injectCallback(scoped) };
}

test('delegation mount timeout disposes injection and cannot register on late services', async () => {
  const h = mountHarness();
  h.timers[0].fn();
  const result = await h.pending;
  assert.equal(result.mounted, false);
  assert.match(result.error, /timed out/);
  assert.equal(h.counts.outerDisposed, 1);
  h.deliverServices();
  assert.equal(h.counts.mounted, 0);
});

test('disposing a pending delegation mount settles it and clears its timer', async () => {
  const h = mountHarness();
  await h.cleanups[0]();
  const result = await h.pending;
  assert.match(result.error, /mount disposed/);
  assert.equal(h.timers[0].cleared, true);
  h.deliverServices();
  assert.equal(h.counts.mounted, 0);
  assert.equal(h.counts.outerDisposed, 1);
});

test('disposing a mounted delegation tool releases both fibers once', async () => {
  const h = mountHarness();
  h.deliverServices();
  assert.equal((await h.pending).mounted, true);
  await h.cleanups[0]();
  await h.cleanups[0]();
  assert.equal(h.counts.outerDisposed, 1);
  assert.equal(h.counts.innerDisposed, 1);
  assert.equal(h.timers[0].cleared, true);
  h.deliverServices();
  assert.equal(h.counts.mounted, 1);
});

test('disposal during conflicting row initialization restores it before finishing', async () => {
  let release;
  let refreshed = 0;
  const entry = {
    options: { id: 'old-codex-row', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'codex', toolName: 'subagent_codex' } },
    _initTask: new Promise((resolve) => { release = resolve; }),
    async refresh() { refreshed += 1; },
  };
  const originalOptions = entry.options;
  const h = mountHarness({ entries: [entry] });
  assert.equal(entry.options.disabled, true);
  const cleanup = h.cleanups[0]();
  release();
  await cleanup;
  const result = await h.pending;
  assert.equal(result.mounted, false);
  assert.equal(entry.options.disabled, undefined);
  assert.deepEqual(entry.options.config, originalOptions.config);
  assert.equal(refreshed, 1);
  assert.equal(h.counts.mounted, 0);
  assert.equal(h.timers.length, 0);
});
