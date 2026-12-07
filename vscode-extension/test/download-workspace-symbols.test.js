const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const repositoryRoot = authorizeRoot(path.resolve(__dirname, '../..'), 'Repository root');
const workspaceFolders = ['Extension', 'Tests', 'Later'];
const application = '23.0.0.0';
const toolkit = { id: 'dd0be2ea-f733-4d65-bb34-a28f4624fb14', publisher: 'Microsoft', name: 'Library Assert', version: application };
const core = { id: 'ad16ec33-3584-4039-8488-9949e05919b5', publisher: 'Contoso', name: 'Core', version: application };
const late = { id: '3d28a3bf-2eed-44a7-a6eb-5c0c79539500', publisher: 'Contoso', name: 'Later Library', version: application };
const shared = { id: '08656cad-07e5-4e06-9d6c-ed592a1ee1e6', publisher: 'Contoso', name: 'Shared', version: application };
const payroll = { id: '08613117-0574-42f3-afad-cc53a578a10a', name: 'Payroll', publisher: 'Contoso', version: '1.0.0.0' };
const defaultTargets = [
  { name: 'Development', serverType: 'Container', targetType: 'Dev', container: 'symbols-dev', authentication: 'Windows', tenant: 'dev-tenant' },
  { name: 'Testing', serverType: 'Container', targetType: 'Test', container: 'symbols-test', authentication: 'Windows', tenant: 'test-tenant', includeTestToolkit: 'true' },
  { name: 'Compatibility', serverType: 'Container', targetType: 'Test', container: 'symbols-compatibility', authentication: 'Windows', platform: '27.0', includeTestToolkit: 'true' },
  { name: 'Newer Development', serverType: 'Container', targetType: 'Dev', container: 'symbols-newer', authentication: 'Windows', platform: '27.0' }
];

function fixture(t, { targets = defaultTargets, sharedCache = false, linkedCache = false, seedUnrelatedPackage = true } = {}) {
  const ownedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-workspace-symbols-'));
  // Windows CI may give Node a short temp path while PowerShell records the canonical path.
  const root = authorizeRoot(fs.realpathSync.native(ownedRoot), 'Test fixture'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- resolve only the directory this fixture just created
  t.after(() => fs.rmSync(root, { force: true, recursive: true })); // nosemgrep -- test owns this authorized root
  function write(relativePath, content) {
    const target = resolveWithinRoot(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true }); // nosemgrep -- path is confined to the authorized test root
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content)); // nosemgrep -- path is confined to the authorized test root
  }
  function read(relativePath) {
    return fs.readFileSync(resolveWithinRoot(root, relativePath), 'utf8'); // nosemgrep -- path is confined to the authorized test root
  }
  function exists(relativePath) {
    const containedPath = resolveWithinRoot(root, relativePath);
    // The test owns this fixture root and resolveWithinRoot checks the exact path being probed.
    return fs.existsSync(containedPath); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  }

  write('fixture.code-workspace', { folders: workspaceFolders.map(folder => ({ path: folder })) });
  write('.bcdevtoolset/settings.json', { configurations: targets });
  const appIds = [payroll.id, '79af7c39-3183-41bd-b5ed-dc313dae5aaf', '557a6da8-97e2-42d9-95da-abb55d59f8b4'];
  for (const [index, folder] of workspaceFolders.entries()) {
    write(`${folder}/app.json`, {
      id: appIds[index], name: folder, publisher: 'Contoso', version: '1.0.0.0',
      platform: application, application, dependencies: [[core], [toolkit], [late]][index]
    });
  }
  write('Tests/.vscode/settings.json', { 'al.packageCachePath': sharedCache ? '../Extension/.alpackages' : ['custom-cache', 'additional-cache'] });
  if (seedUnrelatedPackage) {
    write('Extension/.alpackages/unrelated.app', 'keep this package');
  }
  if (linkedCache) {
    const destination = resolveWithinRoot(root, 'Extension/.alpackages');
    const junction = resolveWithinRoot(root, 'Tests/custom-cache');
    fs.symlinkSync(destination, junction, 'junction'); // nosemgrep -- paths are confined to the authorized test root
  }
  write('packages.json', [
    { publisher: 'Microsoft', name: 'System', id: '8874ed3a-0643-4247-9ced-7a7002f7135d', version: application },
    { publisher: 'Microsoft', name: 'Application', id: 'c1335042-3002-4257-bf8a-75c898ccb1b8', version: application },
    { ...core, dependencies: [shared] }, toolkit, late, shared, payroll
  ]);
  write('fake-altool.ps1', `
param([string] $command, [string] $packagePath)
if ($command -ne 'GetPackageManifest') { throw 'Unexpected ALTool command' }
Get-Content -LiteralPath $packagePath -Raw
`);
  write('invoke.ps1', `
function Get-BcContainerApp {
    [CmdletBinding()]
    param($containerName, $publisher, $appName, $appVersion, $tenant, $appFile, $credential)
    $record = @{ container = $containerName; publisher = $publisher; name = $appName; version = $appVersion; tenant = $tenant; stagingPath = $appFile }
    $record | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $PSScriptRoot 'downloads.jsonl')
    [Console]::WriteLine('TEST SYMBOL TRANSPORT START')
    Write-Host 'private-backend-symbol-detail'
    if ($containerName -eq 'symbols-test' -and $appName -eq $env:BC_TEST_WITHHELD_PACKAGE) { return }
    if ($appName -eq $env:BC_TEST_FAIL_SYMBOL) {
        Set-Content -LiteralPath $appFile -Value 'partial package' -ErrorAction Stop
        Write-Error 'private-backend-symbol-detail'
        return
    }
    $catalog = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'packages.json') -Raw | ConvertFrom-Json
    $package = $catalog | Where-Object { $_.name -eq $appName -and $_.publisher -eq $publisher -and $_.version -eq $appVersion }
    if ($null -eq $package) { throw 'Unexpected download request' }
    if ($appName -eq 'Core' -and $env:BC_TEST_CORE_PACKAGE_OVERRIDE) {
        $overrides = ConvertFrom-Json -InputObject $env:BC_TEST_CORE_PACKAGE_OVERRIDE -AsHashtable
        $package | Add-Member -NotePropertyMembers $overrides -Force
    }
    $package | Add-Member NoteProperty sourceContainer $containerName
    $package | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $appFile -ErrorAction Stop
    $appFile
}
function Write-Host {
    param($Object, [ConsoleColor] $ForegroundColor, [switch] $NoNewline)
    if ($Object -like '* failed during *.') {
        if ($ForegroundColor -ne [ConsoleColor]::Red) { throw 'Expected a red failure heading' }
        [Console]::WriteLine('Symbol operation failure heading color is Red')
    }
    Microsoft.PowerShell.Utility\\Write-Host @PSBoundParameters
}
$validatedAlToolPath = if ($env:BC_TEST_MISSING_ALTOOL -eq 'true') { '' } else { Join-Path $PSScriptRoot 'fake-altool.ps1' }
& $env:BC_TEST_OPERATION_LAUNCHER -Operation downloadWorkspaceSymbols -NonInteractive -WorkspacePath $PSScriptRoot -WorkspaceFile (Join-Path $PSScriptRoot 'fixture.code-workspace') -ValidatedAlToolPath $validatedAlToolPath
exit $LASTEXITCODE
`);

  function run({ failSymbol = '', withheldTestPackage = '', missingAlTool = false, corePackageOverride } = {}) {
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', resolveWithinRoot(root, 'invoke.ps1')], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: {
        ...process.env,
        BC_TEST_OPERATION_LAUNCHER: resolveWithinRoot(repositoryRoot, 'Invoke-BcDevToolsetOperation.ps1'),
        BC_TEST_FAIL_SYMBOL: failSymbol,
        BC_TEST_WITHHELD_PACKAGE: withheldTestPackage,
        BC_TEST_CORE_PACKAGE_OVERRIDE: corePackageOverride ? JSON.stringify(corePackageOverride) : '',
        BC_TEST_MISSING_ALTOOL: String(missingAlTool),
        BCDEVTOOLSET_ALTOOL_PATH: missingAlTool ? resolveWithinRoot(root, 'fake-altool.ps1') : ''
      }
    });
    assert.ifError(result.error);
    const attempts = exists('downloads.jsonl')
      ? read('downloads.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line)) : [];
    return { ...result, attempts };
  }

  function packages(relativePath) {
    const directory = resolveWithinRoot(root, relativePath);
    return fs.readdirSync(directory) // nosemgrep -- path is confined to the authorized test root
      .filter(name => name.endsWith('.app') && name !== 'unrelated.app')
      .map(name => JSON.parse(read(`${relativePath}/${name}`)));
  }
  function assertStagingCleaned(attempts) {
    for (const attempt of attempts) {
      const stagingFile = resolveWithinRoot(root, attempt.stagingPath);
      assert.equal(exists(path.dirname(stagingFile)), false, attempt.stagingPath);
    }
  }
  return { run, read, write, exists, packages, assertStagingCleaned };
}

function assertFailed(result) {
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Symbol operation failure heading color is Red/);
  assert.doesNotMatch(result.stdout, /private-backend-symbol-detail|DONE|Exception:|At line:|Line\s*\|/);
}

function assertSymbolProgress(result) {
  const events = result.stdout.split(/\r?\n/).filter(line => /^(?:Looking up |TEST SYMBOL TRANSPORT START$)/.test(line));
  const expected = result.attempts.flatMap(({ name, publisher, version }) => [
    `Looking up '${name}' from '${publisher}' (minimum version ${version}).`,
    'TEST SYMBOL TRANSPORT START'
  ]);
  assert.deepEqual(events, expected);
  assert.doesNotMatch(result.stdout, /private-backend-symbol-detail/);
}

function payrollWorkspace(t, { testDependencies = [payroll, toolkit], productionOverrides = {}, testFirst = false } = {}) {
  const workspace = fixture(t, { seedUnrelatedPackage: false });
  const productionManifest = JSON.parse(workspace.read('Extension/app.json'));
  const testManifest = JSON.parse(workspace.read('Tests/app.json'));
  workspace.write('Extension/app.json', { ...productionManifest, ...payroll, dependencies: [], ...productionOverrides });
  workspace.write('Tests/app.json', { ...testManifest, name: 'Payroll Test', dependencies: testDependencies });
  if (testFirst) {
    workspace.write('fixture.code-workspace', { folders: ['Tests', 'Extension', 'Later'].map(folder => ({ path: folder })) });
  }
  return workspace;
}

test('workspace operation downloads direct and transitive dependencies from each matching container into its cache', t => {
  const workspace = fixture(t);
  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /DONE/);
  assert.ok(result.attempts.some(attempt => attempt.name === 'Core' && attempt.container === 'symbols-dev' && attempt.tenant === 'dev-tenant'));
  assert.ok(result.attempts.some(attempt => attempt.name === 'Library Assert' && attempt.container === 'symbols-test' && attempt.tenant === 'test-tenant'));
  assert.ok(result.attempts.every(attempt => ['symbols-dev', 'symbols-test'].includes(attempt.container)));
  assert.deepEqual(workspace.packages('Extension/.alpackages').map(entry => entry.name).sort(), ['Application', 'Core', 'Shared', 'System']);
  assert.deepEqual(workspace.packages('Tests/custom-cache').map(entry => entry.name).sort(), ['Application', 'Library Assert', 'System']);
  assert.deepEqual(workspace.packages('Later/.alpackages').map(entry => entry.name).sort(), ['Application', 'Later Library', 'System']);
  assert.ok(workspace.packages('Extension/.alpackages').every(entry => entry.sourceContainer === 'symbols-dev'));
  assert.ok(workspace.packages('Tests/custom-cache').every(entry => entry.sourceContainer === 'symbols-test'));
  assert.equal(workspace.exists('Tests/.alpackages'), false);
  assert.equal(workspace.exists('Tests/additional-cache'), false);
  assert.equal(workspace.read('Extension/.alpackages/unrelated.app'), 'keep this package');
  assertSymbolProgress(result);
  assert.match(result.stdout, /Downloading symbols for 'Extension' from container 'symbols-dev'\.\r?\nLooking up /);
  assert.match(result.stdout, /Downloading symbols for 'Tests' from container 'symbols-test'\.\r?\nLooking up /);
  workspace.assertStagingCleaned(result.attempts);
});

test('dependency progress replaces terminal controls from transitive package metadata without changing the request', t => {
  const workspace = fixture(t);
  const dependency = { ...shared, name: 'Sha\u202Ered', publisher: 'Cont\u001Boso' };
  const catalog = JSON.parse(workspace.read('packages.json'));
  catalog.find(entry => entry.id === core.id).dependencies = [dependency];
  workspace.write('packages.json', catalog.map(entry => entry.id === shared.id ? dependency : entry));

  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.attempts.some(attempt => attempt.name === dependency.name && attempt.publisher === dependency.publisher));
  assert.match(result.stdout, /Looking up 'Sha\?red' from 'Cont\?oso' \(minimum version 23\.0\.0\.0\)\./);
  assert.doesNotMatch(result.stdout, /[\u001B\u202E]/);
});

test('workspace operation uses the sole newer Dev container when there is no baseline Dev target', t => {
  const workspace = fixture(t, { targets: defaultTargets.filter(target => target.name !== 'Development') });
  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  for (const [cache, container] of [
    ['Extension/.alpackages', 'symbols-newer'],
    ['Later/.alpackages', 'symbols-newer'],
    ['Tests/custom-cache', 'symbols-test']
  ]) {
    const packages = workspace.packages(cache);
    assert.ok(packages.length > 0);
    assert.deepEqual([...new Set(packages.map(entry => entry.sourceContainer))], [container]);
  }
});

test('a Test codeunit without a manifest Test Toolkit dependency uses the Dev container', t => {
  const workspace = payrollWorkspace(t, { testDependencies: [payroll] });
  workspace.write('Tests/src/Codeunits/PayrollTests.al', `
codeunit 50121 "Payroll Tests"
{
    Subtype = Test;
}
`);
  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Downloading symbols for 'Payroll Test' from container 'symbols-dev'/);
  assert.deepEqual(result.attempts.filter(attempt => attempt.name === payroll.name), []);
  assert.deepEqual(workspace.packages('Tests/custom-cache').map(entry => entry.sourceContainer), ['symbols-dev', 'symbols-dev']);
});

for (const [description, options] of [
  ['matching version', {}],
  ['newer version listed after the dependent project', { productionOverrides: { version: '1.1.0.0' }, testFirst: true }]
]) {
  test(`workspace operation fetches external symbols with an unpublished local dependency at a ${description}`, t => {
    const workspace = payrollWorkspace(t, options);
    const developmentCache = 'Extension/.alpackages';
    const testCache = 'Tests/custom-cache';
    const testManifest = workspace.read('Tests/app.json');
    assert.equal(workspace.exists(developmentCache), false);
    assert.equal(workspace.exists(testCache), false);
    assert.equal(workspace.exists('Tests/src'), false);

    const result = workspace.run({ withheldTestPackage: payroll.name });
    assert.deepEqual(result.attempts.filter(attempt => attempt.name === payroll.name), [], result.stdout);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /DONE/);
    assert.match(result.stdout, /Downloading symbols for 'Payroll Test' from container 'symbols-test'/);
    assert.deepEqual(result.attempts.filter(attempt => attempt.name === toolkit.name).map(attempt => attempt.container), ['symbols-test']);
    assert.deepEqual(workspace.packages(developmentCache).map(entry => [entry.name, entry.sourceContainer]).sort(), [
      ['Application', 'symbols-dev'], ['System', 'symbols-dev']
    ]);
    assert.deepEqual(workspace.packages(testCache).map(entry => [entry.name, entry.sourceContainer]).sort(), [
      ['Application', 'symbols-test'], [toolkit.name, 'symbols-test'], ['System', 'symbols-test']
    ]);
    assert.equal(workspace.read('Tests/app.json'), testManifest);
    workspace.assertStagingCleaned(result.attempts);
  });
}

test('workspace operation downloads external symbols propagated by an unpublished local dependency', t => {
  const workspace = payrollWorkspace(t, { productionOverrides: { propagateDependencies: true, dependencies: [core] } });

  const result = workspace.run({ withheldTestPackage: payroll.name });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(result.attempts.filter(attempt => attempt.name === payroll.name), []);
  assert.deepEqual(result.attempts.filter(attempt => attempt.name === core.name)
    .map(({ container, tenant }) => ({ container, tenant })), [
    { container: 'symbols-dev', tenant: 'dev-tenant' },
    { container: 'symbols-test', tenant: 'test-tenant' }
  ]);
  assert.deepEqual(workspace.packages('Extension/.alpackages').map(entry => [entry.name, entry.sourceContainer]).sort(), [
    ['Application', 'symbols-dev'], [core.name, 'symbols-dev'], [shared.name, 'symbols-dev'], ['System', 'symbols-dev']
  ]);
  assert.deepEqual(workspace.packages('Tests/custom-cache').map(entry => [entry.name, entry.sourceContainer]).sort(), [
    ['Application', 'symbols-test'], [core.name, 'symbols-test'], [toolkit.name, 'symbols-test'], [shared.name, 'symbols-test'], ['System', 'symbols-test']
  ]);
  workspace.assertStagingCleaned(result.attempts);
});

for (const [description, productionOverrides] of [
  ['a different app ID', { id: '5501fb64-2a7b-4c0f-93a4-6feb95f8a11e' }],
  ['a different publisher', { publisher: 'Other Publisher' }],
  ['a different name', { name: 'Other Name' }],
  ['a lower version', { version: '0.9.9.9' }]
]) {
  test(`workspace operation downloads a dependency when its local candidate has ${description}`, t => {
    const workspace = payrollWorkspace(t, { productionOverrides });
    const result = workspace.run();
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(result.attempts.filter(attempt => attempt.name === payroll.name)
      .map(({ publisher, container, version }) => ({ publisher, container, version })), [
      { publisher: payroll.publisher, container: 'symbols-test', version: payroll.version }
    ]);
    assert.ok(workspace.packages('Tests/custom-cache').some(entry => entry.id === payroll.id && entry.sourceContainer === 'symbols-test'));
    workspace.assertStagingCleaned(result.attempts);
  });
}

test('an explicit root-only workspace does not discover nested apps', t => {
  const workspace = fixture(t);
  workspace.write('fixture.code-workspace', { folders: [{ path: '.' }] });
  const result = workspace.run();
  assertFailed(result);
  assert.match(result.stdout, /No AL apps/);
  assert.match(result.stdout, /not started/);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
});

for (const [name, targets, diagnostic] of [
  ['missing', defaultTargets.filter(target => target.name !== 'Testing'), /Tests.*Test|Test.*Tests/],
  ['ambiguous', [...defaultTargets, { ...defaultTargets[1], name: 'Second Testing', container: 'symbols-test-2' }], /ambiguous|more than one|multiple/i]
]) {
  test(`workspace operation reports ${name} Test mapping before writing packages`, t => {
    const workspace = fixture(t, { targets });
    const result = workspace.run();
    assertFailed(result);
    assert.match(result.stdout, diagnostic);
    assert.match(result.stdout, /configur/i);
    assert.match(result.stdout, /not started|no (?:symbol|package|cache)/i);
    assert.deepEqual(result.attempts, []);
    assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
  });
}

test('workspace operation rejects a cache shared by different containers before downloading', t => {
  const workspace = fixture(t, { sharedCache: true });
  const result = workspace.run();
  assertFailed(result);
  assert.match(result.stdout, /cache/i);
  assert.match(result.stdout, /symbols-dev/);
  assert.match(result.stdout, /symbols-test/);
  assert.match(result.stdout, /al\.packageCachePath/);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
});

test('workspace operation rejects a linked cache before downloading or writing through it', t => {
  const workspace = fixture(t, { linkedCache: true });
  const result = workspace.run();
  assertFailed(result);
  assert.match(result.stdout, /link|reparse point/i);
  assert.match(result.stdout, /al\.packageCachePath/);
  assert.match(result.stdout, /not started/);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
});

test('workspace operation rejects a Windows reserved device cache path before requests', { skip: process.platform !== 'win32' }, t => {
  const workspace = fixture(t);
  const device = path.join(path.parse(os.tmpdir()).root, 'NUL');
  workspace.write('Tests/.vscode/settings.json', { 'al.packageCachePath': device });
  const result = workspace.run();
  assertFailed(result);
  assert.match(result.stdout, /device paths|reserved device/i);
  assert.match(result.stdout, /al\.packageCachePath/);
  assert.match(result.stdout, /not started/);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
});

test('workspace operation preserves an unrelated cached package with a colliding filename', t => {
  const workspace = fixture(t);
  const cache = 'Extension/.alpackages';
  const collision = `${cache}/Contoso_Core_${application}.app`;
  const unrelatedPackage = { ...core, id: late.id };
  workspace.write(collision, unrelatedPackage);
  const result = workspace.run();
  assertFailed(result);
  assert.match(result.stdout, /cache destination validation/);
  assert.match(result.stdout, /al\.packageCachePath|inspect the cache/i);
  assert.match(result.stdout, /Packages written for this app: 0/);
  assert.deepEqual(workspace.packages(cache), [unrelatedPackage]);
  assert.equal(workspace.exists('Tests/custom-cache'), false);
  workspace.assertStagingCleaned(result.attempts);
});

test('workspace operation refreshes the same package and preserves unrelated cached packages', t => {
  const workspace = fixture(t);
  const packagePath = `Extension/.alpackages/Contoso_Core_${application}.app`;
  workspace.write(packagePath, { ...core, sourceContainer: 'stale-container' });
  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(workspace.read(packagePath)), { ...core, dependencies: [shared], sourceContainer: 'symbols-dev' });
  assert.equal(workspace.read('Extension/.alpackages/unrelated.app'), 'keep this package');
  workspace.assertStagingCleaned(result.attempts);
});

for (const [description, corePackageOverride] of [
  ['different app ID', { id: late.id }],
  ['lower version', { version: '22.9.9.9' }]
]) {
  test(`workspace operation rejects a downloaded package with a ${description}`, t => {
    const workspace = fixture(t);
    const result = workspace.run({ corePackageOverride });
    assertFailed(result);
    assert.match(result.stdout, /failed during downloaded symbol validation/);
    assert.match(result.stdout, /different identity or a lower version/);
    assert.match(result.stdout, /Verify the dependency publisher, name and required version/);
    assert.match(result.stdout, /Packages written for this app: 0/);
    assert.match(result.stdout, /Remaining apps were not processed/);
    assert.ok(result.attempts.some(attempt => attempt.name === 'Core' && attempt.container === 'symbols-dev'));
    assert.ok(result.attempts.every(attempt => attempt.container === 'symbols-dev' && attempt.name !== 'Later Library'));
    assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
    assert.equal(workspace.read('Extension/.alpackages/unrelated.app'), 'keep this package');
    assert.equal(workspace.exists('Tests/custom-cache'), false);
    assert.equal(workspace.exists('Later/.alpackages'), false);
    workspace.assertStagingCleaned(result.attempts);
  });
}

test('a nonterminating download error reports partial completion and skips later apps', t => {
  const workspace = fixture(t);
  const result = workspace.run({ failSymbol: 'Library Assert' });
  assertFailed(result);
  assert.match(result.stdout, /failed during symbol package download/);
  assert.match(result.stdout, /app 'Tests' from container 'symbols-test'/);
  assert.match(result.stdout, /check|verif|inspect/i);
  assert.match(result.stdout, /Completed apps: 1/);
  assert.match(result.stdout, /Packages written for this app: 0/);
  assert.match(result.stdout, /Remaining apps were not processed/);
  assert.ok(result.attempts.some(attempt => attempt.name === 'Library Assert' && attempt.container === 'symbols-test'));
  assert.ok(result.attempts.every(attempt => attempt.name !== 'Later Library'));
  assert.ok(workspace.packages('Extension/.alpackages').some(entry => entry.name === 'Core'));
  assert.equal(workspace.exists('Later/.alpackages'), false);
  assertSymbolProgress(result);
  workspace.assertStagingCleaned(result.attempts);
});

test('a missing Payroll dependency from the Test container fails even when cached and available from Dev', t => {
  const workspace = payrollWorkspace(t, { productionOverrides: { version: '0.9.9.9' } });
  const cache = 'Tests/custom-cache';
  const packagePath = `${cache}/${payroll.publisher}_${payroll.name}_${payroll.version}.app`;
  const cachedPackage = { ...payroll, sourceContainer: 'stale-container' };
  workspace.write(packagePath, cachedPackage);

  const result = workspace.run({ withheldTestPackage: payroll.name });
  assertFailed(result);
  assert.match(result.stdout, /app 'Payroll Test' from container 'symbols-test'/);
  assert.match(result.stdout, /did not (?:return|produce|create|write)\b.*(?:package|file)/i);
  assert.match(result.stdout, /Required symbol: 'Payroll' from 'Contoso', minimum version 1\.0\.0\.0\./);
  assert.match(result.stdout, /Verify the dependency publisher, name and required version/);
  assert.match(result.stdout, /Completed apps: 1\./);
  assert.match(result.stdout, /Packages written for this app: 0/);
  assert.match(result.stdout, /Remaining apps were not processed/);
  assert.deepEqual(result.attempts.filter(attempt => attempt.name === payroll.name).map(attempt => attempt.container), ['symbols-test']);
  assert.deepEqual(workspace.packages(cache), [cachedPackage]);
  assert.equal(workspace.exists('Later/.alpackages'), false);
  workspace.assertStagingCleaned(result.attempts);
});

test('a missing validated ALTool fails with recovery guidance even when a tool path is inherited', t => {
  const workspace = fixture(t);
  const result = workspace.run({ missingAlTool: true });
  assertFailed(result);
  assert.match(result.stdout, /ALTool is unavailable/);
  assert.match(result.stdout, /Install or repair the Microsoft AL Language extension/);
  assert.match(result.stdout, /not started/);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(workspace.packages('Extension/.alpackages'), []);
});
