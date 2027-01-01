'use strict';
require('./guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const sourcePath = path.resolve(__dirname, '../index.cjs');
const source = fs.readFileSync(sourcePath, 'utf8');
const names = ['AppServerClient', 'Controller', 'validateConfig', 'evaluateDeterministicCommandApproval', 'deterministicPathCheck', 'createAuxiliaryReviewer', 'collectTextFromStream', 'parseReviewVerdict', 'hasAdditionalPermissions'];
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
function context(services = {}) {
  const tools = new Map(), logs = [], cleanups = [], injections = [];
  const ctx = {
    tools: { register(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    logger: { info: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
    get: key => services[key],
    effect(fn) { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); },
    inject(keys, fn) { injections.push({ keys, fn, active: false }); activate(); },
  };
  function activate() { for (const i of injections) if (!i.active && i.keys.every(k => services[k])) { i.active = true; i.fn(ctx); } }
  return { ctx, tools, logs, activate(more = {}) { Object.assign(services, more); activate(); }, dispose() { for (const fn of cleanups.reverse()) fn(); } };
}
function auxiliary(options = {}) {
  const calls = [], binds = [], routes = [];
  class Auxiliary {
    static bindSlot(ctx, definition, origin) {
      binds.push({ definition: plain(definition), origin });
      if (options.bindError) throw new Error('synthetic bind failure');
      return { async resolve(primaryRoute) {
        routes.push(plain(primaryRoute || null));
        if (options.resolveError) throw new Error('synthetic slot resolution failure');
        const selected = options.model || definition.defaultModel;
        return { route: selected === 'primary' ? primaryRoute : typeof selected === 'object' ? selected : { provider: 'fake', model: 'auxiliary' }, configure: () => {} };
      } };
    }
  }
  const llm = { async prepareCall(route) {
    const call = { route: plain(route) };
    calls.push(call);
    if (options.prepareError) throw new Error('synthetic prepare failure');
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
  return { services: { auxiliaryModel: new Auxiliary(), llm }, calls, binds, routes };
}
function harness(t, { aux, config: overrides = {} } = {}) {
  const f = fixture();
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.codexHome;
  const config = internal.validateConfig({ workspaceRoots: [f.cwd], launcher: process.execPath, launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')], ...overrides });
  const client = new internal.AppServerClient({ launcher: process.execPath, prefixArgs: config.launcherPrefixArgs, fixedVersion: '0.179.0', defaultCwd: f.cwd, extraArgs: config.extraArgs });
  const controller = new internal.Controller({ config, client });
  if (aux) { const c = context(aux.services); const r = internal.createAuxiliaryReviewer(c.ctx, config, e => c.logs.push(JSON.stringify(e))); r.init() ? controller.setAuxReviewer(r) : controller.setAuxBroken(r, r.initError); t.after(() => r.dispose()); }
  t.after(() => { controller.dispose(); client.dispose(); process.env.CODEX_HOME = old; });
  return { ...f, config, client, controller,
    transcript() { const p = path.join(f.codexHome, 'rpc.jsonl'); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; },
    control(value) { fs.writeFileSync(path.join(f.codexHome, 'control.json'), JSON.stringify(value)); },
  };
}
module.exports = { ...internal, source, sourcePath, plain, delay, until, fixture, context, auxiliary, harness };
