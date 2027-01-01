'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const root = process.env.DSH_TEST_ROOT;
assert.ok(root && path.isAbsolute(root), 'Use node scripts/test.cjs; direct test execution is forbidden');
const realRoot = fs.realpathSync.native(root);
const inside = p => {
  for (const base of [root, realRoot]) {
    const r = path.relative(base, path.resolve(p));
    if (!r.startsWith('..') && !path.isAbsolute(r)) return true;
  }
  return false;
};
for (const p of [process.cwd(), os.homedir(), process.env.CODEX_HOME, process.env.DSH_HOME, os.tmpdir()]) assert.ok(inside(p), 'test environment must be temporary');
assert.equal(process.env.OPENAI_API_KEY, 'TEST_ONLY_NOT_A_REAL_KEY');
const deny = () => { throw new Error('Network and listening sockets are forbidden in this test suite'); };
const net = require('node:net');
net.Server.prototype.listen = deny;
net.Socket.prototype.connect = deny;
require('node:tls').connect = deny;
for (const name of ['node:http', 'node:https']) { const m = require(name); m.request = deny; m.get = deny; }
require('node:dgram').createSocket = deny;
globalThis.fetch = deny;
const cp = require('node:child_process');
const spawn = cp.spawn;
const ownedPids = new Set();
cp.spawn = function(command, args = [], options = {}) {
  const taskkill = process.platform === 'win32' && /^taskkill(?:\.exe)?$/i.test(command) && args[0] === '/PID' && /^\d+$/.test(args[1]) && args.join(' ').endsWith(' /T /F') && ownedPids.has(Number(args[1]));
  if (!taskkill) {
    assert.equal(command, process.execPath, 'Only the Node mock app-server may be spawned');
    assert.equal(path.basename(args[0]), 'mock-app-server.cjs');
    assert.ok(inside(args[0]) && args.includes('app-server') && args.includes('--stdio'));
    assert.ok(inside(options.cwd));
    assert.ok(inside(options.env.CODEX_HOME));
    assert.equal(options.env.OPENAI_API_KEY, 'TEST_ONLY_NOT_A_REAL_KEY');
  }
  const child = spawn(command, args, options);
  if (!taskkill && child.pid) ownedPids.add(child.pid);
  return child;
};
cp.spawnSync = () => { throw new Error('Unexpected binary probe in tests; use the mock launcher'); };
cp.exec = cp.execSync = cp.execFile = cp.execFileSync = cp.fork = () => { throw new Error('Unexpected child process'); };
function checkWrite(p) {
  if (typeof p === 'number') return;
  if (p instanceof URL) p = require('node:url').fileURLToPath(p);
  if (Buffer.isBuffer(p)) p = p.toString();
  assert.ok(inside(p), 'test write escaped temporary tree');
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) cur = path.dirname(cur);
  assert.ok(inside(fs.realpathSync.native(cur)), 'test write escaped through a link');
}
for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'rmdirSync', 'truncateSync']) {
  const original = fs[name];
  fs[name] = function(p, ...args) { checkWrite(p); return original.call(this, p, ...args); };
}
// Library code may be read from --dsh; real credential paths must never be read.
function checkRead(p) {
  if (typeof p === 'number') return;
  if (p instanceof URL) p = require('node:url').fileURLToPath(p);
  if (Buffer.isBuffer(p)) p = p.toString();
  if (typeof p !== 'string' || inside(p)) return;
  const normalized = p.replace(/\\/g, '/');
  assert.ok(!/(?:^|\/)(?:\.codex|\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)|(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.env|\.envrc|\.npmrc|\.netrc|\.git-credentials|auth\.json|credentials\.json|secrets\.json|cookies\.sqlite|service-account[^/]*\.json|id_rsa|[^/]+\.(?:pem|key))$/i.test(normalized), 'real credential access forbidden');
}
for (const name of ['readFileSync', 'readdirSync']) {
  const original = fs[name];
  fs[name] = function(p, ...args) { checkRead(p); return original.call(this, p, ...args); };
}
const originalOpen = fs.openSync;
fs.openSync = function(p, flags, ...args) {
  checkRead(p);
  if (typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : /[wa+]/.test(flags)) checkWrite(p);
  return originalOpen.call(this, p, flags, ...args);
};
for (const name of ['writeFile', 'appendFile', 'mkdir', 'rm', 'unlink', 'rmdir', 'truncate']) {
  const original = fs.promises[name];
  fs.promises[name] = async function(p, ...args) { checkWrite(p); return original.call(this, p, ...args); };
}
for (const name of ['readFile', 'readdir']) {
  const original = fs.promises[name];
  fs.promises[name] = async function(p, ...args) { checkRead(p); return original.call(this, p, ...args); };
}
syncBuiltinESMExports();
