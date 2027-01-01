#!/usr/bin/env node
'use strict';
// Locate the npm CLI entry point in both official Node tarball layouts
// (node_modules/npm on Windows, ../lib/node_modules/npm on Unix).
const fs = require('node:fs');
const path = require('node:path');

const nodeDir = path.dirname(process.execPath);
const candidates = [
  process.env.npm_execpath,
  path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].filter(Boolean);
const found = candidates.find(candidate => fs.existsSync(candidate));
if (!found) {
  process.stderr.write('find-npm-cli: npm-cli.js not found; tried:\n' + candidates.map(p => '  ' + p).join('\n') + '\n');
  process.exit(1);
}
process.stdout.write(found);
