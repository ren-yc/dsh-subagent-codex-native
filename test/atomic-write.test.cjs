'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./helpers.cjs');
const { TrustedStateDirectory, UnsafeStateDirectoryError } = require('../relay/trusted-state-dir.cjs');

function setup() {
  const f = fixture();
  const stateDir = path.join(f.root, 'trusted-state');
  const directory = new TrustedStateDirectory(stateDir, {
    workspaceRoots: [f.cwd], workerEnv: f.workerEnv, slashTmp: false,
  });
  const file = path.join(stateDir, 'snapshot.json');
  return { stateDir, directory, file };
}

function withFsHooks(hooks, run) {
  const originals = {};
  for (const name of Object.keys(hooks)) {
    originals[name] = fs[name];
    fs[name] = hooks[name](originals[name]);
  }
  try {
    return run();
  } finally {
    for (const [name, original] of Object.entries(originals)) fs[name] = original;
  }
}

test('TrustedStateDirectory writeAtomic fsyncs the file before rename and the directory after', () => {
  const { stateDir, directory, file } = setup();
  const calls = [];
  let directoryFd;
  withFsHooks({
    openSync: (original) => function(p, flags, ...rest) {
      const fd = original.call(this, p, flags, ...rest);
      if (path.resolve(p) === stateDir) directoryFd = fd;
      return fd;
    },
    fsyncSync: (original) => function(fd) {
      calls.push(fd === directoryFd ? 'fsync-dir' : 'fsync-file');
      return original.call(this, fd);
    },
    renameSync: (original) => function(from, to) {
      calls.push('rename');
      return original.call(this, from, to);
    },
  }, () => directory.writeAtomic(file, 'payload'));
  assert.deepEqual(calls, ['fsync-file', 'rename', 'fsync-dir']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'payload');
});

test('TrustedStateDirectory syncs a new cancellation directory parent before its first atomic write succeeds', () => {
  const { stateDir, directory } = setup();
  const cancellations = path.join(stateDir, 'cancellations');
  const file = path.join(cancellations, 'snapshot.json');
  const calls = [];
  const directoryFds = new Map([[-1, stateDir], [-2, cancellations]]);
  let verified = false;
  withFsHooks({
    mkdirSync: (original) => function(p, ...rest) {
      const result = original.call(this, p, ...rest);
      calls.push('mkdir-cancellations');
      return result;
    },
    lstatSync: (original) => function(p, ...rest) {
      const stat = original.call(this, p, ...rest);
      if (path.resolve(p) === cancellations && !verified) {
        assert.equal(stat.isDirectory(), true);
        calls.push('verify-cancellations');
        verified = true;
      }
      return stat;
    },
    openSync: (original) => function(p, ...rest) {
      for (const [fd, target] of directoryFds) if (path.resolve(p) === target) return fd;
      return original.call(this, p, ...rest);
    },
    fsyncSync: (original) => function(fd) {
      if (directoryFds.has(fd)) {
        calls.push(fd === -1 ? 'fsync-state' : 'fsync-cancellations');
        return;
      }
      calls.push('fsync-file');
      return original.call(this, fd);
    },
    closeSync: (original) => function(fd) {
      if (!directoryFds.has(fd)) return original.call(this, fd);
    },
    renameSync: (original) => function(from, to) {
      calls.push('rename');
      return original.call(this, from, to);
    },
  }, () => {
    directory.ensureDirectory(cancellations);
    calls.push('directory-ready');
    directory.writeAtomic(file, 'cancelled input');
    calls.push('write-succeeded');
  });
  assert.deepEqual(calls, ['mkdir-cancellations', 'verify-cancellations', 'fsync-state',
    'directory-ready', 'fsync-file', 'rename', 'fsync-cancellations', 'write-succeeded']);
  assert.equal(directory.read(file), 'cancelled input');
});

test('TrustedStateDirectory retries a failed parent sync for an existing directory until it succeeds', () => {
  for (const operation of ['openSync', 'fsyncSync']) {
    const { stateDir, directory } = setup();
    const cancellations = path.join(stateDir, 'cancellations');
    const failure = Object.assign(new Error('parent disk failure'), { code: 'EIO' });
    let failing = true;
    let attempts = 0;
    let creations = 0;
    withFsHooks({
      mkdirSync: (original) => function(p, ...rest) {
        creations += 1;
        return original.call(this, p, ...rest);
      },
      openSync: (original) => function(p, ...rest) {
        if (path.resolve(p) !== stateDir) return original.call(this, p, ...rest);
        attempts += 1;
        if (operation === 'openSync' && failing) throw failure;
        return -1;
      },
      fsyncSync: (original) => function(fd) {
        if (fd !== -1) return original.call(this, fd);
        if (operation === 'fsyncSync' && failing) throw failure;
      },
      closeSync: (original) => function(fd) {
        if (fd !== -1) return original.call(this, fd);
      },
    }, () => {
      assert.throws(() => directory.ensureDirectory(cancellations), (error) => error === failure, operation);
      assert.equal(fs.lstatSync(cancellations).isDirectory(), true);
      assert.equal(attempts, 1, 'a failed parent sync is retained for a later write path');
      assert.equal(directory.directoryExists(cancellations), true, 'read-only checks must not surface a pending sync');
      assert.deepEqual(directory.list(cancellations), []);
      assert.equal(attempts, 1, 'read-only checks must not retry a pending parent sync');
      assert.throws(() => directory.ensureDirectory(cancellations), (error) => error === failure, operation);
      assert.equal(attempts, 2, 'an existing directory must retain its failed parent sync');
      failing = false;
      assert.equal(directory.ensureDirectory(cancellations), cancellations);
      assert.equal(attempts, 3);
      directory.ensureDirectory(cancellations);
      assert.equal(attempts, 3, 'a successful parent sync clears the pending work');
      assert.equal(creations, 1, 'retry must use the already-created directory');
    });
  }
});

test('TrustedStateDirectory rejects a replaced directory before retrying its pending parent sync', () => {
  const { stateDir, directory } = setup();
  const cancellations = path.join(stateDir, 'cancellations');
  const failure = Object.assign(new Error('parent disk failure'), { code: 'EIO' });
  let replaced = false;
  let attempts = 0;
  withFsHooks({
    lstatSync: (original) => function(p, ...rest) {
      const stat = original.call(this, p, ...rest);
      if (replaced && path.resolve(p) === cancellations) stat.ino += 1n;
      return stat;
    },
    openSync: (original) => function(p, ...rest) {
      if (path.resolve(p) !== stateDir) return original.call(this, p, ...rest);
      attempts += 1;
      throw failure;
    },
  }, () => {
    assert.throws(() => directory.ensureDirectory(cancellations), (error) => error === failure);
    replaced = true;
    assert.throws(() => directory.ensureDirectory(cancellations), UnsafeStateDirectoryError);
    assert.equal(attempts, 1, 'a failed sync must not discard the tracked directory identity');
  });
});

test('TrustedStateDirectory tolerates unsupported parent sync without retrying it', () => {
  const { stateDir, directory } = setup();
  const cancellations = path.join(stateDir, 'cancellations');
  let attempts = 0;
  withFsHooks({
    openSync: (original) => function(p, ...rest) {
      if (path.resolve(p) !== stateDir) return original.call(this, p, ...rest);
      attempts += 1;
      throw Object.assign(new Error('parent directory sync unsupported'), { code: 'EPERM' });
    },
  }, () => {
    assert.equal(directory.ensureDirectory(cancellations), cancellations);
    directory.ensureDirectory(cancellations);
    assert.equal(attempts, 1);
  });
});

test('TrustedStateDirectory tolerates unsupported directory sync but surfaces real I/O errors', () => {
  const { stateDir, directory, file } = setup();
  let directoryFd;
  withFsHooks({
    openSync: (original) => function(p, flags, ...rest) {
      const fd = original.call(this, p, flags, ...rest);
      if (path.resolve(p) === stateDir) directoryFd = fd;
      return fd;
    },
    fsyncSync: (original) => function(fd) {
      if (fd === directoryFd) throw Object.assign(new Error('directory sync unsupported'), { code: 'EPERM' });
      return original.call(this, fd);
    },
  }, () => directory.writeAtomic(file, 'first'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
  withFsHooks({
    openSync: (original) => function(p, flags, ...rest) {
      const fd = original.call(this, p, flags, ...rest);
      if (path.resolve(p) === stateDir) directoryFd = fd;
      return fd;
    },
    fsyncSync: (original) => function(fd) {
      if (fd === directoryFd) throw Object.assign(new Error('disk failure'), { code: 'EIO' });
      return original.call(this, fd);
    },
  }, () => assert.throws(() => directory.writeAtomic(file, 'second'),
    (error) => error.code === 'EIO'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'second');
  assert.equal(directory.read(file), 'second', 'a renamed file remains tracked after directory sync fails');
  directory.writeAtomic(file, 'third');
  assert.equal(directory.read(file), 'third', 'directory sync failure must not poison subsequent writes');
});

test('TrustedStateDirectory cleans its temporary file when file fsync fails', () => {
  const { stateDir, directory, file } = setup();
  directory.writeAtomic(file, 'previous');
  const calls = [];
  withFsHooks({
    fsyncSync: () => function() {
      calls.push('fsync');
      throw Object.assign(new Error('disk failure'), { code: 'EIO' });
    },
  }, () => assert.throws(() => directory.writeAtomic(file, 'replacement'),
    (error) => error.code === 'EIO'));
  assert.equal(calls.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(stateDir), ['snapshot.json']);
});
