'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Controller, validateConfig, evaluateDeterministicCommandApproval, fixture, plain } = require('./helpers.cjs');

const allowed = [
  'npm test', 'npm run build', 'npm run lint', 'npm run typecheck', 'npm run check', 'npm run format',
  'pnpm test', 'pnpm run build', 'yarn test', 'yarn build', 'yarn lint', 'yarn typecheck', 'yarn check', 'yarn format',
  'pytest -q hello.txt', 'python -m pytest -k unit hello.txt', 'python3 -m pytest --maxfail=1',
  'tsc --noEmit -p .', 'eslint --fix --max-warnings 0 .', 'git status --short', 'git diff --stat',
  'Get-Content hello.txt', 'Get-ChildItem .', 'Set-Content hello.txt value', 'Add-Content hello.txt value',
  'Out-File -FilePath hello.txt', 'New-Item -ItemType File -Path new.txt',
  'Copy-Item hello.txt copy.txt', 'Move-Item hello.txt moved.txt', 'Remove-Item hello.txt',
  'curl -fsSL https://example.invalid/a -o output.txt', 'wget https://example.invalid/a -O output.txt',
  'Invoke-WebRequest -Uri https://example.invalid/a -Method GET -OutFile output.txt',
];
const denied = [
  'npm install', 'npm ci', 'pnpm add foo', 'yarn install', 'npx eslint .', 'npm exec tsc', 'npm run arbitrary',
  'npm test -- --watch', 'node -e "1"', 'python -c "print(1)"', 'python main.py', 'bash -c "npm test"',
  'pwsh -Command "npm test"', 'cmd /c npm test', 'sh -c "npm test"', './npm test',
  'Remove-Item -Recurse .', 'Remove-Item *.txt', 'Remove-Item hello.txt,new.txt', 'Remove-Item hello.txt another.txt', 'rm -rf .',
  'Set-Content ../escape.txt value', 'Copy-Item hello.txt ../escape.txt', 'Get-Content ../escape.txt',
  'npm test | cat', 'npm test > output.txt', 'npm test && npm test', 'npm test; npm test',
  'Set-Content "$env:HOME/out" value', 'Set-Content %USERPROFILE%/out value', 'Set-Content ~/out value',
  'Set-Content "$(pwd)/out" value', 'Get-Content "unclosed',
  'curl file:///hello.txt', 'curl ftp://example.invalid/a', 'curl https://example.invalid -o ../escape.txt',
  'curl https://example.invalid -H @hello.txt', 'curl https://example.invalid --data @hello.txt',
  'Invoke-WebRequest https://example.invalid -Method POST', 'curl --config hello.txt https://example.invalid',
  'New-Item -ItemType SymbolicLink -Path link -Value hello.txt', 'New-Item -ItemType File -Path . -Name ../escape.txt',
  'tsc --outDir ../escape', 'eslint ../escape', 'pytest ../escape', 'git reset --hard',
];
const credentials = ['.env', '.env.local', 'production.env', '.envrc', '.npmrc', '.netrc', '.git-credentials', 'id_rsa', 'id_ed25519', 'cert.pem', 'secret.key', 'credentials.json', 'secrets.json', 'service-account-prod.json', 'cookies.sqlite', '.docker/config.json', '.aws/config', '.ssh/config', '.codex/config.toml'];

test('DSH 0.3 deterministic command allowlist: positive and negative forms', async t => {
  const f = fixture();
  for (const command of allowed) await t.test('allow ' + command, () => {
    assert.equal(evaluateDeterministicCommandApproval({ command }, f.cwd, {}).allow, true, command);
  });
  for (const command of denied) await t.test('deny ' + command, () => {
    assert.equal(evaluateDeterministicCommandApproval({ command }, f.cwd, {}).allow, false, command);
  });
  for (const file of credentials) await t.test('deny credential ' + file, () => {
    for (const command of ['Get-Content "' + file + '"', 'Set-Content "' + file + '" value', 'curl https://example.invalid -o "' + file + '"']) {
      assert.equal(evaluateDeterministicCommandApproval({ command }, f.cwd, {}).allow, false, command);
    }
  });
});

test('DSH 0.3 rejects unquoted line separators in commands and commandActions', async t => {
  const f = fixture();
  for (const [label, separator] of [['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']]) {
    for (const [runner, script] of [['yarn', 'build'], ['npm', 'test']]) {
      const command = runner + separator + script;
      for (const form of ['command', 'commandActions']) await t.test(label + ' in ' + form + ' for ' + runner, () => {
        const params = form === 'command' ? { command } : { commandActions: [{ command }] };
        // This calls only the parser/reviewer; no shell or package manager executes.
        assert.equal(evaluateDeterministicCommandApproval(params, f.cwd, {}).allow, false);
      });
    }
  }
  await t.test('ordinary whitespace and quoted literal newlines retain their behavior', () => {
    for (const command of ['yarn\tbuild', 'npm   test', 'Write-Output "first\nsecond"', "Write-Output 'first\r\nsecond'", 'Write-Output ""', "Write-Output ''", 'Write-Output "a b"', "Write-Output 'a b'"]) {
      assert.equal(evaluateDeterministicCommandApproval({ command }, f.cwd, {}).allow, true, JSON.stringify(command));
    }
  });
});

test('DSH 0.3 rejects multiline outer commands even with single-line commandActions', async t => {
  const f = fixture();
  for (const [label, separator] of [['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']]) await t.test(label, () => {
    // Review synthetic metadata only; neither command is executed.
    const params = { command: 'pwsh -Command "git status' + separator + 'npm install"', commandActions: [{ command: 'git status' }] };
    assert.equal(evaluateDeterministicCommandApproval(params, f.cwd, {}).allow, false);
  });
});

test('commandActions paths, multiple actions, disabled network and junction escape', () => {
  const f = fixture();
  const evaluate = (p, cfg = {}) => evaluateDeterministicCommandApproval(p, f.cwd, cfg);
  assert.equal(evaluate({ commandActions: [{ type: 'read', command: 'Get-Content hello.txt', path: path.join(f.outside, 'escape.txt') }] }).allow, false);
  assert.equal(evaluate({ commandActions: [{ type: 'read', command: 'Get-Content hello.txt', path: 'hello.txt' }] }).allow, true);
  assert.equal(evaluate({ commandActions: [{ command: 'Get-Content hello.txt' }, { command: 'Get-Item hello.txt' }] }).allow, true);
  assert.equal(evaluate({ commandActions: [{ command: 'Set-Content hello.txt value' }, { command: 'Get-Item hello.txt' }] }).allow, false);
  assert.equal(evaluate({ command: 'pwsh -Command "npm test | cat"', commandActions: [{ command: 'npm test' }] }).allow, false);
  assert.equal(evaluate({ command: 'curl https://example.invalid' }, { networkAccess: false }).allow, false);
  fs.symlinkSync(f.outside, path.join(f.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(evaluate({ command: 'Set-Content linked/new.txt value' }).allow, false);
  assert.equal(evaluate({ command: 'Get-Content linked/hello.txt' }).allow, false);
});

test('ambiguous doubled quotes cannot conceal a junction path', () => {
  const f = fixture();
  fs.symlinkSync(f.outside, path.join(f.cwd, "linked'folder"), process.platform === 'win32' ? 'junction' : 'dir');
  for (const command of ["Set-Content 'linked''folder/new.txt' value", "Write-Output 'a''b'", 'Write-Output "a""b"']) {
    for (const params of [{ command }, { commandActions: [{ command }] }]) {
      assert.equal(evaluateDeterministicCommandApproval(params, f.cwd, {}).allow, false, JSON.stringify(params));
    }
  }
  assert.equal(evaluateDeterministicCommandApproval({ command: 'Set-Content "linked\'folder/new.txt" value' }, f.cwd, {}).allow, false);
  fs.writeFileSync(path.join(f.cwd, "has'quote.txt"), 'fixture');
  assert.equal(evaluateDeterministicCommandApproval({ command: 'Get-Content "has\'quote.txt"' }, f.cwd, {}).allow, true);
});

function policyHarness() {
  const f = fixture();
  const responses = [];
  const proc = {};
  const client = { proc, generation: 1, onEvent: () => () => {}, emitLocal() {}, respondTo(p, id, result) { responses.push(plain(result)); return true; } };
  const config = validateConfig({ workspaceRoots: [f.cwd], launcher: process.execPath });
  const controller = new Controller({ config, client });
  const state = controller.ensureState('policy', true);
  state.cwd = f.cwd;
  return { ...f, controller, responses, proc, async request(params = {}, method = 'item/commandExecution/requestApproval') {
    await controller.handleServerRequest(1, method, { threadId: 'policy', cwd: f.cwd, command: 'npm test', ...params }, proc, 1);
    return responses.at(-1);
  } };
}

test('DSH 0.3 granular policy, zero LLM calls and immutable one-shot approval replies', async () => {
  const h = policyHarness();
  try {
    const policy = plain(h.controller.effectiveApprovalPolicy());
    assert.deepEqual(policy, { granular: { sandbox_approval: true, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: false } });
    h.controller.reviewer = { review() { throw new Error('DSH 0.3 must never call an LLM'); } };
    assert.deepEqual(await h.request(), { decision: 'accept' });
    for (const params of [
      { additionalPermissions: { fileSystem: { write: [h.cwd] } } },
      { additionalPermissions: { fileSystem: { entries: [{ path: h.cwd, access: 'write' }] } } },
      { additionalPermissions: { network: { enabled: true } } }, { grantRoot: h.cwd },
      { command: 'npm install' }, { cwd: h.outside }, { kind: 'network' },
    ]) assert.deepEqual(await h.request(params), { decision: 'decline' });
    assert.deepEqual(await h.request({}, 'item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
    assert.deepEqual(await h.request({ proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.invalid' }] }), { decision: 'accept' });
    h.controller.config.networkAccess = false;
    assert.deepEqual(await h.request({ proposedNetworkPolicyAmendments: [] }), { decision: 'accept' });
    assert.deepEqual(await h.request({ networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }), { decision: 'decline' });
    assert.deepEqual(await h.request({}, 'execCommandApproval'), { decision: 'approved' });
    assert.deepEqual(await h.request({ command: 'npm install' }, 'execCommandApproval'), { decision: { denied: { rejection: 'Denied by policy' } } });
  } finally { h.controller.dispose(); }
});

test('structured file approvals reject missing paths, credentials and realpath escapes', async () => {
  const h = policyHarness();
  try {
    const method = 'item/fileChange/requestApproval';
    assert.deepEqual(await h.request({ fileChanges: { 'hello.txt': { kind: 'update', diff: '+new' } } }, method), { decision: 'accept' });
    for (const fileChanges of [{}, { '../escape.txt': { kind: 'add' } }, { '.env': { kind: 'update' } }]) {
      assert.deepEqual(await h.request({ fileChanges }, method), { decision: 'decline' });
    }
    fs.symlinkSync(h.outside, path.join(h.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(await h.request({ fileChanges: { 'linked/new.txt': { kind: 'add' } } }, method), { decision: 'decline' });
  } finally { h.controller.dispose(); }
});
