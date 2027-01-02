#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const HOOK_NAMES = Object.freeze(['pre-commit', 'commit-msg']);
const OWNER_MARKER = '# Managed by dsh-subagent-codex-native install-hooks';

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function installHooks(cwd, gitRunner = runGit, options = {}) {
  if (typeof gitRunner !== 'function') {
    options = gitRunner;
    gitRunner = runGit;
  }
  const root = path.resolve(gitRunner(cwd, ['rev-parse', '--show-toplevel']));
  const hookDir = resolveHookDir(root, gitRunner(root, ['rev-parse', '--git-path', 'hooks']));
  const gitDir = path.resolve(root, gitRunner(root, ['rev-parse', '--absolute-git-dir']));
  const warnings = [];
  if (isSharedHookDir(gitDir, hookDir)) {
    const warning = `hook directory ${hookDir} is outside Git directory ${gitDir}; hooks may be shared with other repositories`;
    warnings.push(warning);
    (options.warn || (text => process.stderr.write(`install-hooks: warning: ${text}\n`)))(warning);
  }
  const backups = [];
  const written = writeHooks(hookDir, { ...options, backups });
  return { root, hookDir, gitDir, written, backups, warnings };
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

function resolvePhysicalDir(directory, fileSystem) {
  const absolute = path.resolve(directory);
  if (typeof fileSystem.realpathSync !== 'function') return absolute;
  let ancestor = absolute;
  const missing = [];
  for (;;) {
    try {
      return path.resolve(fileSystem.realpathSync(ancestor), ...missing);
    } catch (err) {
      if (err.code === 'ENOSYS' || err.code === 'ENOTSUP') return absolute;
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return absolute;
      // A fresh hooks directory inherits the physical identity of its parent.
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function isSharedHookDir(gitDir, hookDir, fileSystem = fs) {
  const relative = path.relative(resolvePhysicalDir(gitDir, fileSystem), resolvePhysicalDir(hookDir, fileSystem));
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

function hookBodies({ legacy = false } = {}) {
  const bodies = {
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
  if (!legacy) {
    for (const name of HOOK_NAMES) bodies[name] = bodies[name].replace('#!/bin/sh\n', `#!/bin/sh\n${OWNER_MARKER}\n`);
  }
  return bodies;
}

function hookPath(hookDir, name) {
  if (!HOOK_NAMES.includes(name)) throw new Error(`unsupported hook name: ${name}`);
  return path.resolve(hookDir, name);
}

function writeHooks(hookDir, { force = false, backups = [] } = {}) {
  hookDir = path.resolve(hookDir);
  const bodies = hookBodies();
  const legacy = hookBodies({ legacy: true });
  const existing = new Set();
  // Check every target before replacing any hook, including the second hook.
  for (const name of HOOK_NAMES) {
    const file = hookPath(hookDir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`refusing to replace non-regular hook: ${file}`);
    const body = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const owned = body.split('\n')[1] === OWNER_MARKER || body === legacy[name];
    if (!owned && !force) throw new Error(`refusing to overwrite foreign hook: ${file}; use --force to back it up and replace it`);
    existing.add(name);
  }
  fs.mkdirSync(hookDir, { recursive: true });
  const written = [];
  for (const name of HOOK_NAMES) {
    const file = hookPath(hookDir, name);
    if (force && existing.has(name)) {
      const backup = `${file}.backup-${randomUUID()}`;
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      backups.push({ file, backup });
    }
    fs.writeFileSync(file, bodies[name], { encoding: 'utf8', mode: 0o755 });
    try { fs.chmodSync(file, 0o755); } catch {}
    written.push(file);
  }
  return written;
}

function main(argv = process.argv.slice(2)) {
  let target;
  let force = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/install-hooks.cjs [--force] [repository-path]\n--force backs up existing hooks before replacing them.\n');
      return 0;
    }
    if (arg === '--force') force = true;
    else if (arg.startsWith('-') || target !== undefined) throw new Error(`unexpected argument: ${arg}; use --help for usage`);
    else target = arg;
  }
  const cwd = target ? path.resolve(target) : process.cwd();
  const { written, backups } = installHooks(cwd, { force });
  for (const { file, backup } of backups) process.stdout.write(`Backed up hook: ${file} -> ${backup}\n`);
  for (const file of written) process.stdout.write(`Installed hook: ${file}\n`);
  return 0;
}

module.exports = { resolveHookDir, isSharedHookDir, hookBodies, hookPath, writeHooks, installHooks, main };

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`install-hooks: ${String(err && err.message || err)}\n`);
    process.exitCode = 1;
  }
}
