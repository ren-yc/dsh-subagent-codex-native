'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const scanner = require('../scripts/forbidden-refs.cjs');
const sampleCode = ['M', '0'].join('');

test('forbidden-refs detects entry codes in comments and commit messages', () => {
  assert.equal(scanner.scanCommitMessage(`feat: add ${sampleCode} adapter`).length, 1);
  assert.equal(scanner.scanSource('relay/example.cjs', `// reviewed ${sampleCode} item\nconst x = "${sampleCode}";\n`).length, 1);
  assert.equal(scanner.scanSource('relay/example.cjs', `const x = "${sampleCode}";\n`).length, 0);
});

test('forbidden-refs honors exemptions and the inline allow marker', () => {
  assert.equal(scanner.scanCommitMessage('feat: use UTF-8 and MD5').length, 0);
  assert.equal(scanner.scanCommitMessage('feat: update v0.1.0 for Node.js 24').length, 0);
  assert.equal(scanner.scanCommitMessage(`feat: add ${sampleCode} adapter allow-plan-ref because fixture`).length, 0);
});

test('forbidden-refs scans markdown prose but skips fenced code blocks', () => {
  const source = [`see ${sampleCode}`, '```', sampleCode, '```', `see ${sampleCode} again`].join('\n');
  const hits = scanner.scanSource('README.md', source);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((hit) => hit.line), [1, 5]);
});

test('forbidden-refs scans comments in config files and strips commit commentary', () => {
  assert.equal(scanner.scanSource('.github/workflows/ci.yml', `# see ${sampleCode}\nname: CI\n`).length, 1);
  assert.equal(scanner.scanSource('.github/workflows/ci.yml', 'name: CI\n').length, 0);
  assert.equal(scanner.scanCommitMessage(`feat: add adapter\n# ${sampleCode} comment\n`).length, 0);
  assert.equal(scanner.scanCommitMessage(`feat: add adapter\n# ------------------------ >8 ------------------------\n${sampleCode}\n`).length, 0);
});

test('forbidden-refs detects plan paths, batches, sections and attribution forms', () => {
  assert.ok(scanner.scanCommitMessage('feat: update PLAN-1').length > 0);
  assert.ok(scanner.scanCommitMessage('feat: update 第 3 批').length > 0);
  assert.ok(scanner.scanCommitMessage('feat: see §4.2').length > 0);
  assert.ok(scanner.scanSource('README.md', 'See §4.2 for the external plan.\n').length > 0);
  assert.ok(scanner.scanCommitMessage(`复核 ${sampleCode}`).length > 0);
  assert.equal(scanner.scanCommitMessage('复核 3 处问题').length, 0);
});

test('forbidden-refs is not confused by regex literals, char classes or templates', () => {
  assert.equal(scanner.scanSource('x.cjs', `const quote = /"/;\n// see ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `const cls = /[\\/"]/g;\n// see ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `const s = "${sampleCode}"; // ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `const url = "https://example.invalid/${sampleCode}";\n`).length, 0);
  assert.equal(scanner.scanSource('x.cjs', `return /${sampleCode}/.test(x);\n`).length, 0);
  assert.equal(scanner.scanSource('x.cjs', `const t = \`code ${sampleCode} \${"${sampleCode}"}\`; // ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `if (ok) /["a]/.test(x); // ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `while (ok) /["a]/.test(x); // ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `function f() {} /["a]/.test(x); // ${sampleCode}\n`).length, 1);
  assert.equal(scanner.scanSource('x.cjs', `const q = (x) / 2; // ${sampleCode}\n`).length, 1);
});
