'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { selectTempBase } = require('../scripts/test.cjs');

const root = path.resolve(__dirname, '..');
const TEXT_SUFFIXES = new Set([
  '.cjs', '.js', '.mjs', '.md', '.yml', '.yaml', '.toml', '.ps1', '.sh',
  '.json', '.svg', '.editorconfig',
]);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('repository text files are valid UTF-8 without BOM', () => {
  const editorconfig = fs.readFileSync(path.join(root, '.editorconfig'), 'utf8');
  assert.match(editorconfig, /charset\s*=\s*utf-8/);
  assert.match(editorconfig, /end_of_line\s*=\s*lf/);
  const gitattributes = fs.readFileSync(path.join(root, '.gitattributes'), 'utf8');
  assert.match(gitattributes, /eol=lf/);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const file of walk(root)) {
    const base = path.basename(file);
    const rel = path.relative(root, file);
    if (!TEXT_SUFFIXES.has(path.extname(file).toLowerCase()) && base !== '.editorconfig' && base !== '.gitattributes' && base !== '.gitignore') continue;
    const buffer = fs.readFileSync(file);
    assert.ok(!(buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF), `BOM found in ${rel}`);
    assert.doesNotThrow(() => decoder.decode(buffer), `invalid UTF-8 in ${rel}`);
  }
});

test('test launcher selects a writable real directory outside the standing temporary grant', () => {
  const calls = [];
  const candidates = new Map();
  const fileSystem = {
    realpathSync: { native(candidate) {
      calls.push(candidate);
      if (!candidates.has(candidate)) throw new Error('missing directory');
      return candidates.get(candidate).real;
    } },
    statSync(real) { return { isDirectory: () => [...candidates.values()].find(value => value.real === real).directory !== false }; },
    accessSync(real, mode) {
      assert.equal(mode, fs.constants.W_OK | fs.constants.X_OK);
      if ([...candidates.values()].find(value => value.real === real).writable === false) throw new Error('not writable');
    },
  };
  const options = { platform: 'linux', homeDir: '/home/tester', tempDir: '/tmp', fileSystem };
  candidates.set('/var/tmp', { real: '/var/tmp' });
  assert.equal(selectTempBase(options), '/var/tmp');
  candidates.clear();
  candidates.set('/home/tester/.cache', { real: '/home/tester/.cache' });
  assert.equal(selectTempBase(options), '/home/tester/.cache');
  candidates.set('/var/tmp', { real: '/var/tmp', writable: false });
  assert.equal(selectTempBase(options), '/home/tester/.cache');
  candidates.set('/var/tmp', { real: '/tmp/linked-var-tmp' });
  assert.equal(selectTempBase(options), '/home/tester/.cache');
  candidates.set('/home/tester/.cache', { real: '/tmp/cache-link' });
  candidates.set('/home/tester', { real: '/home/tester' });
  assert.equal(selectTempBase(options), '/home/tester');
  candidates.set('/home/tester/.cache', { real: '/home/tester/.cache', directory: false });
  assert.equal(selectTempBase(options), '/home/tester');
  candidates.set('/tmp', { real: '/worker-temp' });
  candidates.set('/home/tester/.cache', { real: '/worker-temp/cache' });
  assert.equal(selectTempBase(options), '/home/tester');
  candidates.set('/tmp', { real: '/tmp' });
  candidates.set('/home/tester/.cache', { real: '/tmp/cache' });
  candidates.set('/home/tester', { real: '/tmp' });
  assert.throws(() => selectTempBase(options), /No writable test temporary directory outside \/tmp/);
  calls.length = 0;
  assert.equal(selectTempBase({ ...options, platform: 'win32', tempDir: 'C:/Temp' }), 'C:/Temp');
  assert.deepEqual(calls, []);
});
