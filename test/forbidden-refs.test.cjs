'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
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

test('forbidden-refs scans config comments and retains direct commit message comments', () => {
  assert.equal(scanner.scanSource('.github/workflows/ci.yml', `# see ${sampleCode}\nname: CI\n`).length, 1);
  assert.equal(scanner.scanSource('.github/workflows/ci.yml', 'name: CI\n').length, 0);
  assert.equal(scanner.scanCommitMessage(`feat: add adapter\n# ${sampleCode} comment\n`).length, 1);
  assert.equal(scanner.scanCommitMessage(`feat: add adapter\n# ------------------------ >8 ------------------------\n${sampleCode}\n`).length, 1);
});

test('forbidden-refs applies cleanup modes to direct and editor-generated messages', () => {
  const direct = `feat: add adapter\n# ${sampleCode}\n`;
  const banner = '# Please enter the commit message for your changes. Lines starting';
  const template = `feat: add adapter\n${banner}\n# ${sampleCode}\n`;
  const scissors = '# ------------------------ >8 ------------------------';
  const withTail = `${template}${scissors}\n${sampleCode}\n`;
  assert.equal(scanner.scanCommitMessage(template).length, 0);
  assert.deepEqual(scanner.scanCommitMessage(withTail).map(hit => hit.line), [5]);
  for (const cleanup of ['default', '', undefined]) {
    assert.deepEqual(scanner.scanCommitMessage(withTail, { cleanup, edited: true }).map(hit => hit.line), [5]);
    assert.deepEqual(scanner.scanCommitMessage(withTail, { cleanup, edited: false }).map(hit => hit.line), [3, 5]);
  }
  for (const cleanup of ['default', 'whitespace', 'verbatim']) {
    assert.equal(scanner.scanCommitMessage(direct, { cleanup, edited: false }).length, 1, cleanup);
  }
  assert.equal(scanner.scanCommitMessage(direct, { cleanup: 'strip' }).length, 0);
  for (const cleanup of ['whitespace', 'verbatim']) {
    assert.equal(scanner.scanCommitMessage(withTail, { cleanup }).length, 2, cleanup);
  }
  assert.deepEqual(scanner.scanCommitMessage(withTail, { cleanup: 'scissors' }).map(hit => hit.line), [3]);
  assert.deepEqual(scanner.scanCommitMessage(withTail, { cleanup: 'scissors', edited: true }).map(hit => hit.line), [3]);
  assert.deepEqual(scanner.scanCommitMessage(withTail, { cleanup: 'scissors', edited: false }).map(hit => hit.line), [3, 5]);
  assert.equal(scanner.scanCommitMessage(withTail, { cleanup: 'strip' }).length, 1);
  assert.equal(scanner.scanCommitMessage(withTail, { cleanup: 'strip', edited: false }).length, 1);
  assert.equal(scanner.scanCommitMessage(`feat: x\n  # ${sampleCode}\n`, { cleanup: 'strip' }).length, 1);
  assert.equal(scanner.scanCommitMessage(`# ignored\nfeat: ${sampleCode}`, { cleanup: 'strip' })[0].line, 2);
  assert.equal(scanner.readCommitCleanup((args) => {
    assert.deepEqual(args, ['config', '--get', 'commit.cleanup']);
    return 'verbatim\n';
  }), 'verbatim');
  assert.equal(scanner.readCommitCleanup(() => { throw new Error('child process unavailable'); }), 'default');
});

test('forbidden-refs message CLI honors the no-editor hook environment over template banners', () => {
  const dir = fs.mkdtempSync(path.join(process.env.DSH_TEST_ROOT, 'scanner-message-'));
  const file = path.join(dir, 'message.txt');
  const previousEditor = process.env.GIT_EDITOR;
  const template = `feat: x\n# Please enter the commit message\n# ${sampleCode}\n`;
  try {
    for (const editor of [undefined, ':']) {
      if (editor === undefined) delete process.env.GIT_EDITOR;
      else process.env.GIT_EDITOR = editor;
      fs.writeFileSync(file, `feat: x\n# ${sampleCode}\n`);
      assert.equal(scanner.main(['--message-file', file]), 1);
      fs.writeFileSync(file, template);
      assert.equal(scanner.main(['--message-file', file]), editor === ':' ? 1 : 0);
      fs.writeFileSync(file, `${template}# ------------------------ >8 ------------------------\n${sampleCode}\n`);
      assert.equal(scanner.main(['--message-file', file]), 1, 'default cleanup retains the non-comment tail');
    }
  } finally {
    if (previousEditor === undefined) delete process.env.GIT_EDITOR;
    else process.env.GIT_EDITOR = previousEditor;
  }
});

test('forbidden-refs tree listing uses repository-root-relative paths', () => {
  const root = fs.mkdtempSync(path.join(process.env.DSH_TEST_ROOT, 'scanner-tree-'));
  fs.writeFileSync(path.join(root, 'root.cjs'), `// ${sampleCode}\n`);
  const calls = [];
  const hits = scanner.scanTree((args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return root + '\n';
    assert.deepEqual(args, ['-C', root, 'ls-files', '-z']);
    return 'root.cjs\0';
  });
  assert.equal(calls.length, 2);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, 'root.cjs');
});

test('forbidden-refs matches Markdown closing fence character, length and trailing space', () => {
  for (const marker of ['`', '~']) {
    const opening = marker.repeat(4) + 'md';
    for (const inner of [marker.repeat(3), marker.repeat(4) + ' trailing', marker.repeat(5) + ' trailing',
      (marker === '`' ? '~' : '`').repeat(4), '    ' + marker.repeat(4), '\t' + marker.repeat(4)]) {
      const source = [opening, inner, sampleCode, marker.repeat(4), sampleCode].join('\n');
      assert.deepEqual(scanner.scanSource('notes.md', source).map(hit => hit.line), [5], source);
    }
    for (const closing of [marker.repeat(4), marker.repeat(5), '   ' + marker.repeat(4) + ' \t']) {
      const source = ['   ' + opening, sampleCode, closing, sampleCode].join('\n');
      assert.deepEqual(scanner.scanSource('notes.md', source).map(hit => hit.line), [4], source);
    }
    const nested = [opening, marker.repeat(3), sampleCode, marker.repeat(3), marker.repeat(4)].join('\n');
    assert.equal(scanner.scanSource('notes.md', nested).length, 0);
    for (const indentation of ['    ', '\t']) {
      assert.equal(scanner.scanSource('notes.md', `${indentation}${opening}\n${sampleCode}`).length, 1);
    }
  }
});

test('forbidden-refs preserves division after prefix and postfix update expressions', () => {
  for (const expression of ['count++', 'count--', '++count', '--count', '(count++)', '(--count)',
    'obj.count++', 'obj.count--', 'list[0]++', 'list[0]--']) {
    for (const body of [
      `${expression} / 2; // ${sampleCode}\n`,
      `const result = ${expression} / 2; /* ${sampleCode} */`,
      `function f() { return ${expression} / 2; // ${sampleCode}\n}`,
      `${expression} / /[//${sampleCode}]/.source.length; // ${sampleCode}\n`,
    ]) {
      assert.doesNotThrow(() => new vm.Script(body), body);
      const hits = scanner.scanSource('x.cjs', body);
      assert.equal(hits.length, 1, body);
      assert.equal(hits[0].text, sampleCode, body);
    }
  }
  for (const operator of ['++', '--']) {
    const source = `count${operator}; /[//${sampleCode}]/.test(value);`;
    assert.doesNotThrow(() => new vm.Script(source));
    assert.equal(scanner.scanSource('x.cjs', source).length, 0);
  }
  const regexDivision = `const result = /[//${sampleCode}]/ / 2; // ${sampleCode}`;
  assert.doesNotThrow(() => new vm.Script(regexDivision));
  assert.equal(scanner.scanSource('x.cjs', regexDivision).length, 1);
});

test('forbidden-refs treats keyword property names as expression endings', () => {
  for (const name of ['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of',
    'new', 'yield', 'await', 'else', 'do', 'class', 'function', 'if', 'while']) {
    for (const accessor of ['.', '?.']) {
      for (const suffix of ['', '()']) {
        const source = `obj${accessor}${name}${suffix} / 2; // ${sampleCode}\n`;
        assert.doesNotThrow(() => new vm.Script(source), source);
        const hits = scanner.scanSource('x.cjs', source);
        assert.equal(hits.length, 1, source);
        assert.equal(hits[0].text, sampleCode, source);
      }
    }
  }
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
