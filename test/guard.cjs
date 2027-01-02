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
const realExecFileSync = cp.execFileSync;
const realExecFile = cp.execFile;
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
cp.exec = cp.execSync = cp.fork = () => { throw new Error('Unexpected child process'); };
const POWERSHELL_PROBE_PREFIX = 'try { $p = [System.Diagnostics.Process]::GetProcessById(';
const POWERSHELL_PROBE_SUFFIX = ") } catch { if ($_.Exception.GetBaseException() -is [System.ArgumentException]) { 'MISSING' } else { 'ERROR:lookup' }; exit }; try { [string]$p.StartTime.ToFileTimeUtc() } catch { 'ERROR:start-time' } finally { $p.Dispose() }";
function identityProbe(command, args = [], options = {}) {
  if (typeof command !== 'string' || !Array.isArray(args) || args.length !== 4 || options?.shell) return false;
  if (/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(command)) {
    const script = args[3];
    return args[0] === '-NoProfile' && args[1] === '-NonInteractive' && args[2] === '-Command'
      && typeof script === 'string' && script.startsWith(POWERSHELL_PROBE_PREFIX) && script.endsWith(POWERSHELL_PROBE_SUFFIX)
      && /^[1-9]\d*$/.test(script.slice(POWERSHELL_PROBE_PREFIX.length, -POWERSHELL_PROBE_SUFFIX.length));
  }
  if (/(?:^|[\\/])ps(?:\.exe)?$/i.test(command)) {
    return args[0] === '-o' && args[1] === 'lstart=' && args[2] === '-p'
      && typeof args[3] === 'string' && /^[1-9]\d*$/.test(args[3])
      && options?.env?.LC_ALL === 'C' && options?.env?.TZ === 'UTC';
  }
  return false;
}
cp.execFile = function(command, args = [], options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  if (!identityProbe(command, args, options)) throw new Error('Unexpected child process');
  return realExecFile.call(this, command, args, options, callback);
};
function isolatedLocation(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || !inside(target)) return false;
  let current = path.resolve(target);
  for (;;) {
    try { return inside(fs.realpathSync.native(current)); } catch (error) {
      if (error.code !== 'ENOENT') return false;
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}
const SAFE_GIT_ENV = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']);
function isolatedGitEnvironment(env) {
  if (!env || typeof env !== 'object' || env.GIT_CONFIG_NOSYSTEM !== '1' || !isolatedLocation(env.GIT_CONFIG_GLOBAL)) return false;
  for (const key in env) {
    if (/^GIT_/i.test(key) && !SAFE_GIT_ENV.has(key)) return false;
    if (/^(HOME|USERPROFILE|XDG_CONFIG_HOME)$/i.test(key)
      && (key !== key.toUpperCase() || !isolatedLocation(env[key]))) return false;
  }
  return env.GIT_TERMINAL_PROMPT === undefined || env.GIT_TERMINAL_PROMPT === '0';
}
const SAFE_GIT_CONFIG = new Set(['user.name', 'user.email', 'commit.gpgsign', 'tag.gpgsign',
  'commit.cleanup', 'core.commentChar', 'core.commentString']);
function safeGitConfigValue(key, value) {
  if (typeof value !== 'string' || !value || value.length > 256 || /^[\s-]/.test(value) || /[\x00-\x1f\x7f]/.test(value)) return false;
  if (key === 'commit.gpgsign' || key === 'tag.gpgsign') return value === 'false';
  if (key === 'commit.cleanup') return ['strip', 'whitespace', 'verbatim', 'scissors', 'default'].includes(value);
  if (key === 'core.commentChar') return value === 'auto' || value.length === 1;
  if (key === 'user.email') return /^[^\s@]+@[^\s@]+$/.test(value);
  return true;
}
function isolatedGitArguments(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) return false;
  if (args.length === 3 && args[0] === 'init') return args[1] === '-q' && args[2] === '.';
  if (args.length === 3 && args[0] === 'config') return SAFE_GIT_CONFIG.has(args[1]) && safeGitConfigValue(args[1], args[2]);
  if (args[0] === 'commit' && args[1] === '--allow-empty' && args.length >= 4 && args.length % 2 === 0) {
    return args.slice(2).every((arg, index) => index % 2 === 1 || arg === '-m');
  }
  if (args.length === 3 && args[0] === 'log') return args[1] === '-1' && args[2] === '--format=%B';
  return args[0] === 'rev-parse' && ((args.length === 2 && ['--show-toplevel', '--absolute-git-dir'].includes(args[1]))
    || (args.length === 3 && args[1] === '--git-path' && args[2] === 'hooks'));
}
cp.execFileSync = function(command, args = [], options = {}) {
  const isolatedGit = typeof command === 'string' && /(?:^|[\\/])git(?:\.exe)?$/i.test(command)
    && options && !options.shell && isolatedLocation(options.cwd)
    && isolatedGitEnvironment(options.env) && isolatedGitArguments(args);
  if (!isolatedGit) throw new Error('Unexpected child process');
  return realExecFileSync.call(this, command, args, options);
};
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
