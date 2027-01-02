'use strict';
require('./guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveHookDir, isSharedHookDir, hookBodies, hookPath, writeHooks, installHooks, main } = require('../scripts/install-hooks.cjs');
const forbiddenRefs = require('../scripts/forbidden-refs.cjs');

const tempRoot = process.env.DSH_TEST_ROOT;

test('install-hooks resolves relative git hook paths against repository root', () => {
  assert.equal(
    resolveHookDir('E:/repo', '../.git/hooks'),
    path.resolve('E:/repo', '../.git/hooks'),
  );
  assert.equal(
    resolveHookDir('E:/repo', '.git/hooks'),
    path.resolve('E:/repo', '.git/hooks'),
  );
  assert.equal(
    resolveHookDir('E:/repo', '/absolute/hooks'),
    path.resolve('E:/', '/absolute/hooks'),
  );
  assert.throws(() => resolveHookDir('E:/repo', ''), /empty path/);
});

test('install-hooks works from a subdirectory and writes resolvable hooks', () => {
  const base = path.join(tempRoot, `hook-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const sub = path.join(base, 'scripts');
  const hooksDir = path.join(base, 'custom-hooks');
  try {
    fs.mkdirSync(sub, { recursive: true });
    const calls = [];
    const fakeGit = (cwd, args) => {
      calls.push({ cwd, args });
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return base;
      if (args[0] === 'rev-parse' && args[1] === '--git-path') return 'custom-hooks';
      if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return path.resolve(base, '..', 'main-git-dir');
      throw new Error(`unexpected git args ${args.join(' ')}`);
    };
    const warnings = [];
    const result = installHooks(sub, fakeGit, { warn: text => warnings.push(text) });
    assert.equal(result.root, base);
    assert.equal(result.hookDir, hooksDir);
    assert.equal(calls[1].cwd, base, 'git rev-parse --git-path must run at repo root');
    assert.equal(calls[2].cwd, base, 'git rev-parse --absolute-git-dir must run at repo root');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /outside Git directory.*shared/);
    assert.deepEqual(result.warnings, warnings);
    assert.ok(fs.existsSync(path.join(hooksDir, 'pre-commit')));
    const commitMsgHook = path.join(hooksDir, 'commit-msg');
    assert.ok(fs.existsSync(commitMsgHook));
    const bodies = hookBodies();
    assert.ok(bodies['pre-commit'].includes('git diff --cached --check'));
    for (const file of [commitMsgHook, path.join(hooksDir, 'pre-commit')]) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(!content.includes('\r'), 'hook must use LF');
      assert.ok(content.includes('scripts/forbidden-refs.cjs'));
    }
    const badMsg = path.join(base, 'msg.txt');
    fs.writeFileSync(badMsg, 'feat: add adapter\n# ' + ['M', '0'].join('') + '\n', 'utf8');
    assert.equal(forbiddenRefs.main(['--message-file', badMsg]), 1);
    fs.writeFileSync(badMsg, 'feat: 支持 relay 适配器\n', 'utf8');
    assert.equal(forbiddenRefs.main(['--message-file', badMsg]), 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('install-hooks refuses foreign hooks before changing either hook', () => {
  for (const foreignName of ['pre-commit', 'commit-msg']) {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'foreign-hooks-'));
    const bodies = hookBodies();
    const foreign = '#!/bin/sh\necho custom-hook\n';
    for (const name of Object.keys(bodies)) fs.writeFileSync(path.join(dir, name), name === foreignName ? foreign : bodies[name]);
    assert.throws(() => writeHooks(dir), /refusing to overwrite foreign hook:.*--force/);
    for (const name of Object.keys(bodies)) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), name === foreignName ? foreign : bodies[name]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['commit-msg', 'pre-commit']);
  }
});

test('install-hooks upgrades legacy and marked hooks without force or backups', () => {
  for (const legacy of [false, true]) {
    const dir = fs.mkdtempSync(path.join(tempRoot, 'owned-hooks-'));
    for (const [name, body] of Object.entries(hookBodies({ legacy }))) fs.writeFileSync(path.join(dir, name), body);
    if (!legacy) fs.appendFileSync(path.join(dir, 'pre-commit'), '# Previous managed version\n');
    const backups = [];
    const written = writeHooks(dir, { backups });
    assert.equal(written.length, 2);
    assert.deepEqual(backups, []);
    for (const [name, body] of Object.entries(hookBodies())) {
      assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), body);
      assert.match(body, /# Managed by dsh-subagent-codex-native install-hooks/);
    }
  }
});

test('install-hooks force preserves each previous hook in a unique backup', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'forced-hooks-'));
  const dir = path.join(root, '.git', 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  const previous = Buffer.from('#!/bin/sh\necho foreign hook\r\n');
  fs.writeFileSync(path.join(dir, 'pre-commit'), previous);
  const fakeGit = (cwd, args) => {
    if (args[1] === '--show-toplevel') return root;
    if (args[1] === '--git-path') return '.git/hooks';
    if (args[1] === '--absolute-git-dir') return path.join(root, '.git');
    throw new Error('unexpected Git call');
  };
  const { backups } = installHooks(root, fakeGit, { force: true });
  assert.equal(backups.length, 1);
  assert.equal(backups[0].file, path.join(dir, 'pre-commit'));
  assert.ok(path.isAbsolute(backups[0].backup));
  assert.deepEqual(fs.readFileSync(backups[0].backup), previous);
  assert.equal(fs.readFileSync(backups[0].file, 'utf8'), hookBodies()['pre-commit']);
  writeHooks(dir, { force: true, backups });
  assert.equal(backups.length, 3);
  assert.equal(new Set(backups.map(item => item.backup)).size, 3);
  assert.deepEqual(fs.readFileSync(backups[0].backup), previous);
});

test('install-hooks warns only when hooks lie outside the resolved Git directory', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'hook-location-'));
  const gitDir = path.join(root, '.git');
  const warnings = [];
  const fakeGit = (cwd, args) => {
    if (args[1] === '--show-toplevel') return root;
    if (args[1] === '--git-path') return '.git/hooks';
    if (args[1] === '--absolute-git-dir') return gitDir;
    throw new Error('unexpected Git call');
  };
  const result = installHooks(root, fakeGit, { warn: text => warnings.push(text) });
  assert.deepEqual(warnings, []);
  assert.equal(result.gitDir, gitDir);
  assert.ok(result.written.every(file => path.isAbsolute(file)));
});

test('install-hooks warns when an internal hook path resolves to a shared destination', t => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'linked-hook-location-'));
  const gitDir = path.join(root, '.git');
  const hookDir = path.join(gitDir, 'hooks');
  const shared = path.join(root, 'shared-hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  fs.mkdirSync(shared);
  const realpath = fs.realpathSync;
  const linkedRealpath = directory => directory === hookDir ? realpath(shared) : realpath(directory);
  linkedRealpath.native = realpath.native;
  t.mock.method(fs, 'realpathSync', linkedRealpath);
  const fakeGit = (cwd, args) => {
    if (args[1] === '--show-toplevel') return root;
    if (args[1] === '--git-path') return '.git/hooks';
    if (args[1] === '--absolute-git-dir') return gitDir;
    throw new Error('unexpected Git call');
  };
  const warnings = [];
  const result = installHooks(root, fakeGit, { warn: text => warnings.push(text) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /outside Git directory.*shared/);
  assert.deepEqual(result.warnings, warnings);
  assert.equal(result.written.length, 2);
});

test('install-hooks compares physical hook destinations through links and missing directories', () => {
  const root = path.join(tempRoot, 'virtual-hook-location');
  const gitDir = path.join(root, '.git');
  const physicalGit = path.join(root, 'actual-git');
  const shared = path.join(root, 'shared-hooks');
  const hookDir = path.join(gitDir, 'hooks');
  const calls = [];
  const locations = new Map([[gitDir, physicalGit], [hookDir, shared]]);
  const fileSystem = {
    realpathSync(directory) {
      calls.push(directory);
      if (locations.has(directory)) return locations.get(directory);
      throw Object.assign(new Error('missing directory'), { code: 'ENOENT' });
    },
  };
  assert.equal(isSharedHookDir(gitDir, hookDir, fileSystem), true, 'a linked hooks directory can escape its Git directory');
  assert.deepEqual(calls, [gitDir, hookDir]);
  assert.equal(isSharedHookDir(gitDir, path.join(hookDir, 'new', 'nested'), fileSystem), true);
  assert.equal(isSharedHookDir(gitDir, path.join(root, 'actual-git-other'), {}), true, 'a sibling with the same prefix is outside');
  locations.delete(hookDir);
  assert.equal(isSharedHookDir(gitDir, hookDir, fileSystem), false, 'missing hooks inherit the linked Git directory');
  assert.equal(isSharedHookDir(gitDir, path.join(hookDir, 'nested'), fileSystem), false);
  locations.set(hookDir, path.join(physicalGit, 'hooks'));
  assert.equal(isSharedHookDir(gitDir, hookDir, fileSystem), false, 'both paths may be redirected to the same Git directory');
  locations.set(shared, path.join(physicalGit, 'hooks'));
  assert.equal(isSharedHookDir(gitDir, shared, fileSystem), false, 'an external lexical path can resolve inside Git');
  assert.equal(isSharedHookDir(gitDir, gitDir, fileSystem), false);
});

test('install-hooks falls back when realpath is unavailable and propagates other failures', () => {
  const gitDir = path.join(tempRoot, 'fallback-git');
  const hookDir = path.join(gitDir, 'hooks');
  for (const fileSystem of [{}, ...['ENOSYS', 'ENOTSUP', 'ENOENT'].map(code => ({
    realpathSync() { throw Object.assign(new Error('unavailable'), { code }); },
  }))]) {
    assert.equal(isSharedHookDir(gitDir, hookDir, fileSystem), false);
    assert.equal(isSharedHookDir(gitDir, path.join(tempRoot, 'shared-hooks'), fileSystem), true);
  }
  for (const code of ['EACCES', 'ELOOP', 'ENOTDIR']) {
    assert.throws(() => isSharedHookDir(gitDir, hookDir, {
      realpathSync() { throw Object.assign(new Error('cannot resolve directory'), { code }); },
    }), { code });
  }
});

test('install-hooks validates hook names and CLI arguments', () => {
  const dir = path.join(tempRoot, 'hooks');
  for (const name of ['../foreign', 'post-commit', '/pre-commit', '']) {
    assert.throws(() => hookPath(dir, name), /unsupported hook name/);
  }
  assert.equal(hookPath(dir, 'pre-commit'), path.resolve(dir, 'pre-commit'));
  assert.equal(main(['--help']), 0);
  assert.throws(() => main(['--unknown']), /unexpected argument/);
  assert.throws(() => main(['first', 'second']), /unexpected argument/);
});
