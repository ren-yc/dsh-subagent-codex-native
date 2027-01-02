'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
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

test('forbidden-refs recognizes regex statements after balanced statement blocks', () => {
  const statement = `/["a]/.test(value); // ${sampleCode}\n`;
  const sources = [
    ['standalone block', `{} ${statement}`],
    ['nested standalone blocks', `{ {} ${statement} }`],
    ['conditional block', `if (ok) {} ${statement}`],
    ['else block', `if (ok) {} else {} ${statement}`],
    ['optional catch binding', `try {} catch {} ${statement}`],
    ['catch binding', `try {} catch (error) {} ${statement}`],
    ['finally block', `try {} finally {} ${statement}`],
    ['do block', `do {} while (false); ${statement}`],
    ['function declaration', `function f() {} ${statement}`],
    ['assigned arrow block', `const f = () => {}\n${statement}`],
    ['standalone arrow block', `value => {}\n${statement}`],
    ['async arrow block', `const f = async () => {}\n${statement}`],
    ['destructured arrow parameter', `const f = ({ value }) => {}\n${statement}`],
    ['arrow body', `const f = () => { {} ${statement} };`],
    ['arrow control block', `const f = () => { if (ok) {} else {} ${statement} };`],
    ['template expression block', 'const t = `${(() => { {} ' + statement + ' })()}`;'],
    ['nested template expression', 'const t = `${`${(() => { try {} catch {} ' + statement + ' })()}`}`;'],
  ];
  for (const [name, source] of sources) {
    assert.doesNotThrow(() => new vm.Script(source), name);
    const hits = scanner.scanSource('x.cjs', source);
    assert.equal(hits.length, 1, name);
    assert.equal(hits[0].text, sampleCode, name);
    assert.equal(hits[0].line, source.split('\n').findIndex((line) => line.includes(`// ${sampleCode}`)) + 1, name);
  }
});

test('forbidden-refs distinguishes expression division and literal comment markers', () => {
  const sources = [
    `const q = ({ value: 1 }) / 2; // ${sampleCode}\n`,
    `const q = { value: 1 } / 2; // ${sampleCode}\n`,
    `const q = function () {} / 2; // ${sampleCode}\n`,
    `const q = function named() {} / 2; // ${sampleCode}\n`,
    `const q = (() => {}) / 2; // ${sampleCode}\n`,
    'const t = `${{ value: 1 } / 2 /* ' + sampleCode + ' */}`;',
    'const t = `${function () {} / 2 /* ' + sampleCode + ' */}`;',
  ];
  for (const source of sources) {
    assert.doesNotThrow(() => new vm.Script(source));
    const hits = scanner.scanSource('x.cjs', source);
    assert.equal(hits.length, 1, source);
    assert.equal(hits[0].text, sampleCode, source);
  }
  const literals = [
    `const r = /[//${sampleCode}"']/;`,
    `{} /[//${sampleCode}"']/.test(value);`,
    `if (ok) {} else {} /[//${sampleCode}"']/.test(value);`,
    `try {} catch {} /[//${sampleCode}"']/.test(value);`,
    `const f = () => {}\n/[//${sampleCode}"']/.test(value);`,
    'const s = "// ' + sampleCode + '"; const t = `/* ' + sampleCode + ' */`;',
    'const t = `${{ value: "// ' + sampleCode + '" }} raw /* ' + sampleCode + ' */`;',
    'const t = `${`nested // ' + sampleCode + ' ${"/* ' + sampleCode + ' */"}`} raw`;',
  ];
  for (const source of literals) {
    assert.doesNotThrow(() => new vm.Script(source));
    assert.equal(scanner.scanSource('x.cjs', source).length, 0, source);
  }
});

function assertRegexBoundary(prefix, ending = '') {
  const commentLikeRegex = `/[//${sampleCode}]/.test(value);`;
  const cases = [
    [`/"/.test(value); // ${sampleCode}`, 1],
    [commentLikeRegex, 0],
    [`${commentLikeRegex} // ${sampleCode}`, 1],
    [`${commentLikeRegex} /* ${sampleCode} */`, 1],
  ];
  for (const separator of [' ', '\n', '; ', ';\n', '\n;\n']) {
    for (const [tail, count] of cases) {
      const source = `${prefix}${separator}${tail}\n${ending}`;
      assert.doesNotThrow(() => new vm.Script(source), source);
      const hits = scanner.scanSource('x.cjs', source);
      assert.equal(hits.length, count, source);
      if (count) {
        assert.equal(hits[0].text, sampleCode, source);
        assert.equal(hits[0].line, source.split('\n').findIndex((line) => line.includes(tail)) + 1, source);
      }
    }
  }
}

test('forbidden-refs distinguishes class declaration boundaries from regex contents', () => {
  for (const prefix of [
    'class C {}',
    'class C extends Base {}',
    'class C extends mixin({}) {}',
    'class C extends registry[{}] {}',
    'class C extends class {} {}',
    'class C extends /"/.constructor {}',
    `class C extends /[//${sampleCode}]/.constructor {}`,
    'class C { method() {} }',
    'class /* header */ C /* body */ {}',
  ]) assertRegexBoundary(prefix);
  assertRegexBoundary('function f() { class C {}', '}');
  assertRegexBoundary('class Outer { static { class C {}', '} }');
});

test('forbidden-refs recognizes labeled statement blocks without scanning regex contents', () => {
  for (const prefix of [
    'label: {}',
    'label: outer: {}',
    'label:\n{}',
    'label: { inner: {} }',
    'label /* name */ : /* body */ {}',
    'if (ok) label: {}',
  ]) assertRegexBoundary(prefix);
  assertRegexBoundary('function f() { label: {}', '}');
});

test('forbidden-refs handles directive prologues before statement blocks and declarations', () => {
  for (const directive of [
    "'use strict'\n",
    '"use strict"; ',
    "'use strict';\n",
    "'use strict' /* newline\n */",
    "'use strict' // directive\n",
    "'use strict'\n'use custom'\n",
  ]) {
    assertRegexBoundary(`${directive}{}`);
    assertRegexBoundary(`${directive}label: {}`);
    assertRegexBoundary(`${directive}class C {}`);
    assertRegexBoundary(`function f() { ${directive}{}`, '}');
  }
});

test('forbidden-refs preserves division after class expressions and object property values', () => {
  for (const expression of [
    'class {}',
    'class C extends Base {}',
    'class extends mixin({}) {}',
    'class extends registry[{}] {}',
    'class extends class {} {}',
    'class extends /"/.constructor {}',
    `class extends /[//${sampleCode}]/.constructor {}`,
    '{ label: {} }',
    '{ class: {} }',
    '{ class() {} }',
    '{ class: value, nested: {} }',
    'condition ? value : {}',
  ]) {
    for (const comment of ['', ` // ${sampleCode}`]) {
      const source = `const result = ${expression} / divisor / 2;${comment}`;
      assert.doesNotThrow(() => new vm.Script(source), source);
      assert.equal(scanner.scanSource('x.cjs', source).length, comment ? 1 : 0, source);
    }
  }
});
