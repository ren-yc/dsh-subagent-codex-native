'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { source, fixture, context, plain, auxiliary } = require('./helpers.cjs');
const plugin = require('../index.cjs');
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');

test('minimal package exports, bundle and metadata resources are self-contained', () => {
  assert.equal(manifest.name, 'dsh-subagent-codex-native');
  assert.equal(plugin.name, 'subagent-codex-native');
  assert.deepEqual(Object.keys(plugin).sort(), ['apply', 'default', 'inject', 'name']);
  assert.equal(manifest.main, './index.cjs');
  assert.equal(manifest.engines.dsh, '>=0.4.0-rc.1 <0.5.0-0');
  assert.deepEqual(plugin.inject, ['tools']);
  assert.equal(manifest.exports['.'], './index.cjs');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.exports['./codex-native.patch.yml'], undefined);
  assert.ok(!manifest.files.includes('codex-native.patch.yml'));
  assert.ok(!manifest.files.includes('VALIDATION.md'));
  assert.equal(Object.keys(manifest.dependencies || {}).length, 0);
  assert.equal(Object.keys(manifest.devDependencies || {}).length, 0);
  assert.equal(manifest.scripts.preinstall, undefined);
  for (const value of Object.values(manifest.exports).filter(v => !v.includes('*'))) assert.ok(fs.existsSync(path.join(root, value)), value);
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'locale', locale + '.json'), 'utf8')).meta;
    assert.ok(meta.title && meta.description && !meta.detail);
  }
  const icon = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8');
  assert.match(icon, /<svg\b[^>]*viewBox="0 0 36 36"/);
  assert.ok(Buffer.byteLength(icon) < 256 * 1024);
  assert.doesNotMatch(icon, /<(?:script|image|text|style|foreignObject)\b|\bon\w+=|href=/i);
  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
  const active = patch.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(active, /auxiliary-model-codex-bridge-approval/);
});

test('red-line scan: Node builtins only, no listener, proxy, exec mode or injection assignments', () => {
  const relayDir = path.join(root, 'relay');
  const sources = [source, ...fs.readdirSync(relayDir).filter(f => f.endsWith('.cjs')).sort().map(f => fs.readFileSync(path.join(relayDir, f), 'utf8'))];
  for (const text of sources) {
    const imports = [...text.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
    assert.ok(imports.every(i => i.startsWith('node:') || i.startsWith('./') || i.startsWith('../')));
    assert.ok(imports.every(i => !/^node:(?:net|tls|http|https|http2|dgram)$/.test(i)));
    // Strip comments so documented prohibitions do not produce false positives.
    const active = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(active, /\.listen\s*\(|\bcreateServer\s*\(|\bfetch\s*\(/);
    assert.doesNotMatch(active, /(?:\b(?:baseInstructions|developerInstructions|systemPrompt)|['"](?:baseInstructions|developerInstructions|systemPrompt)['"])\s*[:=]/);
    assert.doesNotMatch(active, /['"]exec['"]\s*,|codex\s+exec\b|\/v1\/(?:responses|chat\/completions)/);
  }
  const active = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(active, /'app-server', '--stdio'/);
});

const installs = JSON.parse(process.env.DSH_TEST_INSTALLS || '[]');
test('installed DSH verification requires explicit --dsh paths', { skip: installs.length ? false : 'Pass --dsh PATH to validate against a real installed DSH' }, () => assert.ok(installs.length));
for (const install of installs) {
  const anchor = createRequire(path.join(install, 'package.json'));
  const version = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8')).version;
  const load = name => import(pathToFileURL(anchor.resolve(name)).href);
  test('DSH ' + version + ': plugin compatibility accepts only supported 0.4 releases', async () => {
    const boot = await load('@deepseek-ai/dsh-app-boot');
    assert.equal(boot.evaluatePluginCompatibility(manifest, {}, version), undefined);
    // Range semantics only: these values do not claim a real runtime run.
    for (const v of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1', '0.4.99']) assert.equal(boot.evaluatePluginCompatibility(manifest, {}, v), undefined);
    for (const v of ['0.3.0-rc.5', '0.3.0', '0.3.99', '0.4.0-alpha.1', '0.4.0-rc.0', '0.4.0-0', '0.5.0-alpha.1', '0.5.0', '0.5.1']) assert.ok(boot.evaluatePluginCompatibility(manifest, {}, v));
  });
  test('DSH ' + version + ': relay polling schema registers and validates optional polls', async t => {
    const [cordis, toolApi] = await Promise.all([load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools')]);
    const toolsPlugin = require('../relay/tools.cjs');
    const { SERVICE_NAME, TOOL_NAME } = require('../relay/constants.cjs');
    const ctx = new cordis.Context();
    t.after(() => ctx.fiber.dispose());
    const definitions = new Map();
    ctx.provide(SERVICE_NAME, {});
    ctx.provide('tools', {
      register(definition) {
        toolApi.assertObjectJsonSchema(definition.parameters);
        toolApi.assertSupportedJsonSchema(definition.output.schema);
        definitions.set(definition.name, definition);
        return () => definitions.delete(definition.name);
      },
    });
    await ctx.plugin(toolsPlugin).await();
    const definition = definitions.get(TOOL_NAME);
    assert.ok(definition);
    for (const value of [{}, { poll: 1 }, { poll: 200 }]) {
      assert.equal(toolApi.validateJsonSchemaValue(definition.parameters, value).length, 0);
    }
    for (const value of [{ poll: 1.5 }, { poll: '1' }, { poll: 1, extra: true }]) {
      assert.ok(toolApi.validateJsonSchemaValue(definition.parameters, value).length > 0);
    }
    for (const poll of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(() => definition.execute({ poll }, { agent: { id: 'child-1' } }), /positive safe integer/);
    }
  });
  test('DSH ' + version + ': real JSON Schema subset, registry, Loader and YAML patch', async t => {
    const [cordis, toolApi, pipeline, loaderModule, include] = await Promise.all([
      load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tools/pipeline'),
      load('@deepseek-ai/cordis-plugin-loader'), load('@deepseek-ai/cordis-plugin-include'),
    ]);
    const f = fixture();
    const ctx = new cordis.Context();
    t.after(async () => ctx.fiber.dispose());
    const registry = new pipeline.NativeToolRegistry();
    class ToolsFixture extends cordis.Service {
      constructor(c) { super(c, 'tools'); }
      register(def) {
        toolApi.assertObjectJsonSchema(def.parameters);
        toolApi.assertSupportedJsonSchema(def.output.schema);
        return registry.register(def);
      }
      getAll() { return registry.getAll(); }
    }
    await ctx.plugin(ToolsFixture);
    await ctx.plugin(loaderModule.default, { baseUrl: pathToFileURL(path.join(root, 'cordis.patch.yml')).href });
    const warnings = [];
    const patches = include.parseEntryYaml(fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8'));
    const composed = include.applyEntryPatches([], patches, (...a) => warnings.push(a)).data;
    assert.equal(warnings.length, 0);
    assert.equal(composed[0].name, manifest.name);
    // Only the disposable row's config is replaced. No profile is read or written.
    composed[0].config = { workspaceRoots: [f.cwd], launcher: process.execPath, launcherPrefixArgs: [path.join(__dirname, 'mock-app-server.cjs')] };
    await ctx.loader.create(composed[0]);
    await ctx.loader.await();
    const defs = registry.getAll();
    assert.equal(defs.length, 6);
    for (const d of defs) {
      toolApi.assertObjectJsonSchema(d.parameters);
      toolApi.assertSupportedJsonSchema(d.output.schema);
      assert.equal(toolApi.validateJsonSchemaValue(d.output.schema, {}).length, 0);
    }
    const run = defs.find(d => d.name === 'codex_run');
    assert.equal(toolApi.validateJsonSchemaValue(run.parameters, { prompt: 'synthetic' }).length, 0);
    assert.ok(toolApi.validateJsonSchemaValue(run.parameters, { prompt: 1 }).length > 0);
    assert.ok(toolApi.validateJsonSchemaValue(run.parameters, { prompt: 'x', unknown: true }).length > 0);
    for (const schema of [{ type: 'object', patternProperties: {} }, { type: 'object', additionalProperties: { type: 'string' } }, { type: ['string', 'null'] }]) assert.throws(() => toolApi.assertSupportedJsonSchema(schema));
    const status = defs.find(d => d.name === 'codex_status');
    assert.equal((await status.execute({})).approval_mode, 'dsh-auxiliary-unavailable');
  });
}
