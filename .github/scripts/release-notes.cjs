#!/usr/bin/env node
'use strict';
// Validate release metadata and render the GitHub Release body from CHANGELOG.md.
// Uses only Node.js built-ins so the release workflow needs no extra dependencies.
const fs = require('node:fs');
const path = require('node:path');

function fail(message) {
  process.stderr.write(`release-notes: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { root: process.cwd(), tag: null, check: false, out: null, meta: null, masterTagsFile: null };
  const valueFlags = new Map([
    ['--tag', 'tag'],
    ['--root', 'root'],
    ['--out', 'out'],
    ['--meta', 'meta'],
    ['--master-tags-file', 'masterTagsFile'],
  ]);
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--check') {
      args.check = true;
      continue;
    }
    if (!valueFlags.has(flag)) fail(`unknown argument: ${flag}`);
    if (i + 1 >= argv.length) fail(`missing value for ${flag}`);
    args[valueFlags.get(flag)] = argv[++i];
  }
  if (!args.tag) fail('--tag is required');
  if (!args.out && !args.meta && !args.check) fail('nothing to do: pass --check, --out, or --meta');
  if (args.meta && !args.masterTagsFile) fail('--meta requires --master-tags-file');
  return args;
}

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${label} (${file}): ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON in ${label} (${file}): ${error.message}`);
  }
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function extractSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^## \[([^\]]+)\](?: - (.+))?\s*$/.exec(lines[i]);
    if (match) headings.push({ line: i, name: match[1], date: match[2] || null });
  }
  const matches = headings.filter(h => h.name === version);
  if (matches.length === 0) fail(`CHANGELOG.md has no section for ${version}`);
  if (matches.length > 1) fail(`CHANGELOG.md has ${matches.length} sections for ${version}`);
  const heading = matches[0];
  if (!isValidDate(heading.date || '')) {
    fail(`CHANGELOG.md section [${version}] must include a date like " - YYYY-MM-DD"`);
  }
  const next = headings.find(h => h.line > heading.line);
  const body = lines.slice(heading.line + 1, next ? next.line : lines.length).join('\n').trim();
  if (!body) fail(`CHANGELOG.md section [${version}] is empty`);
  return body;
}

const args = parseArgs(process.argv);
const tagMatch = /^v(\d+\.\d+\.\d+)$/.exec(args.tag);
if (!tagMatch) fail(`tag must be vX.Y.Z, got "${args.tag}"`);
const version = tagMatch[1];

const manifest = readJson(path.join(args.root, 'package.json'), 'package.json');
if (manifest.version !== version) {
  fail(`package.json version ${manifest.version} does not match tag ${args.tag}`);
}
if (manifest.private === true) fail('package.json still sets "private": true');

const lock = readJson(path.join(args.root, 'package-lock.json'), 'package-lock.json');
if (lock.version !== version) {
  fail(`package-lock.json version ${lock.version} does not match ${version}`);
}
const rootPackage = lock.packages && lock.packages[''];
if (!rootPackage || rootPackage.version !== version) {
  fail(`package-lock.json root package version ${rootPackage && rootPackage.version} does not match ${version}`);
}
if (rootPackage.name && rootPackage.name !== manifest.name) {
  fail(`package-lock.json root package name ${rootPackage.name} does not match ${manifest.name}`);
}

let changelog;
try {
  changelog = fs.readFileSync(path.join(args.root, 'CHANGELOG.md'), 'utf8');
} catch (error) {
  fail(`cannot read CHANGELOG.md: ${error.message}`);
}
const notes = extractSection(changelog, version);

let meta = { version, tag: args.tag, is_latest: true };
if (args.masterTagsFile) {
  let tagsText;
  try {
    tagsText = fs.readFileSync(args.masterTagsFile, 'utf8');
  } catch (error) {
    fail(`cannot read master tags file (${args.masterTagsFile}): ${error.message}`);
  }
  const versions = tagsText
    .split(/\r?\n/)
    .map(line => line.trim())
    .map(line => /^v(\d+\.\d+\.\d+)$/.exec(line))
    .filter(Boolean)
    .map(match => match[1]);
  if (!versions.includes(version)) {
    fail(`tag ${args.tag} is not among tags merged into origin/master`);
  }
  const latest = versions.slice().sort(compareVersions).pop();
  meta = { version, tag: args.tag, is_latest: version === latest };
}

if (args.out) {
  const outPath = path.resolve(args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, notes + '\n', 'utf8');
}
if (args.meta) {
  const metaPath = path.resolve(args.meta);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
}
process.stdout.write(`release-notes: ${args.tag} verified${args.out ? ` -> ${args.out}` : ''}\n`);
