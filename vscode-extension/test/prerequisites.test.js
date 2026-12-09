const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const repositoryRoot = authorizeRoot(path.resolve(__dirname, '..', '..'), 'Repository root');
const installScriptPath = resolveWithinRoot(repositoryRoot, 'operations', 'initPrerequisites.ps1');
const uninstallScriptPath = resolveWithinRoot(repositoryRoot, 'operations', 'uninstallPrerequisites.ps1');
const operationsPath = resolveWithinRoot(repositoryRoot, 'operations', 'operations.json');
const packagePath = resolveWithinRoot(repositoryRoot, 'vscode-extension', 'package.json');
const extensionPath = resolveWithinRoot(repositoryRoot, 'vscode-extension', 'extension.js');

function runPowerShellFixture(source, cwd) {
  const command = Buffer.from(source, 'utf16le').toString('base64');
  return spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', command], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 120000
  });
}

function optionalPrerequisiteFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcdevtoolset-optional-prereq-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true })); // nosemgrep -- exclusively test-owned root
  const write = (relative, text) => {
    const file = resolveWithinRoot(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); // nosemgrep -- contained test fixture
    fs.writeFileSync(file, text); // nosemgrep -- contained test fixture
  };
  for (const relative of ['operations/initOptionalAlSymbolsMcp.ps1', 'common/PublishingDiagnostics.ps1']) {
    write(relative, fs.readFileSync(resolveWithinRoot(repositoryRoot, relative), 'utf8')); // nosemgrep -- fixed source contained by repository root
  }
  const helper = resolveWithinRoot(repositoryRoot, 'common/OptionalAlSymbolsMcp.ps1');
  const helperSource = fs.readFileSync(helper, 'utf8'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- fixed helper path is confined to the authorized repository root
  write('common/OptionalAlSymbolsMcp.ps1', `${helperSource}
    $script:case = $env:BCDEVTOOLSET_OPTIONAL_FIXTURE_CASE
    $script:installed = $script:case -in @('existing', 'copilotFailure')
    $script:installAttempted = $false
    function Get-OptionalAlSymbolsUserSid {
      return $(if ($script:case -eq 'differentAccount') { 'S-1-5-21-99' } else { 'S-1-5-21-42' })
    }
    function Test-OptionalAlSymbolsElevated { return $script:case -eq 'elevated' }
    function Get-Command {
      [CmdletBinding()]param([string]$Name, [string[]]$CommandType)
      if ($Name -in @('node', 'node.exe')) { return @{ Source = 'mock-node' } }
      throw "Unexpected command lookup: $Name"
    }
    function Invoke-OptionalAlSymbolsHelper {
      param($NodePath, $HelperPath, $Action, $EncodedContext)
      Write-Host "CALL: $Action"
      if ($Action -eq 'probe') {
        if ($script:installAttempted -and $script:case -eq 'verifyFailure') {
          return @{ status = 'failed'; stage = 'package-verification'; exitCode = 17 }
        }
        return @{ status = $(if ($script:installed) { 'installed' } else { 'missing' }) }
      }
      if ($Action -eq 'install') {
        if ($script:installed) { throw 'The package was already installed' }
        $script:installAttempted = $true
        if ($script:case -eq 'npmFailure') { return @{ status = 'failed'; stage = 'npm-install'; exitCode = 23; detail = 'PRIVATE_NPM_OUTPUT' } }
        $script:installed = $true
        return @{ status = 'installed' }
      }
      if ($Action -ne 'copilot' -or -not $script:installed) { throw 'Registration was attempted before installation' }
      if ($script:case -eq 'copilotFailure') { return @{ status = 'failed'; stage = 'copilot-registration'; code = 'EACCES' } }
      if ($script:case -eq 'existing') { return @{ status = 'preserved' } }
      return @{ status = 'added' }
    }
  `);
  write('common/optional-al-symbols-mcp.js', 'helper invocation mocked in test');
  return root;
}

const optionalPrerequisiteScenarios = {
  skipped: { status: 0, calls: [], prompted: true },
  noninteractive: { status: 0, calls: [], prompted: false },
  new: { status: 0, calls: ['probe', 'install', 'probe', 'copilot'], marker: /registered for GitHub Copilot.*Configure Codex MCP Integration/is },
  existing: { status: 0, calls: ['probe', 'copilot'], marker: /Copilot AL Dependency MCP registration was preserved/i },
  npmFailure: { status: 1, calls: ['probe', 'install'], marker: /exit code 23.*check npm registry access.*Copilot registration was not attempted/i },
  verifyFailure: { status: 1, calls: ['probe', 'install', 'probe'], marker: /could not verify.*exit code 17.*Copilot registration was not attempted/i },
  copilotFailure: { status: 1, calls: ['probe', 'copilot'], marker: /package was verified.*Copilot registration could not be completed.*valid and writable.*rerun Install\/Update Prerequisites/i },
  differentAccount: { status: 1, calls: [], marker: /stopped before changing npm or Copilot.*normal, non-administrator user/i },
  elevated: { status: 1, calls: [], marker: /stopped before changing npm or Copilot.*normal, non-administrator user/i }
};

test('optional prerequisite entry respects the initiating account, selection, and status', t => {
  const root = optionalPrerequisiteFixture(t);
  const scenarios = Object.keys(optionalPrerequisiteScenarios).join(',');
  const result = runPowerShellFixture(`
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    function Read-Host {
      param($Prompt)
      Write-Host "PROMPT: $Prompt"
      if ($env:BCDEVTOOLSET_OPTIONAL_FIXTURE_CASE -eq 'skipped') { return '' }
      return 'y'
    }
    function Write-Host {
      param($Object, [ConsoleColor]$ForegroundColor)
      if ($Object -eq 'Optional AL Dependency MCP setup failed' -and $ForegroundColor -ne 'Red') {
        throw 'Expected a red failure heading'
      }
      [Console]::WriteLine([string]$Object)
    }
    $context = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"initiatingUserSid":"S-1-5-21-42"}'))
    $startingPath = $env:PATH
    foreach ($scenario in '${scenarios}'.Split(',')) {
      Write-Host "CASE: $scenario"
      $env:PATH = $startingPath
      $env:BCDEVTOOLSET_OPTIONAL_FIXTURE_CASE = $scenario
      $env:BCDEVTOOLSET_NON_INTERACTIVE = if ($scenario -eq 'noninteractive') { 'true' } else { 'false' }
      & (Join-Path $PWD 'operations/initOptionalAlSymbolsMcp.ps1') -EncodedContext $context
      Write-Host "STATUS: $LASTEXITCODE"
    }
    exit 0
  `, root);
  assert.ok(!result.error, [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n'));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const observed = new Map([...result.stdout.matchAll(/^CASE: (\w+)\r?\n([\s\S]*?)^STATUS: (\d+)\r?$/gm)]
    .map(([, scenario, output, status]) => [scenario, { output, status: Number(status) }]));
  assert.equal(observed.size, Object.keys(optionalPrerequisiteScenarios).length, result.stdout);
  for (const [scenario, expected] of Object.entries(optionalPrerequisiteScenarios)) {
    const { output, status } = observed.get(scenario);
    assert.equal(status, expected.status, output);
    const calls = [...output.matchAll(/^CALL: (\w+)\r?$/gm)].map(([, action]) => action);
    assert.deepEqual(calls, expected.calls, output);
    if (expected.prompted !== undefined) assert.equal(/^PROMPT:/m.test(output), expected.prompted);
    if (expected.marker) assert.match(output, expected.marker);
    assert.doesNotMatch(output, /PRIVATE_NPM_OUTPUT|Exception:|At line:/i);
    if (expected.status) assert.doesNotMatch(output, /server is registered for GitHub Copilot/i);
  }
});

test('batch prerequisites elevate only the core and propagate optional setup failure', () => {
  const script = resolveWithinRoot(repositoryRoot, 'operations', 'initPrerequisites.bat');
  const source = fs.readFileSync(script, 'utf8'); // nosemgrep -- fixed source contained by repository root
  const elevatedSetup = source.match(/^:elevate\r?\n([\s\S]+?)^:optional\b/m)?.[1];
  const optionalSetup = source.match(/^:optional\r?\n([\s\S]+?)^:finish\b/m)?.[1];
  assert.match(elevatedSetup || '', /\$env:PS_SCRIPT.*-Verb RunAs -Wait -PassThru/is);
  assert.doesNotMatch(elevatedSetup, /initOptionalAlSymbolsMcp\.ps1/);
  assert.match(optionalSetup || '', /if not "%PREREQUISITES_STATUS%"=="0" goto :finish[\s\S]*if not defined BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT goto :finish[\s\S]*initOptionalAlSymbolsMcp\.ps1[\s\S]*set "PREREQUISITES_STATUS=%errorlevel%"/i);
  assert.match(source, /^:finish\r?\nendlocal & exit \/b %PREREQUISITES_STATUS%/m);
});

test('failed Windows container feature setup stops later prerequisite installation', () => {
  const source = fs.readFileSync(installScriptPath, 'utf8'); // nosemgrep -- path is resolved within the authorized repository root
  const failureGate = source.indexOf('if (-not $windowsFeaturesReady)');
  const dockerPathStep = source.indexOf('# 3. ADD DOCKER TO PATH');
  const gitStep = source.indexOf('# 5. INSTALL GIT');
  const nodeStep = source.indexOf('# 6. INSTALL NODE.JS AND BC-REPLAY');
  const alRunnerStep = source.indexOf('# 7. INSTALL .NET SDK AND AL RUNNER');
  const helperStep = source.indexOf('# 8. INSTALL BCCONTAINERHELPER MODULE');

  assert.ok(failureGate > 0);
  assert.ok(failureGate < dockerPathStep);
  assert.ok(failureGate < gitStep);
  assert.ok(failureGate < nodeStep);
  assert.ok(failureGate < alRunnerStep);
  assert.ok(failureGate < helperStep);
  assert.match(source, /Open the Uninstall prerequisites flow now\? \[y\/N\]/);
  assert.match(source, /& \$uninstallScript -DockerPath \$DockerPath -NoPause/);
  assert.match(source, /if \(-not \$windowsFeaturesReady\)[\s\S]*?exit 1/);
});

test('uninstall prerequisites asks separately and defaults to keeping every component', () => {
  const source = fs.readFileSync(uninstallScriptPath, 'utf8'); // nosemgrep -- path is resolved within the authorized repository root

  assert.match(source, /Uninstall \$\{Component\}\? \[y\/N\]/);
  assert.doesNotMatch(source, /Uninstall \$Component\? \[y\/N\]/);
  assert.match(source, /IsNullOrWhiteSpace\(\$answer\)[\s\S]*?return \$false/);
  for (const component of [
    'Docker Engine',
    '@microsoft/bc-replay',
    'MSDyn365BC.AL.Runner',
    'Node.js',
    'Git',
    'BcContainerHelper'
  ]) {
    assert.ok(source.includes(`Confirm-Uninstall -Component "${component}"`));
  }
  assert.match(source, /Confirm-Uninstall -Component "Windows feature '\$\(\$feature\.Name\)'"/);
  assert.match(source, /Docker Desktop is not removed/);
  assert.match(source, /The shared \.NET SDK is kept installed/);
  assert.match(source, /Refusing to remove a drive root as the Docker path/);
  assert.match(source, /Refusing to remove protected path/);
});

test('prerequisites install a compatible .NET SDK and install or update AL Runner', () => {
  const source = fs.readFileSync(installScriptPath, 'utf8'); // nosemgrep -- path is resolved within the authorized repository root

  assert.match(source, /\.Major -in @\(9, 10\)/);
  assert.match(source, /Microsoft\.DotNet\.SDK\.10/);
  assert.match(source, /https:\/\/dot\.net\/v1\/dotnet-install\.ps1/);
  assert.match(source, /tool \$toolAction --global MSDyn365BC\.AL\.Runner/);
  assert.match(source, /\[switch\]\$SkipAlRunner/);
  assert.match(source, /Test-AlRunnerLaunch/);
  assert.match(source, /Microsoft-Windows-CodeIntegrity\/Operational/);
  assert.match(source, /BC Dev Toolset will not disable or bypass application-control policy/);
});

test('prerequisite upgrade prompts delimit the latest version before the question mark', () => {
  const source = fs.readFileSync(installScriptPath, 'utf8'); // nosemgrep -- path is resolved within the authorized repository root

  assert.match(source, /to \$\{LatestVersion\}\? \[y\/N\]/);
  assert.doesNotMatch(source, /to \$LatestVersion\? \[y\/N\]/);
});

test('uninstall prerequisites is exposed consistently in metadata and VS Code commands', () => {
  const operations = JSON.parse(fs.readFileSync(operationsPath, 'utf8')); // nosemgrep -- path is resolved within the authorized repository root
  const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8')); // nosemgrep -- path is resolved within the authorized repository root
  const extensionSource = fs.readFileSync(extensionPath, 'utf8'); // nosemgrep -- path is resolved within the authorized repository root
  const operation = operations.find((candidate) => candidate.id === 'uninstallPrerequisites');

  assert.ok(operation);
  assert.equal(operation.script, 'operations/uninstallPrerequisites.bat');
  assert.equal(operation.category, 'Prerequisites');
  assert.equal(operation.requiresConfirmation, true);
  assert.equal(operation.promptInputs[0].agentAllowed, false);
  assert.ok(packageJson.activationEvents.includes('onCommand:bcDevToolset.operation.uninstallPrerequisites'));
  assert.ok(packageJson.contributes.commands.some(
    (command) => command.command === 'bcDevToolset.operation.uninstallPrerequisites'));
  assert.match(extensionSource, /'uninstallPrerequisites'/);
});
