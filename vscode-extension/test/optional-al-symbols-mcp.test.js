'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { assertWithinRoot, resolveWithinRoot } = require('../path-security');
const { createAlSymbolsMcpLaunch, findInstalledAlSymbolsServer } = require('../optional-al-symbols-mcp');
const { reconcileAlSymbolsMcpConfig, removeManagedAlSymbolsMcpConfig } = require('../codex-mcp-config');
const optionalMcpModule = resolveWithinRoot(path.resolve(__dirname, '..'), 'optional-al-symbols-mcp.js');
const optionalMcpSource = fs.readFileSync(optionalMcpModule, 'utf8'); // nosemgrep -- contained fixed extension module
const optionalMcpRequire = createRequire(optionalMcpModule);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcdevtoolset-optional-al-symbols-mcp-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true })); // nosemgrep -- exclusively test-owned root
  const resolve = name => resolveWithinRoot(root, name);
  const write = (name, value) => {
    const file = resolve(name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); // nosemgrep -- contained test fixture
    fs.writeFileSync(file, value); // nosemgrep -- contained test fixture
  };
  const read = name => fs.readFileSync(resolve(name), 'utf8'); // nosemgrep -- contained test fixture
  const npmRoot = resolve('node_modules');
  fs.mkdirSync(npmRoot); // nosemgrep -- contained test fixture
  const copilotHome = resolve('copilot');
  const workspaceRoot = resolve('workspace');
  const editorProfileRoot = resolve('profile');
  const module = { exports: {} };
  vm.runInNewContext(optionalMcpSource, {
    process, module, require: name => name === 'node:child_process' ? {
      execFileSync(command, args, options) {
        assert.equal(path.basename(command).toLowerCase(), 'powershell.exe');
        assert.match(args.at(-1), /Get-Acl.*Set-Acl/);
        assert.equal(options.env.BCDEVTOOLSET_MCP_ACL_SOURCE, resolve('copilot/mcp-config.json'));
        assert.equal(path.dirname(options.env.BCDEVTOOLSET_MCP_ACL_TARGET), copilotHome);
        return '';
      }
    } : optionalMcpRequire(name)
  }, { filename: optionalMcpModule });
  const alToolName = process.platform === 'win32' ? 'altool.exe' : 'altool';
  const alToolRelativePath = `extensions/ms-dynamics-smb.al-18.1.2842859/bin/${alToolName}`;
  const alToolPath = resolve(alToolRelativePath);
  const server = {
    command: 'node',
    args: [resolve('node_modules/al-mcp-server/dist/cli/install.js')],
    env: { AL_CLI_PATH: alToolPath }
  };
  const installPackage = overrides => {
    write('node_modules/al-mcp-server/package.json', JSON.stringify({
      name: 'al-mcp-server', version: '2.5.0', bin: { 'al-mcp-server': 'dist/cli/install.js' },
      ...overrides
    }));
    write('node_modules/al-mcp-server/dist/cli/install.js', 'process.exitCode = 0;\n');
  };
  return {
    read, write, resolve, installPackage, server, alToolRelativePath,
    assertContainedPath: candidate => assertWithinRoot(root, candidate),
    find: () => findInstalledAlSymbolsServer({ getNpmRoot: () => npmRoot, alToolPath }),
    register: (definition = server) => module.exports.registerAlSymbolsWithCopilot({
      server: definition, copilotHome, workspaceRoot, editorProfileRoot
    })
  };
}

test('discovers a durable installed package without executing npm install or npx', async t => {
  const setup = fixture(t);
  assert.equal(await setup.find(), undefined);
  for (const version of ['2.5.0', '2.5.0-beta.1', '2.5.0+build.2']) {
    setup.installPackage({ version });
    assert.deepEqual(await setup.find(), setup.server, version);
  }
});

test('a package entry point escaping the installation is refused', async t => {
  const setup = fixture(t);
  setup.write('node_modules/foreign.js', 'process.exitCode = 1;\n');
  setup.installPackage({ bin: { 'al-mcp-server': '../foreign.js' } });
  await assert.rejects(async () => setup.find(), /unexpected manifest|entry point|installation/i);
});

function runGuardedAlSymbolsMcp(setup, { alToolProbeFailure, privilegeProbeFailure } = {}) {
  const alToolPath = setup.server.env.AL_CLI_PATH;
  const npmRoot = setup.resolve('node_modules');
  const launch = createAlSymbolsMcpLaunch(setup.server, {
    alToolPath,
    alExtensionRoot: path.dirname(path.dirname(alToolPath))
  });
  let stdout = '';
  let diagnostics = '';
  let launcherCheckAttempted = false;
  let packageCheckAttempted = false;
  let upstreamSpawns = 0;
  const module = { exports: {} };
  const processFixture = {
    ...process, argv: [process.execPath, ...launch.args], exitCode: 0,
    platform: privilegeProbeFailure ? 'win32' : process.platform,
    env: { ...process.env, SystemRoot: setup.resolve('Windows'), ...launch.env },
    stdin: { isTTY: false }, stdout: { isTTY: false, write: output => { stdout += output; } },
    stderr: { write: output => { diagnostics += output; } }
  };
  const requireFixture = name => {
    if (name === 'node:fs') return {
      ...fs,
      realpathSync(file) {
        if (file === alToolPath) launcherCheckAttempted = true;
        if (file === npmRoot) packageCheckAttempted = true;
        const candidate = setup.assertContainedPath(file);
        return fs.realpathSync(candidate); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- candidate is confined to this test's owned fixture
      }
    };
    if (name === 'node:child_process') return {
      execFileSync(command) {
        if (command === alToolPath && alToolProbeFailure) throw alToolProbeFailure;
        assert.equal(path.basename(command).toLowerCase(), 'powershell.exe');
        if (privilegeProbeFailure) throw privilegeProbeFailure;
        return '';
      },
      spawn() {
        upstreamSpawns++;
        throw new Error('The optional server was launched before verifying its prerequisites');
      }
    };
    return optionalMcpRequire(name);
  };
  requireFixture.main = module;
  vm.runInNewContext(optionalMcpSource, {
    Buffer, process: processFixture, module, require: requireFixture, __filename: optionalMcpModule
  }, { filename: optionalMcpModule });
  assert.equal(processFixture.exitCode, 1, diagnostics);
  assert.equal(upstreamSpawns, 0);
  assert.equal(stdout, '');
  assert.match(diagnostics, /Rerun Install\/Update Prerequisites for Copilot or Configure Codex MCP Integration for Codex/i);
  assert.doesNotMatch(diagnostics, /Error:|at node:internal|Cannot find module|SENSITIVE_(?:ALTOOL|POWERSHELL)_OUTPUT/i);
  return { diagnostics, launcherCheckAttempted, packageCheckAttempted };
}

test('a stale Microsoft ALTool path blocks the optional server and reports how to restore AL Language', t => {
  const setup = fixture(t);
  setup.installPackage();
  setup.write(path.join(path.dirname(setup.alToolRelativePath), 'other-installed-file.txt'), 'ALTool removed');
  const { diagnostics, launcherCheckAttempted } = runGuardedAlSymbolsMcp(setup);

  assert.equal(launcherCheckAttempted, true);
  assert.match(diagnostics, /ALTool verification \(ENOENT\)/i);
  assert.match(diagnostics, /recorded ALTool executable is missing.*repair or update.*AL Language/i);
  assert.doesNotMatch(diagnostics, /administrator privileges|as a normal user/i);
});

test('guarded launch reports that the recorded npm package is missing before probing ALTool', t => {
  const setup = fixture(t);
  const { diagnostics, launcherCheckAttempted, packageCheckAttempted } = runGuardedAlSymbolsMcp(setup);

  assert.equal(packageCheckAttempted, true);
  assert.equal(launcherCheckAttempted, false);
  assert.match(diagnostics, /package discovery \(AL_PACKAGE_MISSING\)/i);
  assert.match(diagnostics, /recorded AL Dependency MCP package is missing.*restore the global npm installation/i);
  assert.doesNotMatch(diagnostics, /administrator privileges|as a normal user/i);
});

for (const [code, recovery] of [
  ['ETIMEDOUT', /ALTool check timed out.*close any unresponsive ALTool process/i],
  ['EACCES', /access to the recorded ALTool executable was denied.*check permissions/i]
]) {
  test(`guarded launch reports a safe ALTool ${code} failure without forwarding private output`, t => {
    const setup = fixture(t);
    setup.installPackage();
    setup.write(setup.alToolRelativePath, 'mock installed ALTool');
    const alToolProbeFailure = Object.assign(new Error('SENSITIVE_ALTOOL_OUTPUT'), {
      code, stderr: 'SENSITIVE_ALTOOL_OUTPUT'
    });
    const { diagnostics, launcherCheckAttempted } = runGuardedAlSymbolsMcp(setup, { alToolProbeFailure });

    assert.equal(launcherCheckAttempted, true);
    assert.ok(diagnostics.includes(`ALTool verification (${code})`));
    assert.match(diagnostics, recovery);
    assert.doesNotMatch(diagnostics, /administrator privileges|as a normal user/i);
  });
}

test('guarded launch distinguishes confirmed elevation from a failed Windows privilege check before probing the package', t => {
  const setup = fixture(t);
  setup.installPackage();
  for (const [status, recovery] of [
    [42, /client is running with administrator privileges.*as a normal user/i],
    [1, /could not verify the Windows access token.*check that Windows PowerShell can start/i]
  ]) {
    const privilegeProbeFailure = Object.assign(new Error('SENSITIVE_POWERSHELL_OUTPUT'), {
      status, stderr: 'SENSITIVE_POWERSHELL_OUTPUT'
    });
    const { diagnostics, launcherCheckAttempted, packageCheckAttempted } = runGuardedAlSymbolsMcp(setup, { privilegeProbeFailure });

    assert.equal(packageCheckAttempted, false);
    assert.equal(launcherCheckAttempted, false);
    assert.ok(diagnostics.includes(`privilege verification (exit ${status})`));
    assert.match(diagnostics, recovery);
    if (status === 1) assert.doesNotMatch(diagnostics, /administrator privileges|as a normal user/i);
  }
});

test('Copilot registration adds the installed executable once and preserves adjacent definitions', async t => {
  const setup = fixture(t);
  setup.installPackage();
  const other = { type: 'stdio', command: 'existing', args: ['--sentinel'] };
  const destination = 'copilot/mcp-config.json';
  setup.write(destination, JSON.stringify({ mcpServers: { other } }));

  assert.equal(await setup.register(), 'added');
  const added = setup.read(destination);
  const config = JSON.parse(added);
  assert.deepEqual(config.mcpServers.other, other);
  assert.equal(config.mcpServers['al-symbols-mcp'].command, setup.server.command);
  assert.deepEqual(config.mcpServers['al-symbols-mcp'].args, setup.server.args);
  assert.equal(config.mcpServers['al-symbols-mcp'].env.AL_CLI_PATH, setup.server.env.AL_CLI_PATH);
  assert.equal(await setup.register(), 'preserved');
  assert.equal(setup.read(destination), added);
});

test('Copilot setup refreshes an untouched managed entry and preserves a user-edited entry', async t => {
  const setup = fixture(t);
  const destination = 'copilot/mcp-config.json';
  setup.installPackage();

  assert.equal(await setup.register(), 'added');
  const nextLauncher = setup.resolve('extensions/ms-dynamics-smb.al-18.2.0/bin/altool');
  const updated = { ...setup.server, env: { AL_CLI_PATH: nextLauncher } };
  assert.equal(await setup.register(updated), 'updated');
  const config = JSON.parse(setup.read(destination));
  assert.equal(config.mcpServers['al-symbols-mcp'].env.AL_CLI_PATH, nextLauncher);

  config.mcpServers['al-symbols-mcp'].command = 'custom-node-launcher';
  const edited = JSON.stringify(config);
  setup.write(destination, edited);
  assert.equal(await setup.register(updated), 'preserved');
  assert.equal(setup.read(destination), edited);
});

test('Copilot registration preserves custom native, workspace, and editor profile definitions', async t => {
  for (const [file, format] of [
    ['copilot/mcp-config.json', 'mcpServers'],
    ['workspace/.mcp.json', 'mcpServers'],
    ['workspace/.vscode/mcp.json', 'servers'],
    ['profile/mcp.json', 'servers']
  ]) {
    const setup = fixture(t);
    setup.installPackage();
    const content = JSON.stringify({ [format]: { 'al-symbols-mcp': { command: 'custom', args: [] } } });
    setup.write(file, content);

    assert.equal(await setup.register(), 'preserved', file);
    assert.equal(setup.read(file), content, file);
    if (!file.startsWith('copilot/')) assert.equal(fs.existsSync(setup.resolve('copilot/mcp-config.json')), false); // nosemgrep -- contained test fixture
  }
});

test('Copilot setup can be retried after invalid configuration is repaired, without reinstalling', async t => {
  const setup = fixture(t);
  setup.installPackage();
  const destination = 'copilot/mcp-config.json';
  setup.write(destination, '{"mcpServers": UNSUPPORTED_SYNTAX}');
  await assert.rejects(async () => setup.register(), /Copilot|configuration|mcp-config|JSON/i);
  assert.equal(setup.read(destination), '{"mcpServers": UNSUPPORTED_SYNTAX}');
  assert.deepEqual(await setup.find(), setup.server);

  setup.write(destination, '{"mcpServers":{}}\n');
  assert.equal(await setup.register(), 'added');
  assert.equal(await setup.register(), 'preserved');
});

test('Copilot setup rejects a configuration target outside the authorized directory before reading it', async t => {
  const setup = fixture(t);
  const copilotHome = setup.resolve('copilot');
  const configPath = setup.resolve('copilot/mcp-config.json');
  const outsidePath = setup.resolve('outside/mcp-config.json');
  setup.write('copilot/mcp-config.json', 'placeholder for mocked target');
  setup.write('outside/mcp-config.json', '{"mcpServers":{}}\n');
  const module = { exports: {} };
  const reads = [];
  vm.runInNewContext(optionalMcpSource, {
    process, module, require: name => name === 'node:fs' ? {
      ...fs,
      realpathSync(file) {
        if (file === configPath) return outsidePath;
        const candidate = setup.assertContainedPath(file);
        return fs.realpathSync(candidate); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- candidate is confined to this test's owned fixture
      },
      readFileSync(file, ...args) {
        reads.push(file);
        const candidate = setup.assertContainedPath(file === configPath ? outsidePath : file);
        return fs.readFileSync(candidate, ...args); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- candidate is confined to this test's owned fixture
      }
    } : optionalMcpRequire(name)
  }, { filename: optionalMcpModule });

  await assert.rejects(async () => module.exports.registerAlSymbolsWithCopilot({ server: setup.server, copilotHome }),
    /outside|extension|configuration/i);
  assert.deepEqual(reads, []);
  assert.equal(setup.read('outside/mcp-config.json'), '{"mcpServers":{}}\n');
});

test('Copilot setup preserves a competing edit and removes its temporary file before retrying', t => {
  const setup = fixture(t);
  const destination = 'copilot/mcp-config.json';
  const edited = '{"mcpServers":{"racing":{"command":"competing-editor"}}}\n';
  setup.write(destination, '{"mcpServers":{}}\n');
  const module = { exports: {} };
  let writeWhileRegistering = true;
  const permissions = [];
  vm.runInNewContext(optionalMcpSource, {
    process, module, require(name) {
      if (name === 'node:child_process') return {
        execFileSync(command, args, options) {
          assert.equal(path.basename(command).toLowerCase(), 'powershell.exe');
          assert.match(args.at(-1), /Get-Acl.*Set-Acl/);
          assert.equal(options.env.BCDEVTOOLSET_MCP_ACL_SOURCE, setup.resolve(destination));
          assert.equal(path.dirname(options.env.BCDEVTOOLSET_MCP_ACL_TARGET), setup.resolve('copilot'));
          permissions.push(options.env.BCDEVTOOLSET_MCP_ACL_TARGET);
          return '';
        }
      };
      if (name === 'node:fs') return {
        ...fs,
        writeFileSync(file, ...args) {
          if (typeof file === 'number' && process.platform === 'win32') assert.ok(permissions.length > 0);
          fs.writeFileSync(file, ...args); // nosemgrep -- production checks containment and this mock is confined to the fixture
          if (writeWhileRegistering && typeof file === 'number') {
            writeWhileRegistering = false;
            setup.write(destination, edited);
          }
        }
      };
      return optionalMcpRequire(name);
    }
  }, { filename: optionalMcpModule });
  const register = () => module.exports.registerAlSymbolsWithCopilot({ server: setup.server, copilotHome: setup.resolve('copilot') });

  assert.throws(register, /Copilot configuration changed/i);
  assert.equal(setup.read(destination), edited);
  assert.deepEqual(fs.readdirSync(setup.resolve('copilot')), ['mcp-config.json']); // nosemgrep -- contained test directory
  assert.equal(register(), 'added');
  const { mcpServers } = JSON.parse(setup.read(destination));
  assert.equal(mcpServers.racing.command, 'competing-editor');
  assert.equal(mcpServers['al-symbols-mcp'].command, setup.server.command);
});

function runOptionalSetupCli(setup, action, { platform = process.platform, execute }) {
  const node = setup.resolve('node-installation/node.exe');
  const npm = setup.resolve('node-installation/node_modules/npm/bin/npm-cli.js');
  setup.write('node-installation/node.exe', 'mock installed Node.js launcher');
  setup.write('node-installation/node_modules/npm/bin/npm-cli.js', 'mock installed npm CLI');
  const setupPayload = Buffer.from(JSON.stringify({
    alToolPath: setup.server.env.AL_CLI_PATH,
    alExtensionRoot: path.dirname(path.dirname(setup.server.env.AL_CLI_PATH)),
    copilotHome: setup.resolve('copilot')
  })).toString('base64');
  let output = '';
  const processFixture = {
    ...process,
    platform,
    execPath: node,
    env: { PATH: '', SystemRoot: process.env.SystemRoot || setup.resolve('Windows') },
    argv: [node, optionalMcpModule, action, setupPayload],
    stdout: { write(value) { output += value; } },
    exitCode: 0
  };
  const module = { exports: {} };
  const requireFixture = name => name === 'node:child_process' ? {
    execFileSync: (command, args) => execute(command, Array.from(args), { node, npm })
  } : optionalMcpRequire(name);
  requireFixture.main = module;
  vm.runInNewContext(optionalMcpSource, {
    Buffer, process: processFixture, module, require: requireFixture, __filename: optionalMcpModule
  }, { filename: optionalMcpModule });
  return { exitCode: processFixture.exitCode, output };
}

test('Copilot setup CLI preserves failure status and redacts malformed configuration details', t => {
  const setup = fixture(t);
  setup.installPackage();
  setup.write(setup.alToolRelativePath, 'mock ALTool');
  const destination = 'copilot/mcp-config.json';
  const invalidConfiguration = '{"mcpServers": SECRET_BACKEND_TEXT}';
  setup.write(destination, invalidConfiguration);
  const runSetup = () => runOptionalSetupCli(setup, 'copilot', {
    execute(command, args, { node, npm }) {
      if (path.basename(command).toLowerCase() === 'powershell.exe') {
        assert.ok(args.some(argument => /Set-Acl|EncodedCommand/i.test(argument)));
        return '';
      }
      if (command === 'npm' || (command === node && args[0] === npm)) {
        assert.deepEqual(command === 'npm' ? args : args.slice(1), ['root', '--global']);
        return setup.resolve('node_modules');
      }
      if (command === node) {
        assert.deepEqual(args, [setup.server.args[0], '--version']);
        return 'al-mcp-server v2.5.0';
      }
      assert.equal(command, setup.server.env.AL_CLI_PATH);
      if (args.length === 1 && args[0] === '--version') return '18.1.2842859';
      assert.deepEqual(args, ['--help']);
      return 'Microsoft AL CLI tools\nCreateSymbolPackage\nGetPackageManifest';
    }
  });

  const failed = runSetup();
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(JSON.parse(failed.output), { status: 'failed', stage: 'copilot-registration' });
  assert.doesNotMatch(failed.output, /SECRET_BACKEND_TEXT|SyntaxError/);
  assert.equal(setup.read(destination), invalidConfiguration);
  setup.write(destination, '{"mcpServers":{}}\n');
  const retried = runSetup();
  assert.equal(retried.exitCode, 0);
  assert.deepEqual(JSON.parse(retried.output), { status: 'added' });
});

test('Windows setup CLI installs the pinned package through the absolute npm CLI and reports native failure safely', t => {
  const setup = fixture(t);
  const calls = [];
  function run({ failure } = {}) {
    return runOptionalSetupCli(setup, 'install', {
      platform: 'win32',
      execute(command, args, { node, npm }) {
        calls.push(command);
        assert.equal(command, node);
        assert.deepEqual(args, [npm, 'install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', 'al-mcp-server@2.5.0']);
        if (failure) throw Object.assign(new Error('PRIVATE_NPM_OUTPUT'), { status: 23 });
        return 'opaque npm stdout';
      }
    });
  }
  assert.deepEqual(run(), { exitCode: 0, output: '{"status":"installed"}' });
  const failed = run({ failure: true });
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(JSON.parse(failed.output), { status: 'failed', stage: 'npm-install', exitCode: 23 });
  assert.doesNotMatch(failed.output, /PRIVATE_NPM_OUTPUT/);
  assert.equal(calls.length, 2);
});

test('Codex optional registration adds and removes only its own installed-package entry', async t => {
  const setup = fixture(t);
  const source = '[mcp_servers.al]\ncommand = "microsoft-standalone"\n\n' +
    '[mcp_servers.al-symbols-mcp-shadow]\ncommand = "custom-shadow"\n';
  assert.deepEqual(reconcileAlSymbolsMcpConfig(source, await setup.find()), { content: source, status: 'unavailable' });
  setup.installPackage();

  const installed = await setup.find();
  const launcher = createAlSymbolsMcpLaunch(installed, {
    alToolPath: installed.env.AL_CLI_PATH,
    alExtensionRoot: path.dirname(path.dirname(installed.env.AL_CLI_PATH))
  });
  const first = reconcileAlSymbolsMcpConfig(source, launcher);
  assert.equal(first.status, 'managed');
  assert.match(first.content, /^\[mcp_servers\.al-symbols-mcp\]$/m);
  assert.ok(first.content.includes(JSON.stringify(setup.server.args[0])));
  assert.ok(first.content.includes(JSON.stringify(setup.server.env.AL_CLI_PATH)));
  assert.ok(first.content.includes(source));
  assert.deepEqual(reconcileAlSymbolsMcpConfig(first.content, launcher), first);
  assert.equal(removeManagedAlSymbolsMcpConfig(first.content).trim(), source.trim());
  assert.deepEqual(await setup.find(), installed);
});

test('Codex preserves custom optional entries, including a quoted alias and an edited managed command', async t => {
  const setup = fixture(t);
  setup.installPackage();
  const installed = await setup.find();
  const launcher = createAlSymbolsMcpLaunch(installed, {
    alToolPath: installed.env.AL_CLI_PATH,
    alExtensionRoot: path.dirname(path.dirname(installed.env.AL_CLI_PATH))
  });
  const managed = reconcileAlSymbolsMcpConfig('', launcher).content;
  for (const source of [
    '[mcp_servers.al-symbols-mcp]\ncommand = "custom"\n',
    '[mcp_servers."al-symbols-mcp"]\ncommand = "custom"\n',
    managed.replace('command = "node"', 'command = "custom"')
  ]) {
    assert.deepEqual(reconcileAlSymbolsMcpConfig(source, launcher), { content: source, status: 'preserved' });
    assert.equal(removeManagedAlSymbolsMcpConfig(source), source);
  }
});

test('runtime packaging includes the optional server helper for prerequisite setup', t => {
  const setup = fixture(t);
  for (const [file, contents] of [
    ['README.md', 'documentation'], ['Invoke-BcDevToolsetOperation.ps1', 'launcher'],
    ['common/OptionalAlSymbolsMcp.ps1', 'prerequisite operation helper'], ['operations/fixture', 'operation'],
    ['visualization/fixture', 'visualization'], ['bc-data/BCData.app', 'companion fixture'],
    ['bc-data/manifest.json', '{}'], ['bc-data/compatibility.json', '{}'],
    ['vscode-extension/optional-al-symbols-mcp.js', optionalMcpSource]
  ]) setup.write(file, contents);
  const packageBuild = resolveWithinRoot(path.resolve(__dirname, '..'), 'build/prepare-runtime-package.js');
  const packageBuildSource = fs.readFileSync(packageBuild, 'utf8'); // nosemgrep -- contained fixed package build module
  const packageBuildRequire = createRequire(packageBuild);
  let companionChecks = 0;
  vm.runInNewContext(packageBuildSource, {
    __dirname: setup.resolve('vscode-extension/build'),
    console: { log() {} },
    require: name => name === 'child_process' ? {
      spawnSync(command, args) {
        assert.equal(command, 'pwsh');
        assert.match(args.at(-1), /prepare-bc-data-package\.ps1$/);
        companionChecks++;
        return { status: 0 };
      }
    } : packageBuildRequire(name)
  }, { filename: packageBuild });
  assert.equal(companionChecks, 1);
  assert.equal(setup.read('vscode-extension/runtime/common/optional-al-symbols-mcp.js'), optionalMcpSource);
  assert.equal(setup.read('vscode-extension/runtime/common/OptionalAlSymbolsMcp.ps1'), 'prerequisite operation helper');
});
