'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Controller, validateConfig, fixture, plain } = require('./helpers.cjs');

const credentials = ['.env', '.env.local', 'production.env', '.envrc', '.npmrc', '.netrc', '.git-credentials', 'id_rsa', 'id_ed25519', 'cert.pem', 'secret.key', 'credentials.json', 'secrets.json', 'service-account-prod.json', 'cookies.sqlite', '.docker/config.json', '.aws/config', '.ssh/config', '.codex/config.toml'];

function policyHarness() {
  const f = fixture();
  const responses = [];
  const proc = {};
  const client = { proc, generation: 1, onEvent: () => () => {}, emitLocal() {}, respondTo(p, id, result) { responses.push(plain(result)); return true; } };
  const config = validateConfig({ workspaceRoots: [f.cwd], launcher: process.execPath });
  const controller = new Controller({ config, client });
  const state = controller.ensureState('policy', true);
  state.cwd = f.cwd;
  const reviews = [];
  controller.setAuxReviewer({ async review(request) { reviews.push(request); return { allow: true, reason: 'test review' }; } });
  return { ...f, controller, responses, reviews, proc, async request(params = {}, method = 'item/commandExecution/requestApproval') {
    await controller.handleServerRequest(1, method, { threadId: 'policy', cwd: f.cwd, command: 'npm test', ...params }, proc, 1);
    return responses.at(-1);
  } };
}


test('ready auxiliary review preserves command credential and workspace guards', async () => {
  const h = policyHarness();
  try {
    for (const file of credentials) {
      for (const command of ['Get-Content "' + file + '"', 'Set-Content "' + file + '" value', 'curl https://example.invalid -o "' + file + '"']) {
        assert.deepEqual(await h.request({ command }), { decision: 'decline' }, command);
      }
    }
    for (const command of ['Set-Content ../escape.txt value', 'Get-Content ../escape.txt', 'tsc --outDir ../escape', 'Set-Content "$(pwd)/out" value', 'Set-Content ~/out value']) {
      assert.deepEqual(await h.request({ command }), { decision: 'decline' }, command);
    }
    assert.equal(h.reviews.length, 0);
    assert.deepEqual(await h.request({ command: 'npm install' }), { decision: 'accept' });
    assert.equal(h.reviews.length, 1, 'ordinary commands are classified by the reviewer');
  } finally { h.controller.dispose(); }
});

test('ready auxiliary review guards reject junction escapes', async (t) => {
  const h = policyHarness();
  try {
    try { fs.symlinkSync(h.outside, path.join(h.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); } catch (error) {
      if (error.code === 'EPERM') { t.skip('filesystem does not permit creating test links'); return; }
      throw error;
    }
    for (const command of ['Set-Content linked/new.txt value', 'Get-Content linked/hello.txt']) {
      assert.deepEqual(await h.request({ command }), { decision: 'decline' });
    }
    assert.equal(h.reviews.length, 0);
  } finally { h.controller.dispose(); }
});

test('ready reviewer keeps hard denials local and replies with one-shot decisions', async () => {
  const h = policyHarness();
  try {
    assert.equal(h.controller.effectiveApprovalPolicy(), 'on-request');
    assert.deepEqual(await h.request(), { decision: 'accept' });
    for (const params of [
      { threadId: 'unknown' }, { command: '' }, { cwd: h.outside }, { kind: 'network' },
      { additionalPermissions: { fileSystem: { write: [h.cwd] } } },
      { additionalPermissions: { fileSystem: { entries: [{ path: h.cwd, access: 'write' }] } } },
      { additionalPermissions: { network: { enabled: true } } }, { grantRoot: h.cwd },
    ]) assert.deepEqual(await h.request(params), { decision: 'decline' });
    assert.deepEqual(await h.request({}, 'item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
    assert.equal(h.reviews.length, 1);
    assert.deepEqual(await h.request({ proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.invalid' }] }), { decision: 'accept' });
    h.controller.config.networkAccess = false;
    assert.deepEqual(await h.request({ proposedNetworkPolicyAmendments: [] }), { decision: 'accept' });
    assert.deepEqual(await h.request({ networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }), { decision: 'decline' });
    assert.deepEqual(await h.request({ proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.invalid' }] }), { decision: 'decline' });
    assert.deepEqual(await h.request({}, 'execCommandApproval'), { decision: 'approved' });
    assert.deepEqual(await h.request({ kind: 'network' }, 'execCommandApproval'), { decision: { denied: { rejection: 'Denied by policy' } } });
    assert.equal(h.reviews.length, 4);
    assert.equal(h.responses.length, 16, 'each request receives exactly one response');
  } finally { h.controller.dispose(); }
});

test('structured file approvals reach a ready reviewer only with valid paths', async (t) => {
  const h = policyHarness();
  try {
    const method = 'item/fileChange/requestApproval';
    const fileChanges = { 'hello.txt': { kind: 'update', diff: '+new' } };
    assert.deepEqual(await h.request({ fileChanges }, method), { decision: 'accept' });
    assert.deepEqual(plain(h.reviews[0].patchDiffs), [{ path: 'hello.txt', kind: 'update', diff: '+new' }]);
    assert.deepEqual(await h.request({ fileChanges }, 'applyPatchApproval'), { decision: 'approved' });
    for (const fileChanges of [{}, { '../escape.txt': { kind: 'add' } }, { '.env': { kind: 'update' } }]) {
      assert.deepEqual(await h.request({ fileChanges }, method), { decision: 'decline' });
    }
    assert.equal(h.reviews.length, 2);
    await t.test('junction escapes are denied before review', async (st) => {
      try { fs.symlinkSync(h.outside, path.join(h.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); } catch (error) {
        if (error.code === 'EPERM') { st.skip('filesystem does not permit creating test links'); return; }
        throw error;
      }
      assert.deepEqual(await h.request({ fileChanges: { 'linked/new.txt': { kind: 'add' } } }, method), { decision: 'decline' });
      assert.equal(h.reviews.length, 2);
    });
  } finally { h.controller.dispose(); }
});
