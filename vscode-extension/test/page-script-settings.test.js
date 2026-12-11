'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const vm = require('node:vm');
const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const repositoryRoot = authorizeRoot(path.resolve(__dirname, '../..'), 'Repository root');
const extensionPath = resolveWithinRoot(repositoryRoot, 'vscode-extension', 'extension.js');
const extensionSource = fs.readFileSync(extensionPath, 'utf8'); // nosemgrep -- fixed extension source validated within the authorized repository root
const operations = require('../../operations/operations.json');
const localKeys = ['recordingsPath', 'pageScriptTestResultsPath'];

function addGitApplicationPath(env, alias) {
  const command = 'Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -ExpandProperty Source';
  const lookup = environment => {
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      env: environment, encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim().split(/\r?\n/);
  };
  const [gitPath] = lookup(env);
  const gitDirectory = authorizeRoot(path.dirname(gitPath), 'Git application directory');
  fs.symlinkSync(gitDirectory, alias, 'junction'); // nosemgrep -- the test creates an alias inside its authorized fixture to the installed Git application directory
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  const updated = { ...env, [pathKey]: [gitDirectory, alias, env[pathKey]].join(path.delimiter) };
  const candidates = lookup(updated).map(file => path.normalize(file));
  assert.ok(candidates.includes(path.normalize(gitPath)), 'PowerShell finds the installed Git application');
  assert.ok(candidates.includes(path.join(alias, path.basename(gitPath))), 'PowerShell finds a second Git application through the PATH alias');
  return updated;
}

const replayStub = `
const fs = require('node:fs');
const path = require('node:path');
const pattern = process.env.bc_player_tests;
const [resultDir, startAddress] = process.argv.slice(2);
// bc-replay's glob library supports brace expansion over absolute paths.
const patterns = pattern.startsWith('{') && pattern.endsWith('}') ? pattern.slice(1, -1).split(',') : [pattern];
const files = [...new Set(patterns.flatMap(entry => fs.globSync(path.normalize(entry))))];
const recordings = files.map(file => fs.readFileSync(file, 'utf8').trim());
const usingTargetCredentials = process.env.BC_USER === 'fixture-user' && process.env.BC_PASSWORD === 'fixture-password';
console.log('REPLAY ' + JSON.stringify({ recordings, resultDir, startAddress, usingTargetCredentials, cwd: process.cwd() }));
if (!files.length) process.exit(1);
fs.writeFileSync(path.join(resultDir, 'replay-result.json'), JSON.stringify(recordings));
if (startAddress.includes(process.env.BC_PAGE_TEST_FAIL_HOST || 'unused-host')) process.exit(17);
`;

const boundaryStubs = `
function Request-TestExecutionContainerSelection {
    param($settingsJSON, $BaselineApplicationVersion, $Suite)
    Write-Host 'TARGET SELECTION'
    $targets = @(
        [pscustomobject]@{Platform='26.0.0.0'; Configuration=[pscustomobject]@{name='Test 26';container='bc26';serverType='Container'}}
    )
    if ($Suite -eq 'Compatibility') {
        $targets += [pscustomobject]@{Platform='27.1.0.0'; Configuration=[pscustomobject]@{name='Test 27';container='bc27';serverType='Container'}}
    }
    [pscustomobject]@{Targets=$targets}
}
if ($env:BC_PAGE_TEST_PREPARATION_FAILURE) {
    function Get-Process {
        param([string]$Name)
        if ($Name -eq 'dockerd') { [pscustomobject]@{ ProcessName='dockerd' } }
    }
    function docker {
        if ($env:BC_PAGE_TEST_PREPARATION_FAILURE -eq 'engine' -and $args[0] -eq 'info') {
            Write-Host 'DOCKER ENGINE PROBE'
            $global:LASTEXITCODE = 17
            return 'unreviewed-docker-backend-payload'
        }
        if ($args[0] -ne 'version') { throw 'Unexpected Docker command' }
        Write-Host 'DOCKER VERSION PROBE'
        $global:LASTEXITCODE = 0
        $dockerOS = if ($env:BC_PAGE_TEST_PREPARATION_FAILURE -eq 'linux') { 'linux' } else { 'windows' }
        "$dockerOS/28.1.1/28.1.1"
    }
    function New-TestExecutionContainerIfMissing {
        if ($env:BC_PAGE_TEST_PREPARATION_FAILURE -ne 'linux') { return $false }
        Write-Host 'CONTAINER PREPARATION CONTINUED'
        throw 'Unexpected container creation attempt'
    }
    if ($env:BC_PAGE_TEST_PREPARATION_FAILURE -ne 'engine') {
        function Ensure-ConfiguredContainers {}
    }
    function Get-ConfiguredContainerState {
        Write-Host 'CONTAINER STATE PROBE'
        @{ Status='exited' }
    }
    function Assert-BcTestContainerPlatform {
        Write-Host 'CONTAINER PREPARATION CONTINUED'
        throw 'Unexpected platform check'
    }
} else {
    function Initialize-TestExecutionContainer {
        param($scriptPath, $settingsJSON, $workspaceJSON, $Selection)
        Write-Host "PREPARE TARGET $($Selection.Configuration.container)"
        $targetSettings = Copy-BcDevToolsetPsObject -InputObject $settingsJSON
        $targetSettings.configurations = @($Selection.Configuration)
        $targetSettings | Add-Member -NotePropertyName bcDevToolsetActualPlatformVersion -NotePropertyValue $Selection.Platform
        $targetSettings
    }
}
function Test-DockerContainerExists { $true }
function Get-BcContainerUrl { param($containerName) "http://$containerName/BC/" }
function Get-BcConfigurationCredentialValues { @{User='fixture-user'; Password='fixture-password'} }
function npm { $global:LASTEXITCODE = 0; $env:BC_PAGE_TEST_PACKAGE_ROOT }
function node {
    if ($args[0] -eq '--version') { $global:LASTEXITCODE = 0; return 'v24.0.0' }
    & $env:BC_PAGE_TEST_NODE @args
}
function replay {
    $values = @{}
    for ($index = 0; $index -lt $args.Count; $index++) {
        $argument = $args[$index]
        if ($argument -eq '-Headed') { continue }
        $index++
        $values[$argument] = $args[$index]
    }
    # Replay.ps1 passes its glob to Playwright through the environment.
    # A native argument would let PowerShell expand it first on Linux.
    $previousPattern = $env:bc_player_tests
    try {
        $env:bc_player_tests = $values['-Tests']
        & node $env:BC_PAGE_TEST_REPLAY_STUB $values['-ResultDir'] $values['-StartAddress']
    } finally {
        $env:bc_player_tests = $previousPattern
    }
    if ($env:BC_PAGE_TEST_THROW_ON_FAILURE -eq 'true' -and $LASTEXITCODE -ne 0) {
        throw 'Unreviewed replay wrapper error after native failure'
    }
}
`;

function fixture(t, {
  shared = {}, legacy = {}, project = {}, repo = {}, files = {}, noLocalSettings = false,
  folders = [{ path: 'Sales/Sales.Tests' }], workspaceLocation = 'Sales.code-workspace',
  initializeGit = false, includeReplayPackage = true, gitOrigin, temporaryDirectory = os.tmpdir(),
} = {}) {
  const tempRoot = authorizeRoot(temporaryDirectory, 'Temporary directory');
  const ownedRoot = fs.mkdtempSync(resolveWithinRoot(tempRoot, 'bc-page-settings-'));
  // Windows may supply an 8.3 temp path while PowerShell and replay report its physical spelling.
  const root = authorizeRoot(fs.realpathSync.native(ownedRoot), 'Page scripting test fixture'); // nosemgrep -- canonicalizes the owned mkdtemp directory before deriving contained child paths
  t.after(() => fs.rmSync(root, { force: true, recursive: true })); // nosemgrep -- test owns the normalized temporary root
  const at = (...segments) => resolveWithinRoot(root, ...segments);
  const write = (relative, content) => {
    const file = at(relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); // nosemgrep -- fixture path is inside the authorized temporary root
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); // nosemgrep -- fixture path is inside the authorized temporary root
  };
  const read = relative => JSON.parse(fs.readFileSync(at(relative), 'utf8')); // nosemgrep -- fixture path is inside the authorized temporary root
  const runtime = at('runtime');
  const workspaceFile = at('repo', workspaceLocation);
  const workspace = path.dirname(workspaceFile);
  fs.cpSync(path.join(repositoryRoot, 'common'), at('runtime/common'), { recursive: true }); // nosemgrep -- fixed source and contained test destination
  for (const relative of ['Invoke-BcDevToolsetOperation.ps1', 'operations/operations.json',
    'operations/Invoke-PageScriptTests.ps1', 'operations/Invoke-CompatibilityPageScriptTests.ps1']) {
    write(path.join('runtime', relative), fs.readFileSync(resolveWithinRoot(repositoryRoot, relative), 'utf8')); // nosemgrep -- repository source is contained
  }
  fs.appendFileSync(at('runtime/common/TestMgt.ps1'), boundaryStubs); // nosemgrep -- fixed test-owned path
  write('runtime/operations/BuildAllApps.ps1', "param([switch]$SkipOperationUI)\nWrite-Host 'BUILD ATTEMPT'");
  write('replay-stub.cjs', replayStub);
  fs.mkdirSync(at('npm'), { recursive: true }); // nosemgrep -- package root is inside the test-owned fixture
  if (includeReplayPackage) write('npm/@microsoft/bc-replay/package.json', {});
  write('repo/.github/AL-Go-Settings.json', repo);
  if (initializeGit || gitOrigin) {
    const initialized = spawnSync('git', ['init', '--quiet'], { cwd: at('repo'), encoding: 'utf8', windowsHide: true });
    assert.ifError(initialized.error);
    assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout);
  }
  if (gitOrigin) {
    const configured = spawnSync('git', ['remote', 'add', 'origin', gitOrigin], {
      cwd: at('repo'), encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(configured.error);
    assert.equal(configured.status, 0, configured.stderr || configured.stdout);
  }
  for (const [name, settings] of Object.entries({ Sales: project, Unrelated: { pageScriptingTests: ['other.yml'] } })) {
    write(`repo/${name}/.AL-Go/settings.json`, settings);
    write(`repo/${name}/${name}.Tests/app.json`, { application: '26.0.0.0' });
  }
  write('repo/Unrelated/other.yml', 'unrelated');
  write('repo/shared/recordings/shared.yml', 'shared');
  write('repo/local/recordings/local.yml', 'legacy');
  for (const relative of ['repo/shared/results', 'repo/local/results']) {
    fs.mkdirSync(at(relative), { recursive: true }); // nosemgrep -- fixture path is inside the authorized temporary root
  }
  const settingsPath = at('repo/.bcdevtoolset/settings.json');
  if (!noLocalSettings) {
    write('repo/.bcdevtoolset/settings.json', { configurations: [], ...legacy });
  }
  write(path.join('repo', workspaceLocation), {
    folders,
    settings: { bcDevToolset: shared }
  });
  for (const [relative, content] of Object.entries(files)) write(`repo/${relative}`, content);

  async function run({
    mcp = false, compatibility = false, failHost = '', throwOnReplayFailure = false, useWorkspaceCwd = true,
    workflow = 'localDevEnv', actor = 'fixture-user', alGoEnvSettings,
    githubRepository = '', preparationFailure = '', multipleGitApplications = false,
  } = {}) {
    const quotePowerShellArgument = value => `'${String(value).replaceAll("'", "''")}'`;
    const resultPath = at('mcp.json');
    const transcriptPath = at('mcp-transcript.txt');
    let command;
    const context = {
      path, process, quotePowerShellArgument,
      getWorkspacePath: () => workspace,
      getOperationBridgePath: () => at('runtime/Invoke-BcDevToolsetOperation.ps1'),
      getConfiguration: () => ({ get: () => undefined }),
      getWorkspaceFileName: () => workspaceFile,
      getConfigPath: () => path.dirname(settingsPath),
      resolveWorkspaceBasePath: () => undefined,
      operationsRequiringAlTool: new Set(),
      getShortcutMode: () => '',
      getHostHelperFolder: () => '',
      mcpBridgeUrl: 'http://127.0.0.1:1',
      mcpBridgeToken: 'test-token',
      mcpBridgeInstanceId: 'test-fixture',
      bridgeIdentity: { protocolVersion: 2 },
      bcDataRuntime: undefined,
      createMcpCapturePaths: () => ({ sessionId: 'test-session', resultPath, transcriptPath }),
      getOrCreateMcpPromptSession: () => ({}),
      normalizeMcpPromptAnswers: answers => answers,
      touchMcpPromptSession: () => {},
      getOperationTerminal: () => ({ sendText: value => { command = value; } }),
      getPowerShellTerminalName: () => 'page script test terminal',
      waitForTerminalShellIntegration: async () => undefined,
      waitForMcpCaptureResult: async () => undefined,
    };
    const operationId = compatibility ? 'invokeCompatibilityPageScriptTests' : 'invokePageScriptTests';
    const build = extensionSource.match(/^function buildOperationTerminalCommand\([^]*?\n}/m)[0];
    const capture = extensionSource.match(/^function buildMcpCapturedPowerShellCommand\([^]*?\n}/m)[0];
    const entryPoint = mcp ? 'executeOperationInTerminalForMcp' : 'executeOperation';
    const entry = extensionSource.match(new RegExp(`^async function ${entryPoint}\\([^]*?\\n}`, 'm'))[0];
    const launch = vm.runInNewContext(`${capture}\n${build}\n(${entry})`, context);
    const operation = operations.find(candidate => candidate.id === operationId);
    await launch(operation, runtime);
    assert.ok(command, 'The launch path dispatched a PowerShell command');
    const shellHarness = `
      $ErrorActionPreference = 'Stop'
      function Clear-Host {}
      function Write-Host {
        param($Object, [ConsoleColor]$ForegroundColor, [switch]$NoNewline)
        if ($Object -match ' failed during ') {
          [Console]::WriteLine("FAILURE HEADING COLOR: $ForegroundColor")
        }
        Microsoft.PowerShell.Utility\\Write-Host @PSBoundParameters
      }
      $startingLocation = (Get-Location).ProviderPath
      $startingUser = $env:BC_USER
      $startingPassword = $env:BC_PASSWORD
    `;
    const commandWithExit = `${shellHarness}
      try { ${command} } finally {
        $state = [pscustomobject]@{
          locationRestored = (Get-Location).ProviderPath -eq $startingLocation
          userRestored = $env:BC_USER -ceq $startingUser
          passwordRestored = $env:BC_PASSWORD -ceq $startingPassword
        } | ConvertTo-Json -Compress
        [Console]::WriteLine("CLEANUP $state")
      }
      exit $LASTEXITCODE
    `;
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', commandWithExit], {
      cwd: useWorkspaceCwd ? workspace : runtime, encoding: 'utf8', windowsHide: true, timeout: 20000,
      env: {
        ...(multipleGitApplications ? addGitApplicationPath(process.env, at('git-path-alias')) : process.env),
        BCDEVTOOLSET_TEST_SUITE: '',
        ALGoOrgSettings: '',
        ALGoRepoSettings: '',
        ALGoEnvSettings: alGoEnvSettings ? JSON.stringify(alGoEnvSettings) : '',
        ALGoEnvName: '',
        GITHUB_WORKFLOW: workflow,
        GITHUB_ACTOR: actor,
        GITHUB_REPOSITORY: githubRepository,
        BC_USER: 'original-test-user',
        BC_PASSWORD: 'original-test-password',
        BC_PAGE_TEST_NODE: process.execPath,
        BC_PAGE_TEST_PACKAGE_ROOT: at('npm'),
        BC_PAGE_TEST_REPLAY_STUB: at('replay-stub.cjs'),
        BC_PAGE_TEST_FAIL_HOST: failHost,
        BC_PAGE_TEST_THROW_ON_FAILURE: String(throwOnReplayFailure),
        BC_PAGE_TEST_PREPARATION_FAILURE: preparationFailure,
      }
    });
    assert.ifError(result.error);
    const invocations = [...result.stdout.matchAll(/^REPLAY (.+)$/gm)].map(([, line]) => JSON.parse(line));
    const cleanupOutput = result.stdout.match(/^CLEANUP (.+)$/m);
    const cleanup = cleanupOutput ? JSON.parse(cleanupOutput[1]) : undefined;
    let captured;
    if (mcp) {
      const readCapture = extensionSource.match(/^function readMcpCaptureResult\([^]*?\n}/m)[0];
      const cleanTranscript = extensionSource.match(/^function cleanPowerShellTranscript\([^]*?\n}/m)[0];
      const readMcpCaptureResult = vm.runInNewContext(`${cleanTranscript}\n(${readCapture})`, {
        readTextFileIfExists: file => fs.readFileSync(resolveWithinRoot(root, file), 'utf8'), // nosemgrep -- file is contained by test-owned capture root
        readJsonFileIfExists: () => undefined,
        assertMcpCapturePath: file => resolveWithinRoot(root, file),
        redactContainerHelperCommandLines: text => text,
        stripAnsi: text => text,
      });
      captured = readMcpCaptureResult(operation, 'test terminal', { resultPath, transcriptPath });
    }
    return { ...result, invocations, captured, cleanup };
  }

  return { at, read, run };
}

function assertReplay(result, recordings, resultDir) {
  assert.equal(result.captured?.exitCode ?? result.status, 0, result.stdout + result.stderr);
  assert.equal(result.invocations.length, 1, result.stdout);
  assert.deepEqual(result.invocations[0].recordings.sort(), recordings.sort());
  assert.equal(path.normalize(result.invocations[0].resultDir), resultDir);
}

const sharedPaths = { recordingsPath: 'shared/recordings', pageScriptTestResultsPath: 'shared/results' };
const legacyPaths = { recordingsPath: 'local/recordings', pageScriptTestResultsPath: 'local/results' };

test('fixture paths resolve a temporary directory alias before replay compares exact results paths', async t => {
  const tempRoot = authorizeRoot(os.tmpdir(), 'Temporary directory');
  const ownedParent = fs.mkdtempSync(resolveWithinRoot(tempRoot, 'bc-page-settings-alias-'));
  const parent = authorizeRoot(fs.realpathSync.native(ownedParent), 'Owned temporary alias fixture'); // nosemgrep -- canonicalizes only the owned mkdtemp directory
  t.after(() => fs.rmSync(parent, { force: true, recursive: true })); // nosemgrep -- test owns this temporary parent and its children
  const physicalDirectory = resolveWithinRoot(parent, 'physical-temp');
  const alias = resolveWithinRoot(parent, 'alias-temp');
  fs.mkdirSync(physicalDirectory); // nosemgrep -- directory is contained in the owned temporary parent
  fs.symlinkSync(physicalDirectory, alias, 'junction'); // nosemgrep -- the target and alias are contained in the owned temporary parent

  const f = fixture(t, { shared: sharedPaths, temporaryDirectory: alias });
  assert.equal(path.dirname(f.at()), physicalDirectory);
  assertReplay(await f.run(), ['shared'], f.at('repo/shared/results'));
});

for (const mcp of [false, true]) {
  const caller = mcp ? 'MCP terminal capture' : 'VS Code terminal command';
  test(`${caller} replays the owning project's effective recording selection and uses shared output`, async t => {
    const f = fixture(t, {
      shared: sharedPaths,
      legacy: legacyPaths,
      repo: { pageScriptingTests: ['repo.yml'] },
      project: { pageScriptingTests: ['Sales.Tests/recordings/only-*.yml', 'series', 'single (approved).yml', 'series/one.yml'] },
      files: {
        'Sales/repo.yml': 'inherited',
        'Sales/Sales.Tests/recordings/only-a.yml': 'test-app',
        'Sales/Sales.Tests/recordings/excluded.yml': 'excluded',
        'Sales/series/one.yml': 'directory',
        'Sales/series/nested/excluded.yml': 'nested-excluded',
        'Sales/single (approved).yml': 'file',
      }
    });
    assertReplay(await f.run({ mcp }), ['directory', 'file', 'inherited', 'test-app'], f.at('repo/shared/results'));
  });

  test(`${caller} reports an unmatched configured selection and stops before build and replay`, async t => {
    const f = fixture(t, { shared: sharedPaths, project: { pageScriptingTests: ['Sales.Tests/missing/*.yml'] } });
    const result = await f.run({ mcp });
    assert.equal(result.captured?.exitCode ?? result.status, 1, result.stderr || result.stdout);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
    assert.match(result.stdout, /failed during/i);
    if (mcp) {
      assert.equal(result.captured.status, 'failed');
      assert.match(result.captured.output, /pageScriptingTests/);
    }
    assert.match(result.stdout, /pageScriptingTests/);
    assert.match(result.stdout, /Sales\/|Sales\\|['"]Sales['"]/);
    assert.match(result.stdout, /(?:matched|found) no (?:\.yml |recording )?files/i);
    assert.match(result.stdout, /(?:correct|update|edit|change|point).*(?:pageScriptingTests|path|specification|setting|\.yml)/i);
    assert.match(result.stdout, /(?:no .* (?:started|run)|(?:build|replay).*did not start|before .*replay)/i);
    assert.doesNotMatch(result.stdout, /TARGET SELECTION|BUILD ATTEMPT|PREPARE TARGET|REPLAY |DONE|Exception:|At line:/);
  });
}

test('invalid shared recording path fails with the shared setting and no legacy fallback', async t => {
  const f = fixture(t, {
    shared: { ...sharedPaths, recordingsPath: 'shared/missing' },
    legacy: legacyPaths
  });
  const result = await f.run();
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /settings\.bcDevToolset\.recordingsPath.*shared workspace.*does not exist/i);
  assert.match(result.stdout, /Set .*recordingsPath.*existing.*directory/i);
  assert.doesNotMatch(result.stdout, /TARGET SELECTION|BUILD ATTEMPT|PREPARE TARGET|REPLAY |DONE/);
});

for (const [name, shared, legacy, recordings, output] of [
  ['shared workspace paths alone', sharedPaths, {}, ['shared'], 'shared'],
  ['existing legacy local paths alone', {}, legacyPaths, ['legacy'], 'local'],
  ['shared recording path and legacy results path', { recordingsPath: sharedPaths.recordingsPath }, legacyPaths, ['shared'], 'local'],
  ['legacy recording path and shared results path', { pageScriptTestResultsPath: sharedPaths.pageScriptTestResultsPath }, legacyPaths, ['legacy'], 'shared'],
]) {
  test(`replay uses ${name}`, async t => {
    const f = fixture(t, { shared, legacy });
    assertReplay(await f.run({ useWorkspaceCwd: name !== 'shared workspace paths alone' }), recordings, f.at('repo', output, 'results'));
  });
}

test('explicitly configured legacy junctions remain valid recording and results roots', async t => {
  const f = fixture(t, {
    legacy: { recordingsPath: 'local/recordings-link', pageScriptTestResultsPath: 'local/results-link' },
  });
  fs.symlinkSync(f.at('repo/local/recordings'), f.at('repo/local/recordings-link'), 'junction'); // nosemgrep -- both paths are in the test-owned fixture
  fs.symlinkSync(f.at('repo/local/results'), f.at('repo/local/results-link'), 'junction'); // nosemgrep -- both paths are in the test-owned fixture
  assertReplay(await f.run(), ['legacy'], f.at('repo/local/results'));
  assert.deepEqual(f.read('repo/local/results/replay-result.json'), ['legacy']);
});

test('an exact recording filename containing braces and a comma reaches replay', async t => {
  const recording = 'Choice{North,South}.yml';
  const f = fixture(t, {
    shared: sharedPaths,
    project: { pageScriptingTests: [recording] },
    files: { [`Sales/${recording}`]: 'exact record' },
  });
  assertReplay(await f.run(), ['exact record'], f.at('repo/shared/results'));
});

test('project overwriteSettings replaces the inherited array before recording resolution', async t => {
  const f = fixture(t, {
    shared: sharedPaths,
    repo: { pageScriptingTests: ['absent-inherited.yml'] },
    project: { overwriteSettings: ['pageScriptingTests'], pageScriptingTests: ['project.yml'] },
    files: { 'Sales/project.yml': 'project' }
  });
  assertReplay(await f.run(), ['project'], f.at('repo/shared/results'));
});

test('a workspace spanning two AL-Go projects resolves each project from its own root', async t => {
  const f = fixture(t, {
    shared: sharedPaths,
    project: { pageScriptingTests: ['recording.yml'] },
    folders: [{ path: 'Sales/Sales.Tests' }, { path: 'Unrelated/Unrelated.Tests' }],
    files: { 'Sales/recording.yml': 'sales' },
  });
  assertReplay(await f.run(), ['sales', 'unrelated'], f.at('repo/shared/results'));
});

test('a nested workspace finds its Git root when PATH has multiple Git applications', async t => {
  const f = fixture(t, {
    initializeGit: true,
    workspaceLocation: 'Sales/Sales.code-workspace',
    folders: [{ path: 'Sales.Tests' }],
    shared: { recordingsPath: 'recordings', pageScriptTestResultsPath: 'results' },
    repo: { pageScriptingTests: ['repo-recording.yml'] },
    files: {
      'Sales/repo-recording.yml': 'inherited from Git root',
      'Sales/recordings/fallback.yml': 'workspace fallback',
      'Sales/results/.gitkeep': '',
    }
  });
  assertReplay(await f.run({ useWorkspaceCwd: false, multipleGitApplications: true }),
    ['inherited from Git root'], f.at('repo/Sales/results'));
});

test('effective AL-Go settings apply matching project and workflow conditions from repository settings', async t => {
  const f = fixture(t, {
    shared: sharedPaths,
    repo: {
      conditionalSettings: [
        { projects: ['Unrelated'], settings: { pageScriptingTests: ['unrelated.yml'] } },
        { projects: ['Sales'], workflows: ['Other'], settings: { pageScriptingTests: ['wrong-workflow.yml'] } },
        { projects: ['Sales'], workflows: ['CI/CD'], settings: { pageScriptingTests: ['conditional.yml'] } },
      ]
    },
    files: { 'Sales/conditional.yml': 'conditional' }
  });
  assertReplay(await f.run({ workflow: 'CI/CD' }), ['conditional'], f.at('repo/shared/results'));
});

for (const [source, githubRepository, gitOrigin] of [
  ['GitHub workspace context', 'contoso/Sales', undefined],
  ['local Git origin', '', 'https://github.com/owner/Sales.git'],
]) {
  test(`AL-Go matches a short repository-name condition from ${source}`, async t => {
    const f = fixture(t, {
      shared: sharedPaths,
      gitOrigin,
      repo: {
        conditionalSettings: [
          { repositories: ['Other'], settings: { pageScriptingTests: ['unrelated.yml'] } },
          { repositories: ['Sales'], settings: { pageScriptingTests: ['selected.yml'] } },
        ]
      },
      files: { 'Sales/selected.yml': 'short repository selection' },
    });
    assertReplay(await f.run({ githubRepository }), ['short repository selection'], f.at('repo/shared/results'));
  });
}

test('ALGoEnvSettings supplies AL-Go recording selection without an environment name', async t => {
  const f = fixture(t, {
    shared: sharedPaths,
    files: { 'Sales/environment.yml': 'environment selection' },
  });
  const result = await f.run({ alGoEnvSettings: { pageScriptingTests: ['environment.yml'] } });
  assertReplay(result, ['environment selection'], f.at('repo/shared/results'));
});

test('AL-Go uses a valid user settings filename containing spaces', async t => {
  const actor = 'Fixture User';
  const f = fixture(t, {
    shared: sharedPaths,
    files: {
      [`Sales/.AL-Go/${actor}.settings.json`]: { pageScriptingTests: ['user.yml'] },
      'Sales/user.yml': 'user selection',
    }
  });
  const result = await f.run({ actor });
  assertReplay(result, ['user selection'], f.at('repo/shared/results'));
});

test('an AL-Go overwrite to an empty list falls back to the shared selection', async t => {
  const f = fixture(t, {
    shared: sharedPaths,
    repo: { pageScriptingTests: ['absent-inherited.yml'] },
    project: { overwriteSettings: ['pageScriptingTests'], pageScriptingTests: [] },
  });
  assertReplay(await f.run(), ['shared'], f.at('repo/shared/results'));
});

for (const setting of [null, 'single.yml']) {
  test(`an invalid AL-Go selection (${JSON.stringify(setting)}) fails before target access`, async t => {
    const f = fixture(t, { shared: sharedPaths, project: { pageScriptingTests: setting } });
    const result = await f.run();
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /pageScriptingTests/);
    assert.match(result.stdout, /array|list/i);
    assert.doesNotMatch(result.stdout, /TARGET SELECTION|BUILD ATTEMPT|PREPARE TARGET|REPLAY |DONE/);
  });
}

for (const specification of ['../Unrelated/other.yml', 'Sales.Tests/../`../Unrelated/other.yml']) {
  test(`project recording specification ${specification} cannot escape the owning root`, async t => {
    const f = fixture(t, { shared: sharedPaths, project: { pageScriptingTests: [specification] } });
    const result = await f.run();
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stdout, /pageScriptingTests/);
    assert.match(result.stdout, /project.*root|within.*project|outside.*project/i);
    assert.doesNotMatch(result.stdout, /TARGET SELECTION|BUILD ATTEMPT|PREPARE TARGET|REPLAY |DONE/);
  });
}

test('project recording selection rejects a junction that escapes the owning project', async t => {
  const f = fixture(t, { shared: sharedPaths, project: { pageScriptingTests: ['redirected/*.yml'] } });
  fs.symlinkSync(f.at('repo/Unrelated'), f.at('repo/Sales/redirected'), 'junction'); // nosemgrep -- both paths are in the test-owned fixture
  const result = await f.run();
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /pageScriptingTests/);
  assert.match(result.stdout, /(?:junction|link|outside|escape|physical files and directories)/i);
  assert.doesNotMatch(result.stdout, /TARGET SELECTION|BUILD ATTEMPT|PREPARE TARGET|REPLAY |DONE/);
});

test('compatibility targets retain independent results and a failed replay outcome', async t => {
  const f = fixture(t, { shared: sharedPaths });
  const result = await f.run({ compatibility: true, failHost: 'bc27' });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /Test 26.*passed/i);
  assert.match(result.stdout, /Test 27.*failed/i);
  assert.match(result.stdout, /replay exit code 17/i);
  assert.match(result.stdout, /Check the Playwright output and page script test results in .*BC-27\.1\.0\.0.*before retrying/i);
  assert.doesNotMatch(result.stdout, /DONE|Exception:|At line:/);
  assert.equal(result.invocations.length, 2, result.stderr || result.stdout);
  for (const [index, platform] of ['26.0.0.0', '27.1.0.0'].entries()) {
    const relative = `repo/shared/results/BC-${platform}`;
    assert.equal(path.normalize(result.invocations[index].resultDir), f.at(relative));
    assert.deepEqual(f.read(`${relative}/replay-result.json`), ['shared']);
  }
});

test('failed replay restores credentials and location and does not run later batches', async t => {
  // Use enough exact paths to exceed the replay environment's single-pattern size budget.
  const recordingCount = 140;
  const files = Object.fromEntries(Array.from({ length: recordingCount }, (_, index) => [
    `Sales/bulk/recording-${String(index).padStart(3, '0')}-${'a'.repeat(122)}.yml`,
    `recording ${index}`,
  ]));
  const f = fixture(t, { shared: sharedPaths, project: { pageScriptingTests: ['bulk'] }, files });
  const result = await f.run({ failHost: 'bc26', throwOnReplayFailure: true });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /replay exit code 17/i);
  assert.match(result.stdout, /Check the Playwright output and page script test results in .*before retrying/i);
  assert.doesNotMatch(result.stdout, /Unreviewed replay wrapper error|DONE|Exception:|At line:/);
  assert.equal(result.invocations.length, 1, result.stdout);
  const [replay] = result.invocations;
  assert.ok(replay.recordings.length > 0 && replay.recordings.length < recordingCount);
  assert.equal(replay.usingTargetCredentials, true);
  assert.equal(path.normalize(replay.cwd), f.at('npm/@microsoft/bc-replay'));
  assert.deepEqual(result.cleanup, { locationRestored: true, userRestored: true, passwordRestored: true });
  assert.equal(fs.existsSync(f.at('repo/shared/results/batch-2')), false); // nosemgrep -- path is inside the test-owned fixture
});

test('Windows replay pattern normalization preserves the UNC roots of selected recordings', () => {
  const recordings = ['//fixture-server/share/app/first.yml', '//fixture-server/share/app/second.yml'];
  const command = `
    $ErrorActionPreference = 'Stop'
    . $env:BC_PAGE_TEST_SETTINGS_SCRIPT
    $recordings = ConvertFrom-Json -InputObject $env:BC_PAGE_TEST_UNC_RECORDINGS
    ConvertTo-Json -InputObject @(ConvertTo-BcPageScriptReplayPattern -Recordings $recordings) -Compress
  `;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: {
      ...process.env,
      BC_PAGE_TEST_SETTINGS_SCRIPT: resolveWithinRoot(repositoryRoot, 'common/PageScriptSettings.ps1'),
      BC_PAGE_TEST_UNC_RECORDINGS: JSON.stringify(recordings),
    }
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const normalized = JSON.parse(result.stdout).flatMap(pattern => {
    const glob = path.win32.normalize(pattern).replaceAll(path.win32.sep, '/');
    const group = /^(.*?)\{([^}]+)\}(.*)$/.exec(glob);
    return group ? group[2].split(',').map(file => group[1] + file + group[3]) : [glob];
  });
  assert.deepEqual(normalized.sort(), recordings.sort());
});

test('missing global replay package fails with installation guidance and no replay', async t => {
  const f = fixture(t, { shared: sharedPaths, includeReplayPackage: false });
  const result = await f.run();
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /global @microsoft\/bc-replay package was not found/i);
  assert.match(result.stdout, /Run the 'Install prerequisites' operation.*Replay did not start/i);
  assert.doesNotMatch(result.stdout, /REPLAY |DONE|Exception:|At line:/);
  assert.deepEqual(result.invocations, []);
});

test('page script replay reports Docker Linux mode and stops target preparation', async t => {
  const f = fixture(t, { shared: sharedPaths });
  const result = await f.run({ preparationFailure: 'linux', mcp: true });
  assert.equal(result.captured.status, 'failed');
  assert.equal(result.captured.exitCode, 1, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /DOCKER VERSION PROBE/);
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /Page script target 'Test 26'.*failed: Docker is running Linux containers.*switch.*Windows containers/i);
  assert.match(result.captured.output, /Docker.*running.*Linux containers/i);
  assert.match(result.captured.output, /switch.*Windows containers/i);
  assert.doesNotMatch(result.stdout, /CONTAINER STATE PROBE|CONTAINER PREPARATION CONTINUED|REPLAY |DONE|Exception:|At line:/);
  assert.deepEqual(result.invocations, []);
});

test('page script replay reports that the selected test container is stopped', async t => {
  const f = fixture(t, { shared: sharedPaths });
  const result = await f.run({ preparationFailure: 'stopped' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /CONTAINER STATE PROBE/);
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /Page script target 'Test 26'.*failed:.*bc26.*(?:not running|stopped)/i);
  assert.match(result.stdout, /check.*Docker state and startup logs before retrying/i);
  assert.match(result.stdout, /Restore, app deployment, and test execution did not start/i);
  assert.doesNotMatch(result.stdout, /CONTAINER PREPARATION CONTINUED|REPLAY |DONE|Exception:|At line:/);
  assert.deepEqual(result.invocations, []);
});

test('page script replay reports the Docker readiness exit code without the backend payload', async t => {
  const f = fixture(t, { shared: sharedPaths });
  const result = await f.run({ preparationFailure: 'engine', mcp: true });
  assert.equal(result.captured.status, 'failed');
  assert.equal(result.captured.exitCode, 1, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /DOCKER ENGINE PROBE/);
  assert.match(result.stdout, /FAILURE HEADING COLOR: Red/);
  assert.match(result.stdout, /Page script target 'Test 26'.*failed: Docker engine inspection failed \(exit code 17\)/i);
  assert.match(result.captured.output, /Check the active Docker context and inspect the target container state before retrying/i);
  assert.doesNotMatch(result.stdout + result.captured.output, /unreviewed-docker-backend-payload/);
  assert.doesNotMatch(result.stdout, /CONTAINER STATE PROBE|CONTAINER PREPARATION CONTINUED|REPLAY |DONE|Exception:|At line:/);
  assert.deepEqual(result.invocations, []);
});

test('compatibility replay cannot write through a junction at a platform results path', async t => {
  const f = fixture(t, { shared: sharedPaths });
  const redirected = f.at('repo/shared/results/BC-27.1.0.0');
  fs.symlinkSync(f.at('repo/local/results'), redirected, 'junction'); // nosemgrep -- both paths are in the test-owned fixture
  const result = await f.run({ compatibility: true });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /BC-27\.1\.0\.0.*physical directory/i);
  assert.match(result.stdout, /Test 26.*passed/i);
  assert.match(result.stdout, /Test 27.*failed/i);
  assert.equal(result.invocations.length, 1, result.stdout);
  assert.equal(fs.existsSync(f.at('repo/local/results/replay-result.json')), false); // nosemgrep -- result is inside the test-owned fixture
});

test('new PowerShell settings omit both page script paths while shared workspace replay works', async t => {
  const f = fixture(t, { shared: sharedPaths, noLocalSettings: true });
  const result = await f.run();
  const defaults = f.read('repo/.bcdevtoolset/settings.json');
  for (const key of localKeys) assert.equal(Object.hasOwn(defaults, key), false, key);
  assertReplay(result, ['shared'], f.at('repo/shared/results'));
});

test('both page script paths are shared settings and deprecated local fallback keys', () => {
  const extension = require('../package.json');
  const local = require('../schemas/bcdevtoolset-settings.schema.json');
  const shared = extension.contributes.configuration.flatMap(group => Object.entries(group.properties || {}))
    .find(([key]) => key === 'bcDevToolset')[1].properties;
  for (const key of localKeys) {
    assert.equal(shared[key]?.type, 'string', key);
    assert.equal(local.properties[key].type, 'string', key);
    assert.ok(local.properties[key].deprecated || local.properties[key].deprecationMessage ||
      local.properties[key].markdownDeprecationMessage, `${key} is deprecated locally`);
  }
});
