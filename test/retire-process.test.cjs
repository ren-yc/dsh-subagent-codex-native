'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { AppServerClient, delay } = require('./helpers.cjs');
const { captureProcessIdentity } = require('../relay/process-identity.cjs');

function fakeProcess(pid = 4242) {
  const kills = [];
  const events = [];
  const proc = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdin: { end() { events.push('stdin-end'); } },
    kill(signal) {
      kills.push(signal);
      events.push('root-kill');
      this.killed = true;
    },
  });
  return { proc, kills, events };
}

function fakeTaskkill(events = []) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const cleanup = [];
    const child = Object.assign(new EventEmitter(), {
      kill(signal) { cleanup.push(['kill', signal]); events.push('taskkill-kill'); },
      unref() { cleanup.push(['unref']); events.push('taskkill-unref'); },
    });
    calls.push({ command, args, options, child, cleanup });
    return child;
  };
  return { calls, spawnImpl };
}

test('Windows retirement waits for taskkill to finish before killing the root', async () => {
  const client = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0' });
  const { proc, kills } = fakeProcess();
  const taskkill = fakeTaskkill();
  const treeAttempt = client.retireProcess(proc, { platform: 'win32', spawnImpl: taskkill.spawnImpl, treeWaitMs: 1000 });
  assert.equal(taskkill.calls.length, 1);
  assert.equal(taskkill.calls[0].command, 'taskkill');
  assert.deepEqual([...taskkill.calls[0].args], ['/PID', '4242', '/T', '/F']);
  assert.equal(taskkill.calls[0].options.windowsHide, true);
  assert.deepEqual(kills, [], 'root must stay alive while taskkill enumerates children');
  assert.equal(client.retireProcess(proc, { platform: 'win32', spawnImpl: taskkill.spawnImpl, treeWaitMs: 1000 }), treeAttempt);
  assert.equal(taskkill.calls.length, 1, 'repeated retirement shares one confirmation');
  assert.deepEqual(kills, []);
  taskkill.calls[0].child.emit('exit', 0, null);
  await treeAttempt;
  assert.deepEqual(kills, ['SIGKILL']);
  let retired = false;
  const confirmation = client.retired.then(() => { retired = true; });
  await Promise.resolve();
  assert.equal(retired, false, 'taskkill completion alone does not confirm root exit');
  proc.emit('exit', null, 'SIGKILL');
  await confirmation;
  assert.equal(client.pendingRetirements.size, 0);
});

test('Windows retirement falls back to killing root after taskkill errors or times out', async () => {
  for (const mode of ['error', 'timeout', 'timeout-cleanup-error']) {
    const client = new AppServerClient({ launcher: process.execPath, fixedVersion: '0.179.0' });
    const { proc, kills, events } = fakeProcess(mode === 'error' ? 5151 : 5152);
    const taskkill = fakeTaskkill(events);
    const treeAttempt = client.retireProcess(proc, {
      platform: 'win32', spawnImpl: taskkill.spawnImpl, treeWaitMs: mode === 'error' ? 1000 : 20,
    });
    assert.deepEqual(kills, []);
    if (mode === 'timeout-cleanup-error') {
      const child = taskkill.calls[0].child;
      for (const name of ['kill', 'unref']) {
        const original = child[name];
        child[name] = function(...args) { original.apply(this, args); throw new Error(`${name} failed`); };
      }
    }
    if (mode === 'error') taskkill.calls[0].child.emit('error', new Error('taskkill unavailable'));
    else await delay(60);
    await treeAttempt;
    assert.deepEqual(kills, ['SIGKILL'], mode);
    assert.deepEqual(taskkill.calls[0].cleanup, mode !== 'error' ? [['kill', 'SIGKILL'], ['unref']] : []);
    assert.deepEqual(events, mode !== 'error' ? ['taskkill-kill', 'taskkill-unref', 'root-kill'] : ['root-kill']);
    let retired = false;
    const confirmation = client.retired.then(() => { retired = true; });
    await Promise.resolve();
    assert.equal(retired, false, 'fallback kill and helper cleanup do not confirm root exit');
    taskkill.calls[0].child.emit('exit', 0, null);
    await Promise.resolve();
    assert.deepEqual(kills, ['SIGKILL'], 'late taskkill exit cannot repeat the root fallback');
    proc.emit('exit', null, 'SIGKILL');
    await confirmation;
    assert.equal(client.pendingRetirements.size, 0);
  }
});

test('Windows disposal waits for taskkill and kills root before ending stdin', async () => {
  for (const mode of ['exit', 'error', 'timeout']) {
    for (const alreadyRetiring of [false, true]) {
      const { proc, kills, events } = fakeProcess();
      const taskkill = fakeTaskkill(events);
      const client = new AppServerClient({
        launcher: process.execPath, fixedVersion: '0.179.0',
        retirementOptions: { platform: 'win32', spawnImpl: taskkill.spawnImpl, treeWaitMs: mode === 'timeout' ? 20 : 1000 },
      });
      client.proc = proc;
      client.ready = true;
      const previousAttempt = alreadyRetiring ? client.retireProcess(proc) : null;
      client.dispose();
      client.dispose();
      assert.equal(taskkill.calls.length, 1, 'repeated disposal and retirement share one taskkill');
      assert.equal(client.proc, null);
      assert.equal(client.ready, false);
      assert.deepEqual(events, [], 'neither root kill nor EOF may precede taskkill completion');
      const treeAttempt = client.retireProcess(proc);
      if (alreadyRetiring) assert.equal(treeAttempt, previousAttempt);
      if (mode === 'exit') taskkill.calls[0].child.emit('exit', 0, null);
      else if (mode === 'error') taskkill.calls[0].child.emit('error', new Error('taskkill failed'));
      else await delay(60);
      await treeAttempt;
      await Promise.resolve();
      assert.deepEqual(kills, ['SIGKILL']);
      const expectedEvents = mode === 'timeout' ? ['taskkill-kill', 'taskkill-unref', 'root-kill', 'stdin-end'] : ['root-kill', 'stdin-end'];
      assert.deepEqual(events, expectedEvents);
      client.dispose();
      assert.deepEqual(events, expectedEvents, 'disposal remains idempotent after tree completion');
      assert.equal(client.pendingRetirements.size, 1, 'ending stdin is not observed root exit');
      proc.emit('exit', null, 'SIGKILL');
      await client.retired;
      assert.equal(client.pendingRetirements.size, 0);
    }
  }
});

function isolatedGuard(resolvePhysical) {
  const calls = [];
  const record = method => (command, args, options) => {
    calls.push({ method, command, args, options });
    return method === 'execFileSync' ? '' : new EventEmitter();
  };
  const childProcess = { spawn: record('spawn'), execFile: record('execFile'), execFileSync: record('execFileSync') };
  const fileSystem = { ...fs, promises: { ...fs.promises } };
  if (resolvePhysical) {
    fileSystem.realpathSync = Object.assign((...args) => fs.realpathSync(...args), {
      native: target => resolvePhysical(target) ?? fs.realpathSync.native(target),
    });
  }
  const modules = new Map([
    ['node:child_process', childProcess], ['node:fs', fileSystem],
    ['node:module', { syncBuiltinESMExports() {} }],
    ['node:net', { Server: function Server() {}, Socket: function Socket() {} }],
    ['node:tls', {}], ['node:http', {}], ['node:https', {}], ['node:dgram', {}],
  ]);
  const sourcePath = path.join(__dirname, 'guard.cjs');
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), {
    require: name => modules.get(name) || require(name), process, Buffer, URL,
  }, { filename: sourcePath });
  return { childProcess, calls };
}

function gitOptions() {
  const root = process.env.DSH_TEST_ROOT;
  return {
    cwd: process.cwd(),
    env: {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'guard-gitconfig'),
      HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
      XDG_CONFIG_HOME: path.join(root, 'home', '.config'),
    },
  };
}

function powershellProbe(pid = 4242) {
  return `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch { if ($_.Exception.GetBaseException() -is [System.ArgumentException]) { 'MISSING' } else { 'ERROR:lookup' }; exit }; try { [string]$p.StartTime.ToFileTimeUtc() } catch { 'ERROR:start-time' } finally { $p.Dispose() }`;
}

test('test guard rejects broad, shell-enabled and unnormalized identity probes without launching a subprocess', () => {
  const { childProcess, calls } = isolatedGuard();
  const powershell = ['-NoProfile', '-NonInteractive', '-Command', powershellProbe()];
  const ps = ['-o', 'lstart=', '-p', '4242'];
  for (const [command, args, options] of [
    ['powershell', [...powershell.slice(0, 3), powershell[3] + '; Write-Output extra'], {}],
    ['powershell', [...powershell.slice(0, 3), powershellProbe('4242); Write-Output extra; (4242')], {}],
    ['powershell', [...powershell.slice(0, 3), powershellProbe('0')], {}],
    ['powershell', [...powershell.slice(0, 3), powershellProbe('0042')], {}],
    ['pwsh', [...powershell, '-NoExit'], {}],
    ['powershell', ['-Command', powershell[3], '-NoProfile', '-NonInteractive'], {}],
    ['powershell', powershell, { shell: true }],
    ['ps', ps, { shell: true, env: { LC_ALL: 'C', TZ: 'UTC' } }],
    ['ps', ps, {}], ['ps', ps, { env: { LC_ALL: 'C' } }],
    ['ps', ps, { env: { TZ: 'UTC' } }],
    ['ps', ps, { env: { LC_ALL: 'en_US.UTF-8', TZ: 'UTC' } }],
    ['ps', ps, { env: { LC_ALL: 'C', TZ: 'localtime' } }],
    ['ps', [...ps, '-e'], { env: { LC_ALL: 'C', TZ: 'UTC' } }],
  ]) assert.throws(() => childProcess.execFile(command, args, options, () => {}), /Unexpected child process/);
  assert.equal(calls.length, 0, 'negative probes never reach even the mocked subprocess implementation');
});

test('test guard admits the exact production identity probes without a real subprocess', async () => {
  const { childProcess, calls } = isolatedGuard();
  const windows = await captureProcessIdentity(4242, {
    platform: 'win32', execFile: async (command, args, options) => {
      childProcess.execFile(command, args, options, () => {});
      return { stdout: '133800000000000000' };
    },
  });
  assert.equal(windows.pid, 4242);
  const posix = await captureProcessIdentity(4242, {
    platform: 'darwin', execFile: async (command, args, options) => {
      childProcess.execFile(command, args, options, () => {});
      return { stdout: 'Thu Jan 1 00:00:00 2026' };
    },
  });
  assert.equal(posix.startTimeKind, 'ps-lstart-utc');
  assert.equal(calls.length, 2);
});

test('test guard rejects unsafe Git operations, shells, environment and physical paths without launching Git', () => {
  const outside = path.dirname(process.env.DSH_TEST_ROOT);
  const externalConfig = path.join(outside, 'external-gitconfig');
  const options = gitOptions();
  const { childProcess, calls } = isolatedGuard();
  for (const [args, override] of [
    [['-c', `core.hooksPath=${outside}`, 'init', '-q', '.'], {}],
    [['fetch', 'https://example.invalid/repo'], {}],
    [['config', '--file', externalConfig, 'user.name', 'Test'], {}],
    [['config', 'core.hooksPath', outside], {}],
    [['config', 'commit.gpgsign', 'true'], {}],
    [['commit', '--allow-empty', '--no-verify', '-m', 'test'], {}],
    [['init', '-q', '.'], { shell: true }],
    [['init', '-q', '.'], { env: {} }],
    [['init', '-q', '.'], { env: undefined }],
    [['init', '-q', '.'], { env: { ...options.env, GIT_CONFIG_NOSYSTEM: undefined } }],
    [['init', '-q', '.'], { env: { ...options.env, GIT_CONFIG_GLOBAL: externalConfig } }],
    [['init', '-q', '.'], { cwd: outside }],
  ]) assert.throws(() => childProcess.execFileSync('git', args, { ...options, ...override }), /Unexpected child process/);
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS']) {
    assert.throws(() => childProcess.execFileSync('git', ['init', '-q', '.'], {
      ...options, env: { ...options.env, [key]: outside },
    }), /Unexpected child process/);
  }
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) {
    assert.throws(() => childProcess.execFileSync('git', ['init', '-q', '.'], {
      ...options, env: { ...options.env, [key]: outside },
    }), /Unexpected child process/);
  }
  assert.equal(calls.length, 0, 'unsafe Git calls never reach the mocked subprocess implementation');
  for (const key of ['cwd', 'GIT_CONFIG_GLOBAL']) {
    const target = path.join(process.env.DSH_TEST_ROOT, 'guard-alias');
    const physicalOptions = key === 'cwd' ? { ...options, cwd: target }
      : { ...options, env: { ...options.env, GIT_CONFIG_GLOBAL: target } };
    const physical = isolatedGuard(candidate => path.resolve(candidate) === path.resolve(target) ? outside : undefined);
    assert.throws(() => physical.childProcess.execFileSync('git', ['init', '-q', '.'], physicalOptions), /Unexpected child process/);
    assert.equal(physical.calls.length, 0, 'lexically isolated aliases cannot escape the physical root');
  }
});

test('test guard admits only the isolated Git fixture and hook-installation command shapes', () => {
  const { childProcess, calls } = isolatedGuard();
  const options = gitOptions();
  const commands = [
    ['init', '-q', '.'], ['config', 'user.name', 'Scanner Test'],
    ['config', 'user.email', 'scanner@example.invalid'], ['config', 'commit.gpgsign', 'false'],
    ['config', 'tag.gpgsign', 'false'], ['config', 'commit.cleanup', 'strip'],
    ['config', 'core.commentChar', ';'], ['config', 'core.commentString', '; '],
    ['commit', '--allow-empty', '-m', 'test: subject', '-m', '# body\nparagraph'],
    ['log', '-1', '--format=%B'], ['rev-parse', '--show-toplevel'],
    ['rev-parse', '--git-path', 'hooks'], ['rev-parse', '--absolute-git-dir'],
  ];
  for (const args of commands) childProcess.execFileSync('git', args, options);
  assert.equal(calls.length, commands.length);
});
