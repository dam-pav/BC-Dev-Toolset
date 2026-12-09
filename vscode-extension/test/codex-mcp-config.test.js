'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  classifyCodexMcpConfiguration,
  reconcileMicrosoftAlMcpConfig,
  removeCodexMcpConfigContent,
  removeManagedMicrosoftAlMcpConfig,
  resolveCodexMcpIntegrationState,
  runCodexMcpIntegrationTransition,
  updateCodexMcpConfigContent
} = require('../codex-mcp-config');

const oldServerPath = 'C:\\Users\\Developer\\.vscode\\extensions\\dam-pav.bc-dev-toolset-1.2.0\\mcp-server.js';
const currentServerPath = 'C:\\Users\\Developer\\.vscode\\extensions\\dam-pav.bc-dev-toolset-1.2.2\\mcp-server.js';
const toolsetPath = 'C:\\Users\\Developer\\AppData\\Local\\BC-Dev-Toolset\\toolset';
const bridgeStateDirectory = 'C:\\Users\\Developer\\AppData\\Local\\Temp\\bc-dev-toolset-mcp\\instances';

test('updates a managed Codex MCP section and preserves unrelated tables', () => {
  const source = [
    '[projects."C:\\\\Source"]',
    'trust_level = "trusted"',
    '',
    '[mcp_servers.bc-dev-toolset]',
    'command = "node"',
    'args = ["C:\\\\old\\\\mcp-server.js"]',
    '',
    '[mcp_servers.bc-dev-toolset.env]',
    'BCDEVTOOLSET_MCP_TOOLSET_PATH = "C:\\\\old\\\\toolset"',
    '',
    '[mcp_servers.other]',
    'command = "other"',
    ''
  ].join('\n');

  const updated = updateCodexMcpConfigContent(source, { mcpServerPath: currentServerPath, toolsetPath, bridgeStateDirectory });

  assert.match(updated, /\[projects\."C:\\\\Source"\]/);
  assert.match(updated, /\[mcp_servers\.other\]/);
  assert.match(updated, /dam-pav\.bc-dev-toolset-1\.2\.2/);
  assert.doesNotMatch(updated, /C:\\\\old/);
  assert.match(updated, /BCDEVTOOLSET_MCP_BRIDGE_STATE_DIR/);
  assert.equal(updateCodexMcpConfigContent(updated, { mcpServerPath: currentServerPath, toolsetPath, bridgeStateDirectory }), updated);
});

test('classifies current and stale versioned extension paths', () => {
  const staleContent = updateCodexMcpConfigContent('', { mcpServerPath: oldServerPath, toolsetPath, bridgeStateDirectory });
  const currentContent = updateCodexMcpConfigContent('', { mcpServerPath: currentServerPath, toolsetPath, bridgeStateDirectory });

  assert.equal(classifyCodexMcpConfiguration(staleContent, currentServerPath).status, 'stale');
  assert.equal(classifyCodexMcpConfiguration(currentContent, currentServerPath).status, 'current');
});

test('does not classify an unrecognized custom server as migratable', () => {
  const content = updateCodexMcpConfigContent('', {
    mcpServerPath: 'C:\\Custom\\bc-dev-toolset\\mcp-server.js',
    toolsetPath,
    bridgeStateDirectory
  });

  assert.equal(classifyCodexMcpConfiguration(content, currentServerPath).status, 'custom');
});

test('round-trips generated paths containing spaces', () => {
  const serverPath = 'C:\\Users\\Dev User\\.vscode\\extensions\\dam-pav.bc-dev-toolset-1.2.2\\mcp-server.js';
  const content = updateCodexMcpConfigContent('', {
    mcpServerPath: serverPath,
    toolsetPath: 'C:\\Users\\Dev User\\BC Dev Toolset',
    bridgeStateDirectory
  });

  assert.equal(classifyCodexMcpConfiguration(content, serverPath).status, 'current');
});

test('removes only the BC Dev Toolset MCP tables', () => {
  const source = updateCodexMcpConfigContent('[mcp_servers.other]\ncommand = "other"\n', {
    mcpServerPath: currentServerPath,
    toolsetPath,
    bridgeStateDirectory
  });

  const updated = removeCodexMcpConfigContent(source);

  assert.match(updated, /\[mcp_servers\.other\]/);
  assert.doesNotMatch(updated, /mcp_servers\.bc-dev-toolset/);
});

test('reports missing and invalid configurations separately', () => {
  assert.equal(classifyCodexMcpConfiguration('', currentServerPath).status, 'missing');
  assert.equal(
    classifyCodexMcpConfiguration('[mcp_servers.bc-dev-toolset]\ncommand = "node"\n', currentServerPath).status,
    'invalid'
  );
});

test('migrates only undefined legacy settings with recognized configuration', () => {
  assert.deepEqual(resolveCodexMcpIntegrationState({
    explicitValue: undefined,
    migrationCompleted: false,
    allowLegacyMigration: true,
    configurationStatus: 'stale'
  }), {
    enabled: true,
    persistSetting: true,
    completeMigration: true
  });

  assert.equal(resolveCodexMcpIntegrationState({
    explicitValue: false,
    migrationCompleted: false,
    allowLegacyMigration: true,
    configurationStatus: 'stale'
  }).enabled, false);

  assert.equal(resolveCodexMcpIntegrationState({
    explicitValue: undefined,
    migrationCompleted: true,
    allowLegacyMigration: true,
    configurationStatus: 'stale'
  }).enabled, false);
});

test('repairs configuration before persisting migration state and retries failed setting writes', async () => {
  const calls = [];
  const settingError = new Error('configuration is not registered');
  const result = await runCodexMcpIntegrationTransition({
    enabled: true,
    persistSetting: true,
    completeMigration: true
  }, {
    applyConfiguration: async () => {
      calls.push('apply-configuration');
      return { enabled: true, changed: true, configPath: 'config.toml' };
    },
    persistSetting: async () => {
      calls.push('persist-setting');
      throw settingError;
    },
    completeMigration: async () => calls.push('complete-migration')
  });

  assert.deepEqual(calls, ['apply-configuration', 'persist-setting']);
  assert.equal(result.changed, true);
  assert.equal(result.settingPersisted, false);
  assert.equal(result.settingError, settingError);
});

const oldMicrosoftAlTool = 'C:\\Users\\Dev User\\.vscode\\extensions\\ms-dynamics-smb.al-17.0.2273547\\bin\\win32\\altool.exe';
const currentMicrosoftAlTool = 'C:\\Users\\Dev User\\.vscode\\extensions\\ms-dynamics-smb.al-18.1.2842859\\bin\\altool.exe';
const nextMicrosoftAlTool = 'C:\\Users\\Dev User\\.vscode\\extensions\\ms-dynamics-smb.al-18.2.0\\bin\\altool.exe';
const unrelatedMcpConfig = '[mcp_servers.other]\ncommand = "other"\n';

function stockMicrosoftAlConfig(command) {
  return [
    '[mcp_servers.al]',
    `command = ${JSON.stringify(command)}`,
    'args = ["launchmcpserver", "--transport", "stdio"]',
    ''
  ].join('\n');
}

test('registers the installed Microsoft AL MCP without an optional symbol server and refreshes it idempotently', () => {
  const first = reconcileMicrosoftAlMcpConfig(unrelatedMcpConfig, { launcherPath: currentMicrosoftAlTool });
  assert.equal(first.status, 'managed');
  assert.ok(first.content.includes(stockMicrosoftAlConfig(currentMicrosoftAlTool).split('\n')[1]));
  assert.ok(first.content.includes('args = ["launchmcpserver", "--transport", "stdio"]'));
  assert.ok(first.content.includes(unrelatedMcpConfig));
  assert.doesNotMatch(first.content, /mcp_servers\.al-symbols-mcp/);

  const refreshed = reconcileMicrosoftAlMcpConfig(first.content, { launcherPath: nextMicrosoftAlTool });
  assert.equal(refreshed.status, 'managed');
  assert.match(refreshed.content, /ms-dynamics-smb\.al-18\.2\.0/);
  assert.doesNotMatch(refreshed.content, /ms-dynamics-smb\.al-18\.1/);
  assert.equal((refreshed.content.match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);
  assert.deepEqual(reconcileMicrosoftAlMcpConfig(refreshed.content, { launcherPath: nextMicrosoftAlTool }), refreshed);
});

test('explicit setup repairs only a recognized stale Microsoft AL launcher', () => {
  const source = `${stockMicrosoftAlConfig(oldMicrosoftAlTool)}\n${unrelatedMcpConfig}`;
  const automatic = reconcileMicrosoftAlMcpConfig(source, { launcherPath: currentMicrosoftAlTool });
  assert.deepEqual(automatic, { status: 'preserved', content: source });

  const checked = [];
  const repaired = reconcileMicrosoftAlMcpConfig(source, {
    launcherPath: currentMicrosoftAlTool,
    isStaleStockPath(launcherPath) {
      checked.push(launcherPath);
      return launcherPath === oldMicrosoftAlTool;
    }
  });
  assert.deepEqual(checked, [oldMicrosoftAlTool]);
  assert.equal(repaired.status, 'managed');
  assert.match(repaired.content, /ms-dynamics-smb\.al-18\.1/);
  assert.doesNotMatch(repaired.content, /ms-dynamics-smb\.al-17\.0/);
  assert.equal((repaired.content.match(/^\[mcp_servers\.al\]$/gm) || []).length, 1);
  assert.ok(repaired.content.includes(unrelatedMcpConfig));
});

test('preserves Microsoft AL entries with custom launchers, project args, child tables, or disabled settings', () => {
  const stock = stockMicrosoftAlConfig(oldMicrosoftAlTool);
  const fixtures = [
    stockMicrosoftAlConfig('C:\\Custom Tools\\LaunchAl.cmd'),
    stock.replace('"--transport"', '"C:/Specific Project", "--transport"'),
    `${stock}enabled = false\n`,
    `${stock}\n[mcp_servers.al.env]\nAL_WORKSPACE = "custom"\n`,
    `${stock}\n[mcp_servers.al.tools.al_publish]\nenabled = false\n`,
    stock.replace('[mcp_servers.al]', '[mcp_servers."al"]')
  ];

  for (const fixture of fixtures) {
    const source = `${fixture}\n${unrelatedMcpConfig}`;
    assert.deepEqual(reconcileMicrosoftAlMcpConfig(source, {
      launcherPath: currentMicrosoftAlTool,
      isStaleStockPath: () => assert.fail('User-managed launcher was considered for migration')
    }), { status: 'preserved', content: source }, fixture);
    assert.equal(removeManagedMicrosoftAlMcpConfig(source), source, fixture);
  }
});

test('disablement and missing ALTool remove only a managed Microsoft launcher', () => {
  const managed = reconcileMicrosoftAlMcpConfig(unrelatedMcpConfig, { launcherPath: currentMicrosoftAlTool }).content;
  assert.equal(removeManagedMicrosoftAlMcpConfig(managed).trim(), unrelatedMcpConfig.trim());

  const unavailable = reconcileMicrosoftAlMcpConfig(managed);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.content.trim(), unrelatedMcpConfig.trim());
  assert.deepEqual(reconcileMicrosoftAlMcpConfig(unrelatedMcpConfig), {
    status: 'unavailable',
    content: unrelatedMcpConfig
  });

  const manuallyEdited = managed.replace('"--transport"', '"C:/Specific Project", "--transport"');
  assert.deepEqual(reconcileMicrosoftAlMcpConfig(manuallyEdited), { status: 'preserved', content: manuallyEdited });
  assert.equal(removeManagedMicrosoftAlMcpConfig(manuallyEdited), manuallyEdited);

  const customLauncher = managed.replace(/^command = .*altool\.exe.*$/m, 'command = "C:/Custom Tools/LaunchAl.cmd"');
  assert.notEqual(customLauncher, managed);
  assert.deepEqual(reconcileMicrosoftAlMcpConfig(customLauncher, { launcherPath: nextMicrosoftAlTool }), {
    status: 'preserved',
    content: customLauncher
  });
  assert.equal(removeManagedMicrosoftAlMcpConfig(customLauncher), customLauncher);
});

test('refreshes and removes a managed Microsoft AL launcher while preserving the next table comment', () => {
  const adjacentTable = `# Notes for the next MCP server\n${unrelatedMcpConfig}`;
  const managed = reconcileMicrosoftAlMcpConfig('', { launcherPath: currentMicrosoftAlTool }).content;
  const source = `${managed}\n${adjacentTable}`;

  const refreshed = reconcileMicrosoftAlMcpConfig(source, { launcherPath: nextMicrosoftAlTool });
  assert.equal(refreshed.status, 'managed');
  assert.match(refreshed.content, /ms-dynamics-smb\.al-18\.2/);
  assert.doesNotMatch(refreshed.content, /ms-dynamics-smb\.al-18\.1/);
  assert.ok(refreshed.content.endsWith(adjacentTable));
  assert.equal(removeManagedMicrosoftAlMcpConfig(source).trim(), adjacentTable.trim());
});

test('does not duplicate a user registration whose TOML server key contains Unicode escapes', () => {
  const fixtures = [
    stockMicrosoftAlConfig(oldMicrosoftAlTool).replace('[mcp_servers.al]', String.raw`[mcp_servers."a\u006c"]`),
    stockMicrosoftAlConfig(oldMicrosoftAlTool).replace('[mcp_servers.al]', String.raw`["mcp_serve\u0072s".al]`)
  ];

  for (const source of fixtures) {
    assert.deepEqual(reconcileMicrosoftAlMcpConfig(source, {
      launcherPath: currentMicrosoftAlTool,
      isStaleStockPath: () => assert.fail('User-managed launcher was considered for migration')
    }), { status: 'preserved', content: source });
  }
});
