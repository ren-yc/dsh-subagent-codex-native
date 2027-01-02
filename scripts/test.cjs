#!/usr/bin/env node
'use strict';
// Bootstrap only: all syntax checks, fixtures and tests run in a disposable copy.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function selectTempBase({ platform = process.platform, tempDir = os.tmpdir(), homeDir = os.homedir(), fileSystem = fs } = {}) {
  if (platform === 'win32') return tempDir;
  const excluded = new Set(['/tmp']);
  try { excluded.add(fileSystem.realpathSync.native('/tmp')); } catch {}
  for (const candidate of ['/var/tmp', path.posix.join(homeDir, '.cache'), homeDir]) {
    try {
      const real = fileSystem.realpathSync.native(candidate);
      if ([...excluded].some(base => real === base || real.startsWith(base + '/'))) continue;
      if (!fileSystem.statSync(real).isDirectory()) continue;
      fileSystem.accessSync(real, fs.constants.W_OK | fs.constants.X_OK);
      return real;
    } catch {}
  }
  throw new Error('No writable test temporary directory outside /tmp; provide a writable /var/tmp or home directory');
}

function main() {
  const root = path.resolve(__dirname, '..');
  const dshInstalls = [];
  let npmCli;
  for (let i = 2; i < process.argv.length; i++) {
    const flag = process.argv[i];
    if (!['--dsh', '--npm'].includes(flag) || !process.argv[i + 1]) {
      process.stderr.write('Usage: node scripts/test.cjs [--dsh ABSOLUTE_DSH_INSTALL_DIR] ... [--npm ABSOLUTE_NPM_CLI_JS]\n');
      process.exit(2);
    }
    const target = path.resolve(process.argv[++i]);
    if (flag === '--npm') {
      if (!fs.statSync(target).isFile() || path.basename(target) !== 'npm-cli.js') throw new Error('--npm must identify an installed npm-cli.js');
      npmCli = target;
    } else {
      const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
      if (manifest.name !== '@deepseek-ai/dsh') throw new Error('--dsh must identify the CLI package directory');
      dshInstalls.push(target);
    }
  }
  // Relay snapshots must live outside the worker's standing /tmp write grant.
  const tempBase = selectTempBase();
  const temp = fs.mkdtempSync(path.join(tempBase, 'dsh-codex-test-'));
  const suite = path.join(temp, 'suite');
  const home = path.join(temp, 'home');
  const codexHome = path.join(temp, 'codex-home');
  for (const dir of [suite, home, codexHome, path.join(temp, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
  const gitPaths = process.platform === 'win32'
    ? [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd'),
      path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin')]
    : [];
  const env = {
    PATH: [...gitPaths, path.dirname(process.execPath), process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32') : '/usr/bin:/bin'].join(path.delimiter),
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot || 'C:/Windows', WINDIR: process.env.SystemRoot || 'C:/Windows' } : {}),
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData/Local'), XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: codexHome, DSH_HOME: path.join(home, '.dsh'),
    TMP: path.join(temp, 'tmp'), TEMP: path.join(temp, 'tmp'), TMPDIR: path.join(temp, 'tmp'),
    OPENAI_API_KEY: 'TEST_ONLY_NOT_A_REAL_KEY', OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    DSH_TEST_ROOT: temp, DSH_TEST_INSTALLS: JSON.stringify(dshInstalls),
    CODEX_BRIDGE_TEST_SENTINEL: 'must-be-stripped', TEST_FAKE_VALUE: 'synthetic-environment',
    NODE_NO_WARNINGS: '1', NO_COLOR: '1', CI: '1',
    npm_config_userconfig: path.join(home, 'empty-npmrc'),
    npm_config_globalconfig: path.join(home, 'empty-global-npmrc'),
    npm_config_cache: path.join(temp, 'npm-cache'),
  };
  let status = 1;
  try {
    for (const name of ['index.cjs', 'relay', 'test', 'scripts', 'docs', 'package.json', 'package-lock.json', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'README.zh.md', 'CHANGELOG.md', 'AGENTS.md', '.github', '.editorconfig', '.gitattributes', '.gitignore']) {
      const from = path.join(root, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(suite, name), { recursive: true });
    }
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model_provider = "isolated_mock"\n[model_providers.isolated_mock]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\n');
    const listScripts = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? listScripts(path.join(dir, e.name)) : e.name.endsWith('.cjs') ? [path.join(dir, e.name)] : []);
    const scripts = [...listScripts(path.join(suite, 'test')), ...listScripts(path.join(suite, 'scripts'))];
    const relayFiles = listScripts(path.join(suite, 'relay'));
    const files = [path.join(suite, 'index.cjs'), ...relayFiles, ...scripts];
    for (const file of files) {
      const check = spawnSync(process.execPath, ['--check', file], { cwd: suite, env, encoding: 'utf8', windowsHide: true, timeout: 10000 });
      if (check.status !== 0) throw new Error(check.stderr || String(check.error || 'syntax check failed'));
    }
    process.stdout.write('Syntax: ' + files.length + ' files passed; tests run in ' + temp + '\n');
    if (npmCli) {
      fs.writeFileSync(env.npm_config_userconfig, '');
      fs.writeFileSync(env.npm_config_globalconfig, '');
      const pack = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts', '--offline', '--update-notifier=false', '--audit=false', '--fund=false', '--loglevel=error'], {
        cwd: suite, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
      });
      if (pack.status !== 0) throw new Error(pack.stderr || String(pack.error || 'npm pack failed'));
      const packReport = JSON.parse(pack.stdout);
      // npm 11 emits an array; npm 12 keys the report by package name.
      const packed = Array.isArray(packReport) ? packReport : Object.values(packReport || {});
      if (packed.length !== 1 || !Array.isArray(packed[0]?.files)) throw new Error('Expected exactly one package with a file list');
      const paths = new Set(packed[0].files.map(f => f.path));
      const required = ['package.json', 'index.cjs', 'cordis.patch.yml', '.editorconfig', '.gitattributes', 'README.md', 'README.zh.md', 'icon.svg', 'locale/en.json', 'locale/zh.json', ...relayFiles.map(p => path.relative(suite, p).split(path.sep).join('/')), ...scripts.map(p => path.relative(suite, p).split(path.sep).join('/'))];
      for (const file of required) if (!paths.has(file)) throw new Error('Missing packed file: ' + file);
      for (const file of paths) if (!required.includes(file)) throw new Error('Unexpected packed file: ' + file);
      process.stdout.write('Package: ' + paths.size + ' expected files; npm pack --dry-run --offline --ignore-scripts passed\n');
    }
    const tests = fs.readdirSync(path.join(suite, 'test')).filter(f => f.endsWith('.test.cjs')).sort().map(f => path.join(suite, 'test', f));
    const result = spawnSync(process.execPath, ['--require', path.join(suite, 'test/guard.cjs'), '--test', '--test-concurrency=1', '--test-reporter=' + require('node:url').pathToFileURL(path.join(suite, 'test/reporter.cjs')).href, ...tests], {
      cwd: suite, env, stdio: 'inherit', windowsHide: true, timeout: 180000,
    });
    if (result.error) throw result.error;
    status = result.status ?? 1;
  } catch (err) {
    process.stderr.write(String(err.stack || err) + '\n');
  } finally {
    const parent = fs.realpathSync.native(path.dirname(temp));
    if (parent !== fs.realpathSync.native(tempBase) || !path.basename(temp).startsWith('dsh-codex-test-')) throw new Error('unsafe cleanup path');
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  process.exitCode = status;
}

module.exports = { selectTempBase };
if (require.main === module) main();
