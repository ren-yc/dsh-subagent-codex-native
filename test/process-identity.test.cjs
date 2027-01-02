'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./helpers.cjs');
const { RelayStateStore } = require('../relay/store.cjs');
const {
  captureProcessIdentity,
  inspectProcessIdentity,
  parseLinuxStat,
  validIdentity,
} = require('../relay/process-identity.cjs');

function linuxStat(startTime) {
  const fields = ['S', ...Array.from({ length: 19 }, (_, index) => String(index + 4))];
  fields[19] = String(startTime);
  return `42 (app server) name) ${fields.join(' ')} 0 0`;
}

function filetime(ms) {
  return String(116444736000000000n + BigInt(ms) * 10000n);
}

test('process identity parses Linux stat start time after the command name', () => {
  assert.equal(parseLinuxStat(linuxStat('987654')), '987654');
  assert.equal(parseLinuxStat('malformed'), null);
  assert.equal(parseLinuxStat('42 (x) S 1 2 3'), null);
});

test('process identity capture and liveness keep PID reuse and failures conservative', async () => {
  const read = () => linuxStat('987654');
  const captured = await captureProcessIdentity(42, { platform: 'linux', readFileSync: read });
  assert.deepEqual(captured, { pid: 42, platform: 'linux', startTime: '987654' });
  assert.equal(await captureProcessIdentity(42, {
    platform: 'linux', readFileSync() { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
  }), null);
  assert.equal(await captureProcessIdentity(42, {
    platform: 'linux', readFileSync() { return linuxStat('098765'); },
  }), null);
  const base = { pid: 42, platform: 'linux', startTime: '987654' };
  const inspect = (options) => inspectProcessIdentity(base, { platform: 'linux', ...options });
  assert.equal(await inspect({ processExists: () => true, readFileSync: read }), 'alive');
  assert.equal(await inspect({ processExists: () => true, readFileSync: () => linuxStat('111') }), 'gone');
  assert.equal(await inspect({ processExists: () => false }), 'gone');
  assert.equal(await inspect({ processExists: () => null }), 'unknown');
  assert.equal(await inspect({
    processExists: () => true,
    readFileSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  }), 'unknown');
  assert.equal(await inspect({
    processExists: () => true,
    readFileSync() { throw Object.assign(new Error('missing proc mount'), { code: 'ENOENT' }); },
  }), 'unknown');
  assert.equal(await inspectProcessIdentity(base, { platform: 'win32', processExists: () => true }), 'unknown');
  assert.equal(await inspectProcessIdentity({ pid: 0, platform: 'linux', startTime: '1' }), 'unknown');
  assert.equal(await captureProcessIdentity(42, { platform: 'bogus',
    execFile: async () => { throw new Error('unsupported platforms must not launch a probe'); } }), null);
});

test('process identity captures and compares Windows process creation FILETIME exactly', async () => {
  const token = filetime(1798886400000);
  let windowsCall;
  const execFile = async (command, args, options) => {
    windowsCall = { command, args, options };
    return { stdout: token + '\r\n' };
  };
  const windows = await captureProcessIdentity(5151, {
    platform: 'win32', powershellPath: 'powershell.exe', execFile,
  });
  assert.deepEqual(windows, { pid: 5151, platform: 'win32', startTime: token });
  assert.equal(windowsCall.command, 'powershell.exe');
  assert.equal(windowsCall.options.timeout, 15000);
  assert.ok(windowsCall.args.includes('-NoProfile'));
  assert.ok(windowsCall.args.includes('-NonInteractive'));
  assert.match(windowsCall.args.at(-1), /StartTime\.ToFileTimeUtc/);
  assert.match(windowsCall.args.at(-1), /NoProcessFoundForGivenId/);
  for (const output of ['MISSING', 'ERROR', '0', 'invalid', '9999999999999999999999']) {
    assert.equal(await captureProcessIdentity(5151, {
      platform: 'win32', powershellPath: 'powershell.exe', execFile: async () => ({ stdout: output }),
    }), null, output);
  }
  assert.equal(await captureProcessIdentity(5151, {
    platform: 'win32', powershellPath: 'powershell.exe',
    execFile: async () => { throw new Error('probe failed'); },
  }), null);

  let output = token;
  const options = {
    platform: 'win32', powershellPath: 'powershell.exe', processExists: () => true,
    execFile: async () => ({ stdout: output + '\r\n' }),
  };
  assert.equal(await inspectProcessIdentity(windows, options), 'alive');
  output = filetime(1798886400001);
  assert.equal(await inspectProcessIdentity(windows, options), 'gone', 'exact token detects PID reuse');
  output = filetime(1798886399999);
  assert.equal(await inspectProcessIdentity(windows, options), 'gone', 'earlier creation is also a different process');
  for (const value of ['ERROR', 'invalid', '0', '9999999999999999999999']) {
    output = value;
    assert.equal(await inspectProcessIdentity(windows, options), 'unknown', 'invalid Windows probe ' + value);
  }
  output = 'MISSING';
  assert.equal(await inspectProcessIdentity(windows, options), 'gone');
  assert.equal(await inspectProcessIdentity(windows, { ...options, processExists: () => false }), 'gone');
  assert.equal(await inspectProcessIdentity(windows, { ...options, processExists: () => null }), 'unknown');
  assert.equal(await inspectProcessIdentity(windows, {
    ...options, execFile: async () => { throw new Error('probe failed'); },
  }), 'unknown');
  assert.equal(await inspectProcessIdentity({ ...windows, startTime: 'malformed' }, options), 'unknown');
});

test('Windows process identity retries a timed-out probe once and uses only the completed result', async () => {
  const token = filetime(1798886400000);
  const identity = { pid: 5151, platform: 'win32', startTime: token };
  for (const timeoutMs of [undefined, 37]) {
    for (const output of [token, filetime(1798886400001), 'MISSING', 'ERROR', '']) {
      for (const inspect of [false, true]) {
        let calls = 0;
        const options = {
          platform: 'win32', timeoutMs, processExists: () => true,
          execFile: async (_command, _args, probeOptions) => {
            assert.equal(probeOptions.timeout, timeoutMs ?? 15000);
            if (++calls === 1) {
              throw Object.assign(new Error('probe timed out'), {
                killed: true, signal: 'SIGTERM', code: null, stdout: token, stderr: 'incomplete',
              });
            }
            // The guard's execFile wrapper has no custom promisifier, so its
            // successful result is a string rather than a stdout/stderr object.
            return output;
          },
        };
        if (inspect) {
          const expected = output === token ? 'alive'
            : output === 'MISSING' || output === filetime(1798886400001) ? 'gone' : 'unknown';
          assert.equal(await inspectProcessIdentity(identity, options), expected);
        } else {
          const expected = /^\d+$/.test(output) ? { ...identity, startTime: output } : null;
          assert.deepEqual(await captureProcessIdentity(identity.pid, options), expected);
        }
        assert.equal(calls, 2, 'only one retry after timeout');
      }
    }
  }
});

test('Windows process identity fails closed after bounded timeouts or a failed command with partial stdout', async () => {
  const identity = { pid: 5151, platform: 'win32', startTime: filetime(1798886400000) };
  for (const [failure, expectedCalls] of [
    [{ killed: true, signal: 'SIGTERM', code: null }, 2],
    [{ killed: false, signal: 'SIGTERM', code: null }, 1],
    [{ code: 'ENOENT' }, 1],
    [{ code: 'EACCES' }, 1],
    [{ code: 1 }, 1],
    [{ killed: true, signal: 'SIGTERM', code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 1],
  ]) {
    for (const inspect of [false, true]) {
      let calls = 0;
      const options = {
        platform: 'win32', processExists: () => true,
        execFile: async () => {
          calls += 1;
          throw Object.assign(new Error('probe failed'), { stdout: identity.startTime, stderr: 'failure', ...failure });
        },
      };
      if (inspect) assert.equal(await inspectProcessIdentity(identity, options), 'unknown');
      else assert.equal(await captureProcessIdentity(identity.pid, options), null);
      assert.equal(calls, expectedCalls, 'permanent failures are not retried and timeouts stop after two attempts');
    }
  }
});

test('process identity captures macOS ps start time in UTC and stays conservative for legacy tokens', async () => {
  let macCall;
  const captureOptions = {
    platform: 'darwin',
    execFile: async (command, args, options) => {
      macCall = { command, args, options };
      return { stdout: 'Sat Jan  2 08:00:00 2027\n' };
    },
  };
  const mac = await captureProcessIdentity(6161, captureOptions);
  assert.deepEqual(mac, {
    pid: 6161, platform: 'darwin', startTime: 'Sat Jan 2 08:00:00 2027', startTimeKind: 'ps-lstart-utc',
  });
  assert.equal(macCall.command, 'ps');
  assert.equal(macCall.options.timeout, 4000);
  assert.ok(macCall.args.includes('lstart='));
  assert.equal(macCall.options.env.LC_ALL, 'C');
  assert.equal(macCall.options.env.TZ, 'UTC');
  const probe = (token) => ({
    platform: 'darwin', processExists: () => true,
    execFile: async (_command, _args, options) => {
      assert.equal(options.env.LC_ALL, 'C');
      assert.equal(options.env.TZ, 'UTC');
      return { stdout: token };
    },
  });
  assert.equal(await inspectProcessIdentity(mac, probe('Sat Jan 2 08:00:00 2027')), 'alive');
  assert.equal(await inspectProcessIdentity(mac, probe('Sat Jan 2 09:00:00 2027')), 'gone');
  const legacyMac = { pid: 6161, platform: 'darwin', startTime: 'Sat Jan 2 08:00:00 2027' };
  assert.equal(await inspectProcessIdentity(legacyMac, probe('Sat Jan 2 08:00:00 2027')), 'alive');
  assert.equal(await inspectProcessIdentity(legacyMac, probe('Sat Jan 2 09:00:00 2027')), 'unknown',
    'a timezone-changed legacy ps token must not prove PID reuse');
  const options = { platform: 'darwin', processExists: () => true };
  for (const code of [1, 'EACCES']) {
    assert.equal(await inspectProcessIdentity(mac, { ...options,
      execFile: async () => { throw Object.assign(new Error('ps probe failed'), { code }); } }), 'unknown');
  }
  for (const token of ['', 'malformed', 'Sat Feb 31 08:00:00 2027', 'Sun Jan 2 08:00:00 2027']) {
    assert.equal(await inspectProcessIdentity(mac, { ...options, execFile: async () => ({ stdout: token }) }), 'unknown');
  }
  assert.equal(await inspectProcessIdentity(mac, { ...options, processExists: () => false }), 'gone');
  assert.equal(await inspectProcessIdentity(mac, { ...options, processExists: () => null }), 'unknown');
});

test('process identity snapshot validation rejects malformed identities', () => {
  const f = fixture();
  const snapshot = { schemaVersion: 2, relayAbiVersion: 1, sessionId: 'identity-child',
    durableBound: true, threadId: 'bound-thread', phase: 'uncertain', revision: 1, turnSeq: 0,
    turnsOnThread: 0, processedCount: 1, processedIds: ['input'], cancelledInputIds: [],
    interruptPending: false, policyStopPending: false, updatedAt: new Date().toISOString(),
    inflightOp: { kind: 'start', clientId: 'pending-client', text: 'instruction', messageIds: ['input'], startedAt: 0 } };
  const windowsToken = String(116444736000000000n + 864000000000n);
  const validIdentities = [
    { pid: 42, platform: 'linux', startTime: '86400' },
    { pid: 42, platform: 'win32', startTime: windowsToken },
    { pid: 42, platform: 'darwin', startTime: 'Fri Jan 2 00:00:00 1970' },
    { pid: 42, platform: 'darwin', startTime: 'Fri Jan 2 00:00:00 1970', startTimeKind: 'ps-lstart-utc' },
  ];
  const invalidIdentities = [
    null, [], {},
    { pid: 0, platform: 'linux', startTime: '86400' },
    { pid: 1.5, platform: 'linux', startTime: '86400' },
    { pid: '42', platform: 'linux', startTime: '86400' },
    { pid: 42, platform: '', startTime: '86400' },
    { pid: 42, platform: 'bogus', startTime: '86400' },
    { pid: 42, platform: 'linux', startTime: '' },
    { pid: 42, platform: 'linux', startTime: '098765' },
    { pid: 42, platform: 'linux', startTime: '86400', startTimeKind: 'ps-lstart-utc' },
    { pid: 42, platform: 'win32', startTime: '0' },
    { pid: 42, platform: 'win32', startTime: '9999999999999999999999' },
    { pid: 42, platform: 'win32', startTime: windowsToken, startTimeKind: 'host-observed' },
    { pid: 42, platform: 'win32', startTime: windowsToken, startTimeKind: 'ps-lstart-utc' },
    { pid: 42, platform: 'darwin', startTime: 'Sat Feb 31 08:00:00 2027' },
    { pid: 42, platform: 'darwin', startTime: 'Sun Jan 2 08:00:00 2027' },
    { pid: 42, platform: 'darwin', startTime: 'Fri Jan 2 00:00:00 1970', startTimeKind: 'host-observed' },
  ];
  const check = (identity, expectedCorrupt, index) => {
    assert.equal(validIdentity(identity), !expectedCorrupt);
    const stateDir = path.join(f.root, 'identity-' + index);
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'identity-child.json'), JSON.stringify({ ...snapshot,
      inflightOp: { ...snapshot.inflightOp, serverProcess: identity } }));
    const store = new RelayStateStore({ stateDir, workspaceRoots: [f.cwd], workerEnv: f.workerEnv });
    assert.equal(store.corruptFiles.has('identity-child.json'), expectedCorrupt, 'identity case ' + index);
    assert.equal(store.snapshots.size, expectedCorrupt ? 0 : 1, 'identity case ' + index);
  };
  let index = 0;
  for (const identity of validIdentities) check(identity, false, index++);
  for (const identity of invalidIdentities) {
    assert.equal(validIdentity(identity), false, JSON.stringify(identity));
    check(identity, true, index++);
  }
});

test('process identity round-trips through the real OS process table', async () => {
  const captured = await captureProcessIdentity(process.pid);
  assert.ok(captured, 'capture the current test process');
  assert.equal(captured.pid, process.pid);
  assert.ok(captured.startTime);
  assert.equal(validIdentity(captured), true);
  assert.equal(await inspectProcessIdentity(captured), 'alive');
  let changed;
  if (captured.platform === 'linux') changed = String(BigInt(captured.startTime) + 1n);
  else if (captured.platform === 'win32') changed = String(BigInt(captured.startTime) + 10000n);
  else changed = captured.startTime.replace(/\d{2}:\d{2}:\d{2}/,
    (time) => (time.startsWith('00:') ? '01' : '00') + time.slice(2));
  assert.notEqual(changed, captured.startTime);
  assert.equal(await inspectProcessIdentity({ ...captured, startTime: changed }), 'gone');
});
