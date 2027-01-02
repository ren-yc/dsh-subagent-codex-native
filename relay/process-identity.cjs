'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 4000;
const WINDOWS_TIMEOUT_MS = 15000;
const FILETIME_UNIX_EPOCH = 116444736000000000n;
const FILETIME_MAX = 2650467743999999999n;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const VALID_PLATFORMS = new Set(['linux', 'win32', 'darwin', 'freebsd', 'openbsd', 'netbsd']);

function validStartToken(platform, token) {
  if (typeof token !== 'string') return false;
  if (platform === 'linux') return /^(?:0|[1-9]\d*)$/.test(token);
  if (platform === 'win32') {
    return /^[1-9]\d*$/.test(token) && BigInt(token) >= FILETIME_UNIX_EPOCH && BigInt(token) <= FILETIME_MAX;
  }
  const match = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) (\d{4})$/.exec(token);
  if (!match) return false;
  const month = MONTHS.indexOf(match[2]);
  const day = Number(match[3]);
  const year = Number(match[7]);
  const date = new Date(Date.UTC(year, month, day, Number(match[4]), Number(match[5]), Number(match[6])));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    && WEEKDAYS[date.getUTCDay()] === match[1];
}

function parseLinuxStat(text) {
  if (typeof text !== 'string') return null;
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const fields = text.slice(end + 2).trim().split(/\s+/);
  const startTime = fields[19];
  return validStartToken('linux', startTime) ? startTime : null;
}

function validIdentity(identity) {
  if (!(identity && typeof identity === 'object' && !Array.isArray(identity)
    && Number.isSafeInteger(identity.pid) && identity.pid > 0
    && typeof identity.platform === 'string' && VALID_PLATFORMS.has(identity.platform)
    && typeof identity.startTime === 'string' && identity.startTime.trim())) return false;
  // New POSIX identities record that ps lstart was captured and compared in
  // UTC. Older unqualified ps tokens remain valid but cannot prove PID reuse.
  if (identity.startTimeKind !== undefined) {
    if (identity.startTimeKind !== 'ps-lstart-utc') return false;
    if (identity.platform === 'win32' || identity.platform === 'linux') return false;
  }
  return validStartToken(identity.platform, identity.startTime);
}

function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

async function probeStartTime(pid, options) {
  const platform = options.platform || process.platform;
  const timeout = options.timeoutMs ?? (platform === 'win32' ? WINDOWS_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (platform === 'linux') {
    const read = options.readFileSync || fs.readFileSync;
    try {
      const token = parseLinuxStat(read(`/proc/${pid}/stat`, 'utf8'));
      return token ? { status: 'ok', token } : { status: 'error' };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return { status: 'missing' };
      return { status: 'error' };
    }
  }
  const run = options.execFile || execFileAsync;
  if (platform === 'win32') {
    const powershell = options.powershellPath
      || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*') { 'MISSING' } else { 'ERROR' }; exit }; try { [string]$p.StartTime.ToFileTimeUtc() } catch { 'ERROR' }`;
    // Cold PowerShell startup can exceed the POSIX probe budget on busy hosts.
    // Retry one timeout, but never trust partial stdout from a failed command.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const out = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8', timeout, windowsHide: true,
        });
        const value = String(typeof out === 'string' ? out : out?.stdout || '').trim();
        if (value === 'MISSING') return { status: 'missing' };
        return validStartToken(platform, value) ? { status: 'ok', token: value } : { status: 'error' };
      } catch (error) {
        const timedOut = error?.killed === true && error?.signal === 'SIGTERM' && error?.code == null;
        if (!timedOut) return { status: 'error' };
      }
    }
    return { status: 'error' };
  }
  try {
    const out = await run('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const value = String(typeof out === 'string' ? out : out?.stdout || '').trim().replace(/\s+/g, ' ');
    return validStartToken(platform, value) ? { status: 'ok', token: value } : { status: 'error' };
  } catch {
    // ps uses exit 1 for both missing PIDs and failed permission/sysctl probes.
    // Only the independent PID existence check can establish disappearance.
    return { status: 'error' };
  }
}

/**
 * Capture a durable exact OS start identity before submission: Linux /proc
 * start ticks, macOS/BSD ps lstart normalized to UTC, or Windows process
 * creation FILETIME. Returning null means the identity could not be proven, so
 * callers must not send a submission that relies on it for crash reconciliation.
 */
async function captureProcessIdentity(pid, options = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const platform = options.platform || process.platform;
  if (!VALID_PLATFORMS.has(platform)) return null;
  const probe = await probeStartTime(pid, { ...options, platform });
  if (probe.status !== 'ok') return null;
  const identity = { pid, platform, startTime: probe.token };
  if (platform !== 'linux' && platform !== 'win32') identity.startTimeKind = 'ps-lstart-utc';
  return validIdentity(identity) ? identity : null;
}

/**
 * Compare a persisted app-server identity with the current OS process table:
 * 'alive' (matching OS token), 'gone' (missing or reused PID),
 * or 'unknown' (probe unavailable or failed, so callers must stay conservative).
 */
async function inspectProcessIdentity(identity, options = {}) {
  if (!validIdentity(identity)) return 'unknown';
  const platform = options.platform || process.platform;
  if (identity.platform !== platform) return 'unknown';
  const exists = (options.processExists || pidExists)(identity.pid);
  if (exists === false) return 'gone';
  if (exists !== true) return 'unknown';
  const probe = await probeStartTime(identity.pid, { ...options, platform });
  if (probe.status === 'missing') {
    // Windows distinguishes a missing PID from other Get-Process failures.
    // An inaccessible/missing /proc mount is not evidence of process exit.
    return platform === 'win32' || (options.processExists || pidExists)(identity.pid) === false ? 'gone' : 'unknown';
  }
  if (probe.status !== 'ok') return 'unknown';
  if (probe.token === identity.startTime) return 'alive';
  // Exact OS tokens and UTC-normalized ps tokens prove PID reuse on mismatch.
  // Legacy unqualified ps strings may reflect a timezone change, not reuse.
  if (platform === 'linux' || platform === 'win32' || identity.startTimeKind === 'ps-lstart-utc') return 'gone';
  return 'unknown';
}

module.exports = {
  captureProcessIdentity,
  inspectProcessIdentity,
  parseLinuxStat,
  pidExists,
  validIdentity,
};
