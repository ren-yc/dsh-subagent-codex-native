'use strict';
require('./guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { RelayBroker } = require('../relay/broker.cjs');
const { PRESET_ID } = require('../relay/constants.cjs');
const sourcePath = path.resolve(__dirname, '../index.cjs');
const source = fs.readFileSync(sourcePath, 'utf8');
const names = ['AppServerClient', 'Controller', 'validateConfig', 'createAuxiliaryReviewer', 'collectTextFromStream'];
// Test-only access in memory; the shipped module and its exports stay unchanged.
const sandbox = { require: createRequire(sourcePath), module: { exports: {} }, exports: {}, process, Buffer, URL, setTimeout, clearTimeout, setInterval, clearInterval, AbortController };
vm.runInNewContext(source + '\nmodule.exports.__test = {' + names.join(',') + '};', sandbox, { filename: sourcePath });
const internal = sandbox.module.exports.__test;
const plain = value => JSON.parse(JSON.stringify(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, message = 'condition') {
  const end = Date.now() + 5000;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await delay(10); }
  throw new Error('Timed out waiting for ' + message);
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-'));
  const cwd = path.join(root, 'workspace');
  const codexHome = path.join(root, 'codex-home');
  const outside = path.join(root, 'outside');
  const workerTmp = path.join(root, 'worker-tmp');
  for (const p of [cwd, codexHome, outside, workerTmp]) fs.mkdirSync(p);
  fs.writeFileSync(path.join(cwd, 'hello.txt'), 'fixture');
  const workerEnv = { ...process.env, TMP: workerTmp, TEMP: workerTmp, TMPDIR: workerTmp, CODEX_HOME: codexHome };
  return { root: fs.realpathSync.native(root), cwd: fs.realpathSync.native(cwd), codexHome, outside, workerEnv };
}
function relayHeader(id, cwd, overrides = {}) {
  return { id, parentSession: 'lead-live', cwd, origin: 'subagent', delegationDepth: 1,
    agentPreset: PRESET_ID, isSeeded: false, ...overrides };
}
function relayConfig(f, relay, overrides = {}) {
  return { codexBin: process.execPath, launcher: process.execPath,
    launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], fixedVersion: '0.179.0',
    workspaceRoots: [f.cwd], workerEnv: f.workerEnv, sandbox: 'workspace-write',
    relay: { enabled: true, ...relay }, ...overrides };
}
// Most broker tests use synthetic clients; avoid paying a real OS probe per
// spawned mock app-server while still tracking process disappearance.
const testProcessIdentity = {
  async captureProcessIdentity(pid) {
    return { pid, platform: 'linux', startTime: String(pid) };
  },
  async inspectProcessIdentity(identity) {
    if (!identity || identity.platform !== 'linux' || identity.startTime !== String(identity.pid)) return 'unknown';
    try {
      process.kill(identity.pid, 0);
      return 'alive';
    } catch (error) {
      return error?.code === 'ESRCH' ? 'gone' : 'unknown';
    }
  },
};
function relayBroker(config, options = {}) {
  const deps = {
    AppServerClient: internal.AppServerClient,
    Controller: internal.Controller,
    processIdentity: testProcessIdentity,
    ...(options.deps || {}),
  };
  return new RelayBroker({ config, baseConfig: config, ...options, deps });
}
function userMsg(id, text) {
  return { id, role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text }] };
}
function writeControl(f, value) {
  fs.writeFileSync(path.join(f.codexHome, 'control.json'), JSON.stringify(value));
}
function readTranscript(f) {
  const file = path.join(f.codexHome, 'rpc.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function withCodexHome(t, f) {
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
}
async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
function context(services = {}) {
  const tools = new Map(), logs = [], cleanups = [], injections = [];
  let disposed = false;
  const cleanup = list => { for (const fn of list.splice(0).reverse()) fn(); };
  const ctx = {
    tools: { register(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    logger: { info: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
    get: key => services[key],
    provide(key, service) { services[key] = service; activate(); },
    on() { return () => {}; },
    effect(fn) { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); },
    inject(keys, fn) { injections.push({ keys, fn, values: null, cleanups: [] }); activate(); },
  };
  function activate() {
    if (disposed) return;
    for (const i of injections) {
      const values = i.keys.map(k => services[k]);
      if (i.values && i.values.every((value, n) => value === values[n])) continue;
      cleanup(i.cleanups);
      i.values = null;
      if (!values.every(Boolean)) continue;
      i.values = values;
      const child = { ...ctx, effect(fn) { const dispose = fn(); if (dispose) i.cleanups.push(dispose); } };
      const dispose = i.fn(child);
      if (typeof dispose === 'function') i.cleanups.push(dispose);
    }
  }
  return { ctx, tools, logs, activate(more = {}) { Object.assign(services, more); activate(); },
    remove(key) { delete services[key]; activate(); },
    dispose() { disposed = true; for (const i of injections) cleanup(i.cleanups); cleanup(cleanups); },
  };
}
function auxiliary(options = {}) {
  const calls = [], binds = [], routes = [];
  class Auxiliary {
    static bindSlot(ctx, definition, origin) {
      binds.push({ definition: plain(definition), origin });
      if (options.bindError) throw new Error('synthetic bind failure');
      if (options.invalidSlot) return {};
      return { async resolve(primaryRoute) {
        routes.push(plain(primaryRoute || null));
        if (options.beforeResolve) await options.beforeResolve();
        if (options.resolveError) throw new Error('synthetic slot resolution failure');
        if (options.invalidSelection) return {};
        const selected = options.model || definition.defaultModel;
        return { route: selected === 'primary' ? primaryRoute : typeof selected === 'object' ? selected : { provider: 'fake', model: 'auxiliary' }, configure: () => {} };
      } };
    }
  }
  const llm = { async prepareCall(route) {
    const call = { route: plain(route) };
    calls.push(call);
    if (options.beforePrepare) await options.beforePrepare();
    if (options.prepareError) throw new Error('synthetic prepare failure');
    if (options.invalidPrepared) return {};
    return { config: {}, async *stream(opts) {
      call.options = opts;
      call.streamStarted = true;
      try {
        if (options.beforeVerdict) await options.beforeVerdict();
        if (options.delay) await delay(options.delay);
        if (options.throwError) throw new Error('synthetic stream failure');
        if (options.chunks) { yield* options.chunks; return; }
        yield { type: 'text-delta', text: options.verdict || '{"risk":"low","decision":"allow"}' };
        yield { type: 'finish', reason: options.reason || { kind: 'stop' } };
      } finally { call.streamFinished = true; }
    } };
  } };
  if (options.missingPrepare) delete llm.prepareCall;
  return { services: { auxiliaryModel: options.invalidService ? {} : new Auxiliary(), llm }, calls, binds, routes };
}
function harness(t, { aux, config: overrides = {} } = {}) {
  const f = fixture();
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const config = internal.validateConfig({ workspaceRoots: [f.cwd], launcher: process.execPath, launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], ...overrides });
  const client = new internal.AppServerClient({ launcher: process.execPath, prefixArgs: config.launcherPrefixArgs, fixedVersion: '0.179.0', defaultCwd: f.cwd, extraArgs: config.extraArgs });
  const controller = new internal.Controller({ config, client });
  let auxContext, auxReviewer;
  if (aux) { auxContext = context(aux.services); auxReviewer = internal.createAuxiliaryReviewer(auxContext.ctx, config, e => auxContext.logs.push(JSON.stringify(e))); auxReviewer.init() ? controller.setAuxReviewer(auxReviewer) : controller.setAuxBroken(auxReviewer, auxReviewer.initError); t.after(() => auxReviewer.dispose()); }
  t.after(() => { controller.dispose(); client.dispose(); process.env.CODEX_HOME = old; });
  return { ...f, config, client, controller, auxContext, auxReviewer,
    transcript() { return readTranscript(f); },
    control(value) { writeControl(f, value); },
  };
}
module.exports = { ...internal, source, sourcePath, plain, delay, until, fixture, context, auxiliary, harness,
  relayHeader, relayConfig, relayBroker, testProcessIdentity, userMsg, writeControl, readTranscript, withCodexHome, collect };
