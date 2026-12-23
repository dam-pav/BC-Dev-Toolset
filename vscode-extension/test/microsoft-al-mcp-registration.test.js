'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readAgentInstructions } = require('../agent-instructions');
const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const extensionRoot = authorizeRoot(path.resolve(__dirname, '..'), 'Extension source root');
const extensionFile = resolveWithinRoot(extensionRoot, 'extension.js');
const extensionSource = fs.readFileSync(extensionFile, 'utf8'); // nosemgrep -- fixed source file under the authorized extension root
const localRequire = createRequire(extensionFile);
const instructionsModule = resolveWithinRoot(extensionRoot, 'agent-instructions.js');
const instructionsSource = fs.readFileSync(instructionsModule, 'utf8'); // nosemgrep -- fixed source file under the authorized extension root

function configureFixture(t, { enabled = false, bcQualityPath } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcdevtoolset-microsoft-al-mcp-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true })); // nosemgrep -- root belongs exclusively to this test
  const configFile = resolveWithinRoot(root, '.codex', 'config.toml');
  const agentsFile = resolveWithinRoot(root, '.codex', 'AGENTS.md');
  const claudeRule = resolveWithinRoot(root, '.claude', 'rules', 'bc-dev-toolset.md');
  const launcherPath = version => resolveWithinRoot(root, 'extensions', `ms-dynamics-smb.al-${version}`, 'bin', 'altool.exe');
  const copilotFile = resolveWithinRoot(root, '.copilot', 'mcp-config.json');
  const copilotContent = '{"mcpServers":{"al":{"command":"manual-copilot-launcher"}}}\n';
  fs.mkdirSync(path.dirname(copilotFile)); // nosemgrep -- contained test fixture
  fs.writeFileSync(copilotFile, copilotContent); // nosemgrep -- contained test fixture

  const messages = [];
  const warnings = [];
  const globalState = new Map();
  const host = { launcherPath: undefined };
  const configuration = {
    inspect(key) {
      if (key === 'codexMcpIntegration.enabled') return { globalValue: enabled };
      if (key === 'bcQualityPath') return { globalValue: bcQualityPath };
    },
    update: async (key, value) => {
      assert.equal(key, 'codexMcpIntegration.enabled');
      enabled = value;
    }
  };
  const dispose = () => ({ dispose() {} });
  const start = async () => {
    const commands = new Map();
    const vscode = {
      ExtensionMode: { Production: 1, Development: 2 },
      ConfigurationTarget: { Global: 1 },
      commands: { registerCommand(name, callback) { commands.set(name, callback); return dispose(); } },
      extensions: {
        getExtension(id) {
          assert.equal(id, 'ms-dynamics-smb.al');
          return host.launcherPath && {
            extensionPath: path.dirname(path.dirname(host.launcherPath)),
            packageJSON: { publisher: 'ms-dynamics-smb', name: 'al' }
          };
        },
        onDidChange: dispose
      },
      languages: { registerCompletionItemProvider: dispose },
      window: {
        createOutputChannel: () => ({ appendLine(message) { messages.push(message); }, dispose() {} }),
        onDidCloseTerminal: dispose,
        showInformationMessage: async message => { messages.push(message); },
        showWarningMessage: async (message, ...args) => {
          messages.push(message);
          warnings.push(message);
          if (args.includes('Disable')) return 'Disable';
        }
      },
      workspace: {
        getConfiguration: () => configuration,
        onDidChangeConfiguration: callback => {
          host.onConfigurationChange = callback;
          return dispose();
        }
      }
    };
    const module = { exports: {} };
    vm.runInNewContext(`${extensionSource}
      startMcpBridgeServer = __fixture.dispose;
      startMcpPromptSessionCleanup = __fixture.dispose;
      registerMcpServerDefinitionProvider = __fixture.dispose;
      syncRuntimeToolsetAfterExtensionUpdate = async () => {};
      resolveToolsetRuntimePath = async () => __fixture.root;
      getMcpBridgeStateDirectory = () => __fixture.root;
      module.exports.reconciliationSettled = () => codexMcpSyncPromise;
    `, {
      module, __dirname: extensionRoot, console, __fixture: { dispose, root },
      process: { ...process, env: { CODEX_HOME: path.dirname(configFile), USERPROFILE: root } },
      require(name) {
        if (name === 'vscode') return vscode;
        if (name === 'os') return { ...os, homedir: () => root };
        if (name === './agent-instructions' && host.packagedInstructionsError) {
          const instructions = { exports: {} };
          vm.runInNewContext(instructionsSource, {
            module: instructions,
            __dirname: extensionRoot,
            require: dependency => dependency === 'fs' ? {
              readFileSync() { throw host.packagedInstructionsError; }
            } : localRequire(dependency)
          }, { filename: instructionsModule });
          return instructions.exports;
        }
        if (name === './built-in-skills') return {
          syncBuiltInSkills: options => host.syncBuiltInSkills
            ? host.syncBuiltInSkills(options)
            : localRequire(name).syncBuiltInSkills(options)
        };
        if (name === 'fs') return { ...fs, writeFileSync(file, content, options) {
          fs.writeFileSync(file, content, options); // nosemgrep -- delegates the production write after its containment checks
          if (host.concurrentConfig !== undefined && file.startsWith(`${configFile}.`) && file.endsWith('.tmp')) {
            fs.writeFileSync(configFile, host.concurrentConfig); // nosemgrep -- contained test fixture
          }
        } };
        if (name === './al-tool-discovery') return { discoverAlTool() {
          if (host.discoveryError) throw host.discoveryError;
          return host.launcherPath;
        } };
        if (name === './optional-al-symbols-mcp') {
          return {
            ...localRequire(name),
            findInstalledAlSymbolsServer: () => host.optionalServer,
            registerAlSymbolsWithCopilot: () => assert.fail('Codex configuration tried to register the optional server with Copilot')
          };
        }
        if (name === './settings-migration') return { migrateSettingsOnStartup: async () => {} };
        if (name === './bcquality-vscode') return { registerBcQualityIntegration() {} };
        if (name === './curated-skills-vscode') return { registerCuratedSkillsIntegration() {} };
        return localRequire(name);
      }
    }, { filename: extensionFile });
    await module.exports.activate({
      extensionMode: vscode.ExtensionMode.Production,
      extensionPath: extensionRoot,
      subscriptions: [],
      globalState: { get: key => globalState.get(key), update: async (key, value) => globalState.set(key, value) }
    });
    await module.exports.reconciliationSettled();
    host.reconciliationSettled = module.exports.reconciliationSettled;
    return commands;
  };
  return {
    host,
    messages,
    warnings,
    start,
    changeIntegrationSetting(value) {
      enabled = value;
      host.onConfigurationChange({
        affectsConfiguration: key => key === 'bcDevToolset.codexMcpIntegration.enabled'
      });
      return host.reconciliationSettled();
    },
    launcherPath,
    launcher(version) {
      const file = launcherPath(version);
      fs.mkdirSync(path.dirname(file), { recursive: true }); // nosemgrep -- contained test fixture
      fs.writeFileSync(file, 'pretend executable'); // nosemgrep -- contained test fixture
      return file;
    },
    seedConfig(content) {
      fs.mkdirSync(path.dirname(configFile), { recursive: true }); // nosemgrep -- contained test fixture
      fs.writeFileSync(configFile, content); // nosemgrep -- contained test fixture
    },
    config() { return fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : ''; }, // nosemgrep -- contained test fixture
    integrationEnabled() { return enabled; },
    seedGlobalInstructions(content) {
      fs.mkdirSync(path.dirname(agentsFile), { recursive: true }); // nosemgrep -- contained test fixture
      fs.writeFileSync(agentsFile, content); // nosemgrep -- contained test fixture
    },
    globalInstructions() { return fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, 'utf8') : undefined; }, // nosemgrep -- contained test fixture
    claudeInstructions() { return fs.existsSync(claudeRule) ? fs.readFileSync(claudeRule, 'utf8') : undefined; }, // nosemgrep -- contained test fixture
    hasTemporaryConfig() {
      return fs.readdirSync(path.dirname(configFile)).some(name => name.startsWith('config.toml.') && name.endsWith('.tmp')); // nosemgrep -- contained test fixture
    },
    verifyCopilotUnchanged() { assert.equal(fs.readFileSync(copilotFile, 'utf8'), copilotContent); } // nosemgrep -- contained test fixture
  };
}

test('Codex startup adds source skill routing to existing managed instructions', async t => {
  const fixture = configureFixture(t, { enabled: true });
  fixture.seedGlobalInstructions([
    '# Personal instructions',
    '<!-- BEGIN bc-dev-toolset-codex-mcp -->',
    '# BC Dev Toolset instructions',
    'Use the built-in `al-agent-workflow` skill for AL tooling.',
    '<!-- END bc-dev-toolset-codex-mcp -->',
    ''
  ].join('\n'));

  await fixture.start();

  const instructions = fixture.globalInstructions();
  assert.match(instructions, /^# Personal instructions\r?\n/);
  assert.equal(instructions.match(/<!-- BEGIN bc-dev-toolset-codex-mcp -->/g).length, 1);
  assert.match(instructions, /^- At the start of each task, if `bcdevtoolset-curated-source` is available, use it/m);
  assert.match(instructions, /^- For Business Central or AL work, including [^\r\n]+, use `bcdevtoolset-bcquality` if available/m);
  assert.match(instructions, /Follow each adapter's `skills\/entry\.md` routing instructions/);
});

test('VS Code startup provides Claude rules for configured sources independently of Codex', async t => {
  const fixture = configureFixture(t, { bcQualityPath: 'configured path' });
  await fixture.start();
  assert.ok(fixture.claudeInstructions().includes(readAgentInstructions().replace(/\r\n/g, '\n')));
  assert.equal(fixture.globalInstructions(), undefined);
  assert.equal(fixture.config().includes('[mcp_servers.bc-dev-toolset]'), false);
});

test('Claude setup preserves packaged instruction diagnostics and stops before writing a rule', async t => {
  for (const [code, reason] of [
    ['ENOENT', /packaged instructions file is missing/],
    ['EACCES', /access to the packaged instructions file was denied/]
  ]) {
    const fixture = configureFixture(t, { bcQualityPath: 'configured path' });
    fixture.host.packagedInstructionsError = Object.assign(new Error('private backend payload'), { code });

    await fixture.start();

    const message = fixture.messages.find(line => line.startsWith('Claude instructions:'));
    assert.match(message, reason);
    assert.match(message, /check the extension folder permissions or reinstall the extension, then reload VS Code/i);
    assert.match(message, /No Claude rule changes were started/);
    assert.doesNotMatch(message, /private backend payload|\.claude\/rules/);
    assert.equal(fixture.claudeInstructions(), undefined);
  }
});

test('automatic Codex opt-out reports partial skill cleanup as a failed outcome and warns the user', async t => {
  const fixture = configureFixture(t, { enabled: true });
  await fixture.start();
  fixture.messages.length = 0;
  fixture.warnings.length = 0;
  const issue = 'Built-in Skills: remove al-agent-workflow failed (EACCES). Inspect ~/.agents/skills and its permissions, then reload VS Code.';
  let cleanupCalls = 0;
  fixture.host.syncBuiltInSkills = async ({ enabled }) => {
    assert.equal(enabled, false);
    cleanupCalls++;
    return { changed: true, failures: [issue] };
  };

  const result = await fixture.changeIntegrationSetting(false);
  assert.equal(cleanupCalls, 1);
  assert.equal(result.enabled, false);
  assert.equal(result.changed, true);
  assert.deepEqual(result.skillFailures, [issue]);
  assert.ok(result.error, 'partial cleanup must surface as a failed outcome');
  assert.equal(fixture.warnings.length, 1);
  assert.ok(fixture.warnings[0].includes(issue));
  assert.ok(!fixture.messages.some(message => /updated the Codex MCP configuration|integration was disabled/i.test(message)));
});

test('Configure and Disable serialize built-in skills and use the shared Codex policy', { timeout: 5000 }, async t => {
  const fixture = configureFixture(t);
  const commands = await fixture.start();
  const calls = [];
  let releaseRegistration;
  const registration = new Promise(resolve => { releaseRegistration = resolve; });
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  fixture.host.syncBuiltInSkills = async ({ enabled }) => {
    calls.push(enabled);
    if (enabled) {
      signalStarted();
      await registration;
    }
    return { changed: true, failures: [] };
  };

  const configuring = commands.get('bcDevToolset.configureCodexMcp')();
  await started;
  const disabling = commands.get('bcDevToolset.disableCodexMcp')();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [true], 'Disable must wait for the active registration');
    assert.match(fixture.config(), /^\[mcp_servers\.bc-dev-toolset\]$/m);
    assert.ok(fixture.globalInstructions().replace(/\r\n/g, '\n').includes(readAgentInstructions().replace(/\r\n/g, '\n')));
  } finally {
    releaseRegistration();
  }
  assert.equal(await configuring, true);
  assert.equal(await disabling, true);
  assert.deepEqual(calls, [true, false]);
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.bc-dev-toolset\]$/m);
  assert.doesNotMatch(fixture.globalInstructions() || '', /BEGIN bc-dev-toolset-codex-mcp/);
  assert.equal(fixture.integrationEnabled(), false);
});

test('Configure and Disable Codex MCP detect the installed optional server and leave Copilot unchanged', async t => {
  const fixture = configureFixture(t);
  fixture.host.launcherPath = fixture.launcher('18.1.2842859');
  const commands = await fixture.start();
  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al-symbols-mcp\]$/m);

  fixture.host.optionalServer = {
    command: 'node',
    args: [path.join(path.dirname(fixture.host.launcherPath), 'node_modules', 'al-mcp-server', 'dist', 'cli', 'install.js')],
    env: { AL_CLI_PATH: fixture.host.launcherPath }
  };
  await commands.get('bcDevToolset.configureCodexMcp')();
  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.equal((fixture.config().match(/^\[mcp_servers\.al-symbols-mcp\]$/gm) || []).length, 1);
  assert.ok(fixture.config().includes(JSON.stringify(fixture.host.optionalServer.args[0])));
  assert.match(fixture.config(), /^\[mcp_servers\.al\]$/m);

  await commands.get('bcDevToolset.disableCodexMcp')();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al-symbols-mcp\]$/m);
  fixture.verifyCopilotUnchanged();
});

test('Configure and Disable reuse the managed workspace bridge and preserve a custom MCP server', async t => {
  const fixture = configureFixture(t);
  const custom = '[mcp_servers.custom-server]\ncommand = "custom-command"\nargs = ["custom-argument"]\n';
  fixture.seedConfig(custom);
  const commands = await fixture.start();
  assert.equal(await commands.get('bcDevToolset.configureCodexMcp')(), true);
  const configured = fixture.config();
  assert.match(configured, /^\[mcp_servers\.bc-dev-toolset\]$/m);
  assert.match(configured, /BCDEVTOOLSET_MCP_BRIDGE_STATE_DIR/);
  assert.ok(configured.includes(custom));

  assert.equal(await commands.get('bcDevToolset.configureCodexMcp')(), true);
  assert.equal(fixture.config(), configured);
  assert.equal(await commands.get('bcDevToolset.disableCodexMcp')(), true);
  assert.equal(fixture.config().trim(), custom.trim());
  await fixture.start();
  assert.equal(fixture.config().trim(), custom.trim());
});

test('Configure Codex MCP enables Microsoft AL, startup updates it, and disabling prevents recreation', async t => {
  const fixture = configureFixture(t);
  fixture.host.launcherPath = fixture.launcher('18.1.2842859');
  let commands = await fixture.start();
  assert.equal(fixture.config(), '');

  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.match(fixture.config(), /^\[mcp_servers\.al\]$/m);
  assert.match(fixture.config(), /ms-dynamics-smb\.al-18\.1/);
  assert.doesNotMatch(fixture.config(), /al-symbols-mcp/);

  fixture.host.launcherPath = fixture.launcher('18.2.0');
  commands = await fixture.start();
  assert.match(fixture.config(), /ms-dynamics-smb\.al-18\.2/);
  assert.doesNotMatch(fixture.config(), /ms-dynamics-smb\.al-18\.1/);
  assert.equal((fixture.config().match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);

  await commands.get('bcDevToolset.disableCodexMcp')();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al\]$/m);
  await fixture.start();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al\]$/m);
  fixture.verifyCopilotUnchanged();
});

test('Configure Codex MCP repairs the stock launcher only when its earlier installed extension is missing', async t => {
  for (const previousVersionExists of [false, true]) {
    const fixture = configureFixture(t, { enabled: true });
    const previous = previousVersionExists ? fixture.launcher('17.0.2273547') : fixture.launcherPath('17.0.2273547');
    const current = fixture.launcher('18.1.2842859');
    fixture.host.launcherPath = current;
    fixture.seedConfig(`[mcp_servers.al]\ncommand = ${JSON.stringify(previous)}\nargs = ["launchmcpserver", "--transport", "stdio"]\n`);

    const commands = await fixture.start();
    assert.ok(fixture.config().includes(`command = ${JSON.stringify(previous)}`), 'Activation must preserve an unmanaged entry');
    await commands.get('bcDevToolset.configureCodexMcp')();

    const expected = previousVersionExists ? previous : current;
    assert.ok(fixture.config().includes(`command = ${JSON.stringify(expected)}`));
    assert.equal((fixture.config().match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);
    fixture.verifyCopilotUnchanged();
  }
});

test('Configure Codex MCP reports recovery guidance and removes an unavailable managed Microsoft launcher', async t => {
  const fixture = configureFixture(t, { enabled: true });
  fixture.host.launcherPath = fixture.launcher('18.1.2842859');
  const commands = await fixture.start();
  assert.match(fixture.config(), /^\[mcp_servers\.al\]$/m);

  fixture.host.launcherPath = undefined;
  fixture.messages.length = 0;
  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al\]$/m);
  assert.match(fixture.config(), /^\[mcp_servers\.bc-dev-toolset\]$/m);
  assert.ok(fixture.messages.some(message => /Microsoft AL MCP is unavailable.*Microsoft AL Language extension.*rerun Configure Codex MCP Integration/i.test(message)),
    `Expected Microsoft AL MCP recovery guidance. Received: ${fixture.messages.join('\n')}`);

  fixture.host.launcherPath = fixture.launcher('18.2.0');
  fixture.host.discoveryError = Object.assign(new Error('raw probe output must stay private'), { code: 'ALTOOL_MCP_UNSUPPORTED' });
  fixture.messages.length = 0;
  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al\]$/m);
  assert.match(fixture.config(), /^\[mcp_servers\.bc-dev-toolset\]$/m);
  assert.match(fixture.messages.join('\n'), /does not expose the launchmcpserver command.*rerun Configure Codex MCP Integration/i);
  assert.doesNotMatch(fixture.messages.join('\n'), /raw probe output/);

  fixture.host.discoveryError = undefined;
  fixture.messages.length = 0;
  await commands.get('bcDevToolset.configureCodexMcp')();
  assert.equal((fixture.config().match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);
  assert.match(fixture.config(), /ms-dynamics-smb\.al-18\.2/);
  assert.doesNotMatch(fixture.messages.join('\n'), /Microsoft AL MCP is unavailable/i);
  fixture.verifyCopilotUnchanged();
});

test('activation and Disable Codex MCP preserve a managed entry after its launcher is customized', async t => {
  const fixture = configureFixture(t, { enabled: true });
  const installed = fixture.launcher('18.1.2842859');
  fixture.host.launcherPath = installed;
  await fixture.start();
  const original = `command = ${JSON.stringify(installed)}`;
  const custom = 'command = "C:/Custom Tools/LaunchAl.cmd"';
  assert.ok(fixture.config().includes(original));
  fixture.seedConfig(fixture.config().replace(original, custom));
  fixture.host.launcherPath = fixture.launcher('18.2.0');

  const commands = await fixture.start();
  assert.ok(fixture.config().includes(custom));
  assert.equal((fixture.config().match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);
  await commands.get('bcDevToolset.disableCodexMcp')();
  assert.ok(fixture.config().includes(custom));
  fixture.verifyCopilotUnchanged();
});

test('Configure Codex MCP preserves a concurrent edit and skips the dependent instructions write', async t => {
  const fixture = configureFixture(t);
  fixture.host.launcherPath = fixture.launcher('18.1.2842859');
  fixture.seedConfig('# Existing Codex configuration\n');
  const commands = await fixture.start();
  fixture.host.concurrentConfig = '# Concurrent Codex configuration\n';

  assert.equal(await commands.get('bcDevToolset.configureCodexMcp')(), false);
  assert.equal(fixture.config(), fixture.host.concurrentConfig);
  assert.equal(fixture.globalInstructions(), undefined);
  assert.equal(fixture.hasTemporaryConfig(), false);
  assert.match(fixture.messages.join('\n'), /Codex configuration changed.*did not replace it.*Rerun the Codex MCP integration command/);
  fixture.verifyCopilotUnchanged();
});

test('Disable Codex MCP fails on a concurrent edit and preserves the integration setting and instructions', async t => {
  const fixture = configureFixture(t, { enabled: true });
  fixture.host.launcherPath = fixture.launcher('18.1.2842859');
  const commands = await fixture.start();
  const expected = `${fixture.config()}\n# Concurrent Codex configuration\n`;
  const instructions = fixture.globalInstructions();
  assert.ok(instructions);
  fixture.host.concurrentConfig = expected;

  assert.equal(await commands.get('bcDevToolset.disableCodexMcp')(), false);
  assert.equal(fixture.integrationEnabled(), true);
  assert.equal(fixture.config(), expected);
  assert.equal(fixture.globalInstructions(), instructions);
  assert.equal(fixture.hasTemporaryConfig(), false);
  assert.match(fixture.messages.join('\n'), /could not be disabled.*configuration changed.*Rerun the Codex MCP integration command/i);
  fixture.host.concurrentConfig = undefined;
  assert.equal(await commands.get('bcDevToolset.disableCodexMcp')(), true);
  assert.equal(fixture.integrationEnabled(), false);
  await fixture.start();
  assert.doesNotMatch(fixture.config(), /^\[mcp_servers\.al\]$/m);
  fixture.verifyCopilotUnchanged();
});
