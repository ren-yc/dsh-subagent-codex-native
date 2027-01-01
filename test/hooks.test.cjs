'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveHookDir, hookBodies, writeHooks, installHooks } = require('../scripts/install-hooks.cjs');
const forbiddenRefs = require('../scripts/forbidden-refs.cjs');

const root = path.resolve(__dirname, '..');
const tempRoot = process.env.DSH_TEST_ROOT || root;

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
      throw new Error(`unexpected git args ${args.join(' ')}`);
    };
    const result = installHooks(sub, fakeGit);
    assert.equal(result.root, base);
    assert.equal(result.hookDir, hooksDir);
    assert.equal(calls[1].cwd, base, 'git rev-parse --git-path must run at repo root');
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
    fs.writeFileSync(badMsg, 'feat: add ' + ['M', '0'].join('') + '\n', 'utf8');
    assert.equal(forbiddenRefs.main(['--message-file', badMsg]), 1);
    fs.writeFileSync(badMsg, 'feat: 支持 relay 适配器\n', 'utf8');
    assert.equal(forbiddenRefs.main(['--message-file', badMsg]), 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
