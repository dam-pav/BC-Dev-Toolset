const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const test = require('node:test');
const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');

function loadFunction(name, dependencies) {
  const definition = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))?.[0];
  assert.ok(definition, `Missing ${name}`);
  return vm.runInNewContext(`(${definition})`, dependencies);
}

test('development host activation cannot synchronize the shared production runtime', async () => {
  const synchronize = loadFunction('syncRuntimeToolsetAfterExtensionUpdate', {
    isExtensionDevelopmentMode: () => true,
    getRuntimeSyncStateKey: () => assert.fail('Development host accessed production runtime state'),
    syncRuntimeToolsetQuietly: () => assert.fail('Development host overwrote production scripts')
  });
  await synchronize({});
});

test('development host automatic MCP reconciliation leaves global configuration untouched', async () => {
  const reconcile = loadFunction('reconcileCodexMcpConfiguration', {
    waitForRuntimeSync: async () => {},
    isExtensionDevelopmentMode: () => true,
    getCodexMcpIntegrationSetting: () => true,
    getCodexConfigPath: () => assert.fail('Development host accessed global MCP configuration')
  });
  const result = await reconcile({});
  assert.equal(result.changed, false);
  assert.equal(result.skipped, 'extension development mode');
});

test('runtime staging installs the companion and workspace symbol operation into an isolated destination', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bcdata-runtime-copy-'));
  const bundled = path.join(directory, 'bundled');
  const target = path.join(directory, 'target');
  const runtimeDirectories = vm.runInNewContext(source.match(/const runtimeDirectories = (\[[^]*?\]);/)[1]);
  const sourceRoot = authorizeRoot(path.resolve(__dirname, '../..'), 'Runtime source');
  const operation = require('../../operations/operations.json').find(item => item.id === 'downloadWorkspaceSymbols');
  assert.equal(operation.category, 'Workspace');
  const symbolFiles = [operation.script, 'common/WorkspaceSymbols.ps1'];
  try {
    for (const name of runtimeDirectories) fs.mkdirSync(path.join(bundled, name), { recursive: true });
    fs.writeFileSync(path.join(bundled, 'README.md'), 'fixture');
    fs.writeFileSync(path.join(bundled, 'Invoke-BcDevToolsetOperation.ps1'), 'fixture');
    fs.writeFileSync(path.join(bundled, 'bc-data', 'BCData.app'), 'synthetic companion');
    fs.writeFileSync(path.join(bundled, 'bc-data', 'manifest.json'), '{"contractVersion":1}');
    for (const relativePath of symbolFiles) {
      const sourceFile = resolveWithinRoot(sourceRoot, relativePath);
      const bundledFile = resolveWithinRoot(bundled, relativePath);
      fs.copyFileSync(sourceFile, bundledFile); // nosemgrep -- paths are confined to the source and test roots
    }
    const dependencies = { fs, path, process, Date, resolveWithinRoot: require('../path-security').resolveWithinRoot };
    dependencies.copyDirectoryRecursive = loadFunction('copyDirectoryRecursive', dependencies);
    const sync = loadFunction('syncRuntimeToolsetQuietly', { fs, runtimeDirectories,
      getToolsetPath: () => target, getBundledRuntimePath: () => bundled,
      getMissingBundledRuntimeItems: () => [], getMissingRuntimeFiles: () => [], writeOutput() {},
      copyRuntimeFile: loadFunction('copyRuntimeFile', dependencies),
      copyRuntimeDirectory: loadFunction('copyRuntimeDirectory', dependencies) });
    await sync();
    assert.equal(fs.readFileSync(path.join(target, 'bc-data', 'BCData.app'), 'utf8'), 'synthetic companion');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'bc-data', 'manifest.json'), 'utf8')), { contractVersion: 1 });
    for (const relativePath of symbolFiles) {
      assert.equal(
        fs.readFileSync(resolveWithinRoot(target, relativePath), 'utf8'), // nosemgrep -- path is confined to the test root
        fs.readFileSync(resolveWithinRoot(sourceRoot, relativePath), 'utf8') // nosemgrep -- path is confined to the source root
      );
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
