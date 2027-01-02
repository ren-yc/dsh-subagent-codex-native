'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class UnsafeStateDirectoryError extends Error {}

function fail(message) {
  throw new UnsafeStateDirectoryError(`codex-native-relay: untrusted stateDir: ${message}`);
}

function sameFile(left, right) {
  // Filesystem ids can exceed Number's exact integer range on Windows. All
  // callers retain BigInt stats so distinct files cannot round to the same id.
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const UNSUPPORTED_DIRECTORY_SYNC = new Set(['EISDIR', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EBADF', 'ENOSYS']);

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch (error) {
    // Some platforms (notably Windows) cannot fsync a directory handle even
    // though the atomic rename already protects against partial snapshot files.
    if (!UNSUPPORTED_DIRECTORY_SYNC.has(error?.code)) throw error;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Resolve even an absent leaf through its nearest existing ancestor. Writable
// aliases count as the same domain as their resolved filesystem location.
function resolveLocation(target) {
  let current = path.resolve(target);
  const suffix = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...suffix); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function workerWritableLocations(workspaceRoots, workerEnv, slashTmp) {
  const roots = workspaceRoots.length ? workspaceRoots : [process.cwd()];
  const locations = [...roots];
  for (const [key, value] of Object.entries(workerEnv)) {
    if (!/^(TMPDIR|TMP|TEMP)$/i.test(key) || typeof value !== 'string' || !value) continue;
    if (path.isAbsolute(value)) locations.push(value);
    else for (const root of roots) locations.push(path.resolve(root, value));
  }
  if (slashTmp) locations.push('/tmp');
  return [...new Set(locations.flatMap((location) => [path.resolve(location), resolveLocation(location)]))];
}

/** Host-owned snapshots must stay outside every path writable by a worker. */
class TrustedStateDirectory {
  constructor(stateDir, { workspaceRoots = [process.cwd()], workerEnv = process.env, slashTmp = process.platform !== 'win32' } = {}) {
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) fail('an absolute directory is required');
    this.root = path.resolve(stateDir);
    this.workspaceRoots = [...workspaceRoots];
    this.workerEnv = Object.freeze({ ...workerEnv });
    this.slashTmp = slashTmp;
    this.directories = new Map();
    this.pendingParentSyncs = new Set();
    this.files = new Map();
    this.assertLocation();
    this.ensureDirectory(this.root);
  }

  assertLocation() {
    const real = resolveLocation(this.root);
    const forbidden = workerWritableLocations(this.workspaceRoots, this.workerEnv, this.slashTmp);
    for (const location of forbidden) {
      if (inside(location, this.root) || inside(location, real) || inside(this.root, location) || inside(real, location)) {
        fail(`${this.root} overlaps worker-writable location ${location}`);
      }
    }
  }

  walk(directory, create) {
    const absolute = path.resolve(directory);
    if (!inside(this.root, absolute) && !inside(absolute, this.root)) fail(`unexpected directory ${absolute}`);
    const parsed = path.parse(absolute);
    const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
    let current = parsed.root;
    for (const part of ['', ...parts]) {
      if (part) current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current, { bigint: true }); } catch (error) {
        if (error.code !== 'ENOENT' || !create) throw error;
        // The parent was checked in the preceding iteration. Each component
        // is created separately and checked before it becomes an ancestor.
        this.assertKnownDirectories();
        fs.mkdirSync(current, { mode: 0o700 });
        this.pendingParentSyncs.add(current);
        stat = fs.lstatSync(current, { bigint: true });
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`directory ancestor is a link or is not a directory: ${current}`);
      const known = this.directories.get(current);
      if (known && !sameFile(known, stat)) fail(`directory was replaced: ${current}`);
      this.directories.set(current, stat);
      if (create && this.pendingParentSyncs.has(current)) {
        // Retain both the directory identity and pending sync on I/O failure
        // so a later write path verifies the existing directory before
        // retrying. Read-only checks must not surface that sync error.
        this.assertKnownDirectories();
        syncDirectory(path.dirname(current));
        this.pendingParentSyncs.delete(current);
      }
    }
    this.assertKnownDirectories();
    return absolute;
  }

  assertKnownDirectories() {
    for (const [directory, expected] of this.directories) {
      let actual;
      try { actual = fs.lstatSync(directory, { bigint: true }); } catch { fail(`directory disappeared: ${directory}`); }
      if (actual.isSymbolicLink() || !actual.isDirectory() || !sameFile(expected, actual)) fail(`directory was replaced or linked: ${directory}`);
    }
  }

  assertTrusted() {
    this.assertLocation();
    this.walk(this.root, false);
  }

  ensureDirectory(directory) {
    this.assertLocation();
    return this.walk(directory, true);
  }

  directoryExists(directory) {
    this.assertTrusted();
    try { fs.lstatSync(directory, { bigint: true }); } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    this.walk(directory, false);
    return true;
  }

  list(directory = this.root) {
    this.assertTrusted();
    this.walk(directory, false);
    const names = fs.readdirSync(directory);
    this.assertTrusted();
    return names;
  }

  assertFile(file, absentAllowed = false, replacementAllowed = false) {
    const absolute = path.resolve(file);
    if (!inside(this.root, absolute) || absolute === this.root) fail(`unexpected state file ${absolute}`);
    this.walk(path.dirname(absolute), false);
    let stat;
    try { stat = fs.lstatSync(absolute, { bigint: true }); } catch (error) {
      if (error.code === 'ENOENT' && this.files.has(absolute)) fail(`state file disappeared: ${absolute}`);
      if (absentAllowed && error.code === 'ENOENT') return undefined;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) fail(`state file must be a regular single-link file: ${absolute}`);
    const expected = this.files.get(absolute);
    if (!replacementAllowed && expected && !sameFile(expected, stat)) fail(`state file was replaced: ${absolute}`);
    return stat;
  }

  read(file) {
    this.assertTrusted();
    const expected = this.assertFile(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const actual = fs.fstatSync(fd, { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || !sameFile(expected, actual)) fail(`state file changed before read: ${file}`);
      const text = fs.readFileSync(fd, 'utf8');
      this.assertTrusted();
      if (!sameFile(actual, this.assertFile(file))) fail(`state file changed during read: ${file}`);
      this.files.set(path.resolve(file), actual);
      return text;
    } finally { fs.closeSync(fd); }
  }

  writeAtomic(file, text) {
    this.assertTrusted();
    this.assertFile(file, true);
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    let renamed = false;
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n) fail(`invalid new state file: ${temp}`);
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
      this.assertTrusted();
      if (!sameFile(opened, this.assertFile(temp))) fail(`new state file was replaced: ${temp}`);
      this.assertFile(file, true);
      fs.renameSync(temp, file);
      renamed = true;
      this.assertTrusted();
      if (!sameFile(opened, this.assertFile(file, false, true))) fail(`state file was replaced after rename: ${file}`);
      this.files.set(path.resolve(file), opened);
      syncDirectory(path.dirname(file));
      this.assertTrusted();
      if (!sameFile(opened, this.assertFile(file))) fail(`state file was replaced after directory sync: ${file}`);
    } finally {
      try { fs.closeSync(fd); } finally {
        if (!renamed) {
          try { fs.unlinkSync(temp); } catch {}
        }
      }
    }
  }
}

module.exports = { TrustedStateDirectory, UnsafeStateDirectoryError, workerWritableLocations };
