'use strict';

const path = require('path');
const { createHash } = require('node:crypto');

const serverTableName = 'mcp_servers.bc-dev-toolset';
const environmentTableName = `${serverTableName}.env`;
const microsoftAlServer = { name: 'al', owner: 'Microsoft AL MCP', readStockPath: getMicrosoftAlLauncher };
const alSymbolsServer = { name: 'al-symbols-mcp', owner: 'AL Dependency MCP' };

function reconcileMicrosoftAlMcpConfig(content, { launcherPath, isStaleStockPath } = {}) {
  const registration = findManagedMcpRegistration(content, microsoftAlServer);
  const managed = registration?.managed;
  const canReplace = !managed && launcherPath && registration?.stockPath && isStaleStockPath?.(registration.stockPath);
  if (registration && !managed && !canReplace) {
    return { content, status: 'preserved' };
  }
  if (!launcherPath) {
    return { content: removeManagedMicrosoftAlMcpConfig(content), status: 'unavailable' };
  }

  return renderManagedMcpRegistration(content, microsoftAlServer, registration, [
    `command = ${JSON.stringify(launcherPath)}`,
    'args = ["launchmcpserver", "--transport", "stdio"]'
  ]);
}

function reconcileAlSymbolsMcpConfig(content, server) {
  const registration = findManagedMcpRegistration(content, alSymbolsServer);
  if (registration && !registration.managed) return { content, status: 'preserved' };
  if (!server) return { content: removeManagedAlSymbolsMcpConfig(content), status: 'unavailable' };
  const fields = [`command = ${JSON.stringify(server.command)}`, `args = ${JSON.stringify(server.args)}`];
  if (server.env?.AL_CLI_PATH) fields.push(`env = { AL_CLI_PATH = ${JSON.stringify(server.env.AL_CLI_PATH)} }`);
  return renderManagedMcpRegistration(content, alSymbolsServer, registration, fields);
}

function renderManagedMcpRegistration(content, descriptor, registration, fields) {
  const section = [`[mcp_servers.${descriptor.name}]`, getMcpOwnershipComment(descriptor, fields), ...fields];
  const block = `${section.join('\n')}\n`;
  const windowsLineEndings = content.includes('\r\n');
  const formattedBlock = windowsLineEndings ? block.replaceAll('\n', '\r\n') : block;
  if (registration) {
    return { content: replaceMcpSection(content, registration, formattedBlock), status: 'managed' };
  }
  const newline = windowsLineEndings ? '\r\n' : '\n';
  const separator = !content ? '' : content.endsWith(newline) ? newline : newline.repeat(2);
  return { content: `${content}${separator}${formattedBlock}`, status: 'managed' };
}

function removeManagedMicrosoftAlMcpConfig(content) {
  return removeManagedMcpRegistration(content, microsoftAlServer);
}

function removeManagedAlSymbolsMcpConfig(content) {
  return removeManagedMcpRegistration(content, alSymbolsServer);
}

function removeManagedMcpRegistration(content, descriptor) {
  const registration = findManagedMcpRegistration(content, descriptor);
  return registration?.managed ? replaceMcpSection(content, registration, '') : content;
}

function replaceMcpSection(content, { start, end }, replacement) {
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`;
}

function findManagedMcpRegistration(content, descriptor) {
  // Blank multiline strings before identifying TOML headers and assignments. Keep offsets intact.
  const structuralContent = content.replace(/#.*$|"""(?:\\[\s\S]|(?!""")[\s\S])*"""|'''(?:(?!''')[\s\S])*'''|"(?:\\.|[^"\r\n])*"|'[^'\r\n]*'/gm,
    (token) => token.startsWith('"""') || token.startsWith("'''") ? token.replace(/[^\r\n]/g, ' ') : token);
  const serverTable = /^\[\s*mcp_servers\s*\]/;
  const header = `[mcp_servers.${descriptor.name}]`;
  const namedTable = /^\[\[?\s*mcp_servers\s*\.\s*([a-zA-Z0-9_-]+)(?=\s*[.\]])/;
  const rootAssignment = /^mcp_servers\s*(?:=|\.\s*([a-zA-Z0-9_-]+)\s*[.=])/;
  const serverAssignment = /^([a-zA-Z0-9_-]+)\s*[.=]/;
  let section;
  let conflicting = false;
  let table = '';

  for (const match of structuralContent.matchAll(/[^\r\n]+/g)) {
    const rawLine = match[0].trim();
    const line = normalizeMcpTomlKeys(rawLine, descriptor.name);
    if (line.startsWith('[')) {
      if (section && section.end === undefined) section.end = match.index;
      if (namedTable.exec(line)?.[1] === descriptor.name) {
        if (section || rawLine !== header) conflicting = true;
        else section = { start: match.index };
      }
      table = serverTable.test(line) ? 'servers' : 'other';
    } else if (table === 'servers' && serverAssignment.exec(line)?.[1] === descriptor.name) {
      conflicting = true;
    } else if (!table) {
      const assignment = rootAssignment.exec(line);
      if (assignment && (assignment[1] === undefined || assignment[1] === descriptor.name)) conflicting = true;
    }
  }
  if (conflicting || !section) return conflicting ? {} : undefined;

  const text = content.slice(section.start, section.end ?? content.length);
  const lines = [...text.matchAll(/^[^\r\n]+/gm)];
  const ownership = lines[1]?.[0];
  const tagged = ownership?.startsWith(`# Managed by BC Dev Toolset: ${descriptor.owner} `);
  const lastField = lines.findLast((line) => line[0].trim() && !line[0].trimStart().startsWith('#'));
  const fields = lines.slice(tagged ? 2 : 1, lines.indexOf(lastField) + 1).map((line) => line[0]).filter((line) => line.trim());
  const managed = tagged && ownership === getMcpOwnershipComment(descriptor, fields);
  if (tagged && !managed) return {};
  const stockPath = !managed && fields.length === 2 ? descriptor.readStockPath?.(fields) : undefined;
  if (lines[0]?.[0] !== header || (!managed && !stockPath)) return {};
  const end = section.start + lastField.index + lastField[0].length;
  const newline = text.slice(end - section.start).match(/^\r?\n/)?.[0] || '';
  return { start: section.start, end: end + newline.length, managed, stockPath };
}

function getMcpOwnershipComment(descriptor, fields) {
  // Fingerprint the generated settings so manual edits release Toolset ownership.
  const fingerprint = createHash('sha256').update(fields.join('\n')).digest('hex');
  return `# Managed by BC Dev Toolset: ${descriptor.owner} ${fingerprint}`;
}

function normalizeMcpTomlKeys(line, serverName) {
  return line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (token) => {
    let key;
    try {
      key = token.startsWith("'") ? token.slice(1, -1) : JSON.parse(token.replace(/\\U0000([0-9a-f]{4})/gi, '\\u$1'));
    } catch {
      return token;
    }
    return key === serverName || key === 'mcp_servers' ? key : token;
  });
}

function getMicrosoftAlLauncher(fields) {
  const command = fields.find((line) => /^\s*command\s*=/.test(line))?.replace(/^\s*command\s*=\s*/, '').trim();
  const args = fields.find((line) => /^\s*args\s*=/.test(line))?.replace(/^\s*args\s*=\s*/, '').trim();
  const stockArgs = /^\[\s*(['"])launchmcpserver\1\s*,\s*(['"])--transport\2\s*,\s*(['"])stdio\3\s*,?\s*\]$/;
  if (!command || !stockArgs.test(args || '')) return undefined;
  let commandPath;
  try {
    commandPath = /^'[^']+'$/.test(command) ? command.slice(1, -1) : JSON.parse(command);
  } catch {
    return undefined;
  }
  const absolute = typeof commandPath === 'string' && (path.posix.isAbsolute(commandPath) || path.win32.isAbsolute(commandPath));
  return absolute && isStockMicrosoftAlLauncher(commandPath) ? commandPath : undefined;
}

function isStockMicrosoftAlLauncher(commandPath) {
  const [executable, parent, grandparent, versioned] = commandPath.toLowerCase().replaceAll('\\', '/').split('/').reverse();
  if (executable !== 'altool' && executable !== 'altool.exe') return false;
  const installation = parent === 'bin' ? grandparent : grandparent === 'bin' && /^[a-z\d-]+$/.test(parent) ? versioned : undefined;
  const prefix = 'ms-dynamics-smb.al-';
  if (!installation?.startsWith(prefix)) return false;
  const version = installation.slice(prefix.length);
  const separator = version.indexOf('-');
  const core = separator === -1 ? version : version.slice(0, separator);
  const components = core.split('.');
  return components.length > 1 && components.every((component) => /^\d+$/.test(component)) &&
    (separator === -1 || /^[a-z\d-]+$/.test(version.slice(separator + 1)));
}

function updateCodexMcpConfigContent(content, values) {
  const normalizedContent = content || '';
  const withoutExistingSection = removeCodexMcpConfigContent(normalizedContent).trimEnd();
  const section = [
    `[${serverTableName}]`,
    'command = "node"',
    `args = [${quoteTomlString(values.mcpServerPath)}]`,
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 7200',
    '',
    `[${environmentTableName}]`,
    'BCDEVTOOLSET_MCP_TOOL_SETTINGS_SOURCE = "bridge"',
    `BCDEVTOOLSET_MCP_TOOLSET_PATH = ${quoteTomlString(values.toolsetPath)}`,
    `BCDEVTOOLSET_MCP_BRIDGE_STATE_DIR = ${quoteTomlString(values.bridgeStateDirectory)}`,
    ''
  ].join('\n');

  return `${withoutExistingSection}${withoutExistingSection ? '\n\n' : ''}${section}`;
}

function removeCodexMcpConfigContent(content) {
  return removeTomlTableSection(
    removeTomlTableSection(content || '', environmentTableName),
    serverTableName
  );
}

function removeTomlTableSection(content, tableName) {
  const lines = String(content || '').split(/\r?\n/);
  const result = [];
  const tableHeader = `[${tableName}]`;
  let skipping = false;

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith('[') && trimmedLine.endsWith(']')) {
      if (trimmedLine === tableHeader) {
        skipping = true;
        continue;
      }

      skipping = false;
    }

    if (!skipping) {
      result.push(line);
    }
  }

  return result.join('\n');
}

function quoteTomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function getCodexMcpConfiguredServerPath(content) {
  const table = getTomlTableContent(content, serverTableName);
  if (!table) {
    return '';
  }

  const argsMatch = table.match(/^\s*args\s*=\s*\[\s*("(?:\\.|[^"\\])*")/m);
  if (!argsMatch) {
    return '';
  }

  try {
    return JSON.parse(argsMatch[1]);
  } catch (error) {
    return '';
  }
}

function getTomlTableContent(content, tableName) {
  const lines = String(content || '').split(/\r?\n/);
  const tableHeader = `[${tableName}]`;
  const result = [];
  let collecting = false;

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith('[') && trimmedLine.endsWith(']')) {
      if (trimmedLine === tableHeader) {
        collecting = true;
        continue;
      }

      if (collecting) {
        break;
      }
    }

    if (collecting) {
      result.push(line);
    }
  }

  return collecting ? result.join('\n') : '';
}

function classifyCodexMcpConfiguration(content, expectedServerPath) {
  const configuredServerPath = getCodexMcpConfiguredServerPath(content);
  if (!configuredServerPath) {
    return {
      status: getTomlTableContent(content, serverTableName) ? 'invalid' : 'missing',
      configuredServerPath: ''
    };
  }

  if (arePathsEqual(configuredServerPath, expectedServerPath)) {
    return { status: 'current', configuredServerPath };
  }

  return {
    status: isRecognizedVersionedServerPath(configuredServerPath) ? 'stale' : 'custom',
    configuredServerPath
  };
}

function arePathsEqual(first, second) {
  if (!first || !second) {
    return false;
  }

  const normalize = (value) => path.resolve(value).replace(/\\/g, '/').toLowerCase();
  return normalize(first) === normalize(second);
}

function isRecognizedVersionedServerPath(serverPath) {
  return /[\\/]dam-pav\.bc-dev-toolset-[^\\/]+[\\/]mcp-server\.js$/i.test(String(serverPath || ''));
}

function resolveCodexMcpIntegrationState(options) {
  if (options.explicitValue !== undefined) {
    return {
      enabled: options.explicitValue === true,
      persistSetting: false,
      completeMigration: !options.migrationCompleted
    };
  }

  if (!options.allowLegacyMigration || options.migrationCompleted) {
    return { enabled: false, persistSetting: false, completeMigration: false };
  }

  return {
    enabled: options.configurationStatus === 'current' || options.configurationStatus === 'stale',
    persistSetting: true,
    completeMigration: true
  };
}

async function runCodexMcpIntegrationTransition(state, actions) {
  let configurationResult = { enabled: state.enabled, changed: false };
  if (state.enabled) {
    configurationResult = await actions.applyConfiguration();
  }

  let settingPersisted = !state.persistSetting;
  let settingError;
  if (state.persistSetting) {
    try {
      await actions.persistSetting(state.enabled);
      settingPersisted = true;
    } catch (error) {
      settingError = error;
    }
  }

  if (state.completeMigration && settingPersisted) {
    await actions.completeMigration();
  }

  return {
    ...configurationResult,
    enabled: state.enabled,
    settingPersisted,
    settingError
  };
}

module.exports = {
  classifyCodexMcpConfiguration,
  getCodexMcpConfiguredServerPath,
  isRecognizedVersionedServerPath,
  reconcileAlSymbolsMcpConfig,
  reconcileMicrosoftAlMcpConfig,
  removeCodexMcpConfigContent,
  removeManagedAlSymbolsMcpConfig,
  removeManagedMicrosoftAlMcpConfig,
  resolveCodexMcpIntegrationState,
  runCodexMcpIntegrationTransition,
  updateCodexMcpConfigContent
};
