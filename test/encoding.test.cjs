'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
