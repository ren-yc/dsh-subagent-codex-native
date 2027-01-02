'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./helpers.cjs');
const { TrustedStateDirectory } = require('../relay/trusted-state-dir.cjs');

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
