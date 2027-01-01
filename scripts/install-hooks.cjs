#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function installHooks(cwd, gitRunner = runGit) {
  const root = gitRunner(cwd, ['rev-parse', '--show-toplevel']);
  const hookDir = resolveHookDir(root, gitRunner(root, ['rev-parse', '--git-path', 'hooks']));
  const written = writeHooks(hookDir);
  return { root, hookDir, written };
}

/**
 * Resolve the hook directory from `git rev-parse --git-path hooks` output.
 * Git prints paths relative to its own working directory, so callers must run
 * git at `root` and resolve relative results against `root`.
 */
function resolveHookDir(root, gitPathOutput) {
  const value = String(gitPathOutput || '').trim();
  if (!value) throw new Error('git rev-parse --git-path hooks returned an empty path');
  return path.resolve(root, value);
}

function hookBodies() {
  return {
    'pre-commit': [
      '#!/bin/sh',
      '# Repository pre-commit gate: forbidden references and whitespace.',
      'set -u',
      'root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "pre-commit: not inside a git worktree" >&2; exit 1; }',
      'cd "$root" || exit 1',
      'if ! command -v node >/dev/null 2>&1; then',
      '  echo "pre-commit: node not found; commit blocked" >&2',
      '  exit 1',
      'fi',
      'status=0',
      'node scripts/forbidden-refs.cjs || status=1',
      'git diff --check || status=1',
      'git diff --cached --check || status=1',
      'exit $status',
      '',
    ].join('\n'),
    'commit-msg': [
      '#!/bin/sh',
      '# Repository commit-msg gate: forbidden references in the commit message.',
      'set -u',
      'root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "commit-msg: not inside a git worktree" >&2; exit 1; }',
      'cd "$root" || exit 1',
      'if ! command -v node >/dev/null 2>&1; then',
      '  echo "commit-msg: node not found; commit blocked" >&2',
      '  exit 1',
      'fi',
      'exec node scripts/forbidden-refs.cjs --message-file "$1"',
      '',
    ].join('\n'),
  };
}

function writeHooks(hookDir) {
  fs.mkdirSync(hookDir, { recursive: true });
  const bodies = hookBodies();
  const written = [];
  for (const name of Object.keys(bodies)) {
    const file = path.join(hookDir, name);
    fs.writeFileSync(file, bodies[name], { encoding: 'utf8', mode: 0o755 });
    try { fs.chmodSync(file, 0o755); } catch {}
    written.push(file);
  }
  return written;
}

function main(argv = process.argv.slice(2)) {
  const cwd = argv[0] ? path.resolve(argv[0]) : process.cwd();
  const { written } = installHooks(cwd);
  for (const file of written) process.stdout.write(`Installed hook: ${file}\n`);
  return 0;
}

module.exports = { resolveHookDir, hookBodies, writeHooks, installHooks, main };

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`install-hooks: ${String(err && err.message || err)}\n`);
    process.exitCode = 1;
  }
}
