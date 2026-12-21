#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { resolveToolSettings } = require('./mcp-tool-settings');
let startupToolSettings = resolveToolSettings(parseJsonEnvironmentValue(process.env.BCDEVTOOLSET_MCP_TOOL_SETTINGS));
const childProcess = require('child_process');
const http = require('http');
const os = require('os');
const bridgeIdentity = require('./mcp-bridge-identity');
const { authorizeExplicitPath, authorizeRoot, resolveWithinRoot } = require('./path-security');
const { parseSettingsJsonc } = require('./settings-migration');
const { dataTools, validateDataArguments } = require('./bc-data-tools');
const { alDebugTools, alDebugError, toolNames: alDebugToolNames } = require('./al-debug-tools');
const { getMissingTestWorkspaceFolderMessage, missingTestWorkspaceFolderCode, normalizeTestCodeunitIds } = require('./test-codeunit-selection');
const { readAgentInstructions } = require('./agent-instructions');

const defaultProtocolVersion = '2025-11-25';
const toolsetPath = authorizeRoot(process.env.BCDEVTOOLSET_MCP_TOOLSET_PATH || path.resolve(__dirname, '..'), 'BC Dev Toolset MCP toolset path');
const operationsPath = resolveWithinRoot(toolsetPath, 'operations', 'operations.json');
const bridgePath = resolveWithinRoot(toolsetPath, 'Invoke-BcDevToolsetOperation.ps1');
const defaultWorkspacePath = process.env.BCDEVTOOLSET_MCP_WORKSPACE_PATH || process.cwd();
const defaultWorkspaceFile = process.env.BCDEVTOOLSET_MCP_WORKSPACE_FILE || '';
const defaultWorkspaceContext = parseJsonEnvironmentValue(process.env.BCDEVTOOLSET_MCP_WORKSPACE_CONTEXT);
const defaultLocalSettingsPath = process.env.BCDEVTOOLSET_MCP_LOCAL_SETTINGS_PATH || '';
const defaultPowerShellExecutable = process.env.BCDEVTOOLSET_MCP_POWERSHELL_EXECUTABLE || 'pwsh';
const bridgeStateDirectory = process.env.BCDEVTOOLSET_MCP_BRIDGE_STATE_DIR || path.join(os.tmpdir(), 'bc-dev-toolset-mcp', 'instances');
const bridgeBinding = resolveBridgeBinding();
const bridgeUrl = bridgeBinding.url || '';
const bridgeToken = bridgeBinding.token || '';
const outputLimit = 60000;
const bridgeRequestTimeouts = new Map([
  ['/handshake', 5000],
  ['/tool-settings', 5000],
  ['/al-debug-call', 30000],
  ['/data-call', 70000],
  ['/test-codeunit-catalog', 30000]
]);

let inputBuffer = Buffer.alloc(0);
let waitingForMessageLogged = false;
let transportMode = 'unknown';
let bridgeHandshakePromise;
let startupToolSettingsPromise;
const toolSettingsFromBridge = process.env.BCDEVTOOLSET_MCP_TOOL_SETTINGS_SOURCE === 'bridge';

async function ensureStartupToolSettings() {
  if (!toolSettingsFromBridge) return;
  startupToolSettingsPromise ||= (async () => {
    if (!shouldUseTerminalBridge()) {
      throw new Error('Workspace tool settings require the BC Dev Toolset VS Code bridge. Start or reload the matching VS Code extension host, then restart the MCP client.');
    }
    const response = await postBridgeJson('/tool-settings', {});
    const settings = response.body && response.body.toolSettings;
    if (response.statusCode !== 200 || !settings || typeof settings !== 'object' || Array.isArray(settings) ||
        !Object.keys(startupToolSettings).every((name) => typeof settings[name] === 'boolean')) {
      throw new Error('The workspace bridge did not provide complete MCP tool settings. Update or reload the VS Code extension host, then restart the MCP client.');
    }
    startupToolSettings = resolveToolSettings(settings);
  })();
  await startupToolSettingsPromise;
}

function startServer() {
  log(`started pid=${process.pid} node=${process.execPath}`);
  log(`toolsetPath=${toolsetPath}`);
  log(`bridge=${bridgeBinding.instanceId ? `instance=${bridgeBinding.instanceId} protocol=${bridgeBinding.protocolVersion} extensionHostPid=${bridgeBinding.extensionHostPid}` : '(none)'}`);
  log(`workspace=${(bridgeBinding.workspace && (bridgeBinding.workspace.workspaceFilePath || bridgeBinding.workspace.workspacePath)) || '(none)'}`);

  process.stdin.on('data', (chunk) => {
    log(`stdin ${chunk.length} bytes`);
    inputBuffer = Buffer.concat([inputBuffer, chunk]);
    readBufferedMessages();
  });
}

function send(message) {
  const body = JSON.stringify(message);
  log(`response id=${Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : '(notification)'} mode=${transportMode} bytes=${Buffer.byteLength(body, 'utf8')}`);
  if (transportMode === 'raw-json') {
    process.stdout.write(`${body}\n`);
    return;
  }

  const bodyLength = Buffer.byteLength(body, 'utf8');
  process.stdout.write(`Content-Length: ${bodyLength}\r\n\r\n${body}`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendNotification(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function readBufferedMessages() {
  while (true) {
    if (inputBuffer.length === 0) {
      return;
    }

    const headerBoundary = findHeaderBoundary(inputBuffer);
    if (!headerBoundary) {
      if (tryReadRawJsonMessage()) {
        continue;
      }

      logWaitingForMessage('header-boundary-not-found');
      return;
    }

    const header = inputBuffer.slice(0, headerBoundary.index).toString('utf8');
    const contentLengthMatch = header.match(/content-length:\s*(\d+)/i);
    if (!contentLengthMatch) {
      inputBuffer = inputBuffer.slice(headerBoundary.index + headerBoundary.length);
      sendError(null, -32600, 'Missing Content-Length header.');
      continue;
    }

    const bodyLength = Number(contentLengthMatch[1]);
    const messageStart = headerBoundary.index + headerBoundary.length;
    const messageEnd = messageStart + bodyLength;
    if (inputBuffer.length < messageEnd) {
      logWaitingForMessage(`body-incomplete headerBytes=${headerBoundary.index} boundaryBytes=${headerBoundary.length} bodyBytes=${bodyLength} bufferedBytes=${inputBuffer.length}`);
      return;
    }

    const body = inputBuffer.slice(messageStart, messageEnd).toString('utf8');
    inputBuffer = inputBuffer.slice(messageEnd);
    transportMode = 'framed';
    waitingForMessageLogged = false;
    void handleMessage(body);
  }
}

function tryReadRawJsonMessage() {
  const newlineIndex = inputBuffer.indexOf('\n');
  if (newlineIndex >= 0) {
    const text = inputBuffer
      .slice(0, newlineIndex)
      .toString('utf8')
      .trim();

    if (!text) {
      inputBuffer = inputBuffer.slice(newlineIndex + 1);
      return true;
    }

    if (!text.startsWith('{')) {
      inputBuffer = inputBuffer.slice(newlineIndex + 1);
      return transportMode === 'raw-json';
    }

    inputBuffer = inputBuffer.slice(newlineIndex + 1);
    transportMode = 'raw-json';
    waitingForMessageLogged = false;
    void handleMessage(text);
    return true;
  }

  // Preserve compatibility with clients that send one JSON message without a delimiter.
  const firstNonWhitespaceByte = inputBuffer.find(
    (byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0d
  );
  if (firstNonWhitespaceByte !== 0x7b) {
    return false;
  }

  const text = inputBuffer.toString('utf8').trim();

  try {
    JSON.parse(text);
  } catch (error) {
    return false;
  }

  transportMode = 'raw-json';
  inputBuffer = Buffer.alloc(0);
  waitingForMessageLogged = false;
  void handleMessage(text);
  return true;
}

function findHeaderBoundary(buffer) {
  const crlfIndex = buffer.indexOf('\r\n\r\n');
  const lfIndex = buffer.indexOf('\n\n');

  if (crlfIndex < 0 && lfIndex < 0) {
    return undefined;
  }

  if (crlfIndex >= 0 && (lfIndex < 0 || crlfIndex <= lfIndex)) {
    return { index: crlfIndex, length: 4 };
  }

  return { index: lfIndex, length: 2 };
}

async function handleMessage(body) {
  let message;
  try {
    message = JSON.parse(body);
  } catch (error) {
    log(`invalid-json ${error.message} bodyPreview=${formatPreview(body)}`);
    sendError(null, -32700, `Invalid JSON: ${error.message}`);
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
    log(`notification ${message.method || '(unknown)'}`);
    return;
  }

  log(`request ${message.method || '(unknown)'} id=${message.id}`);

  try {
    switch (message.method) {
      case 'initialize':
        await ensureStartupToolSettings();
        sendResult(message.id, {
          protocolVersion: getProtocolVersion(message),
          capabilities: { tools: {}, resources: {} },
          instructions: getServerInstructions(),
          serverInfo: {
            name: 'bc-dev-toolset',
            version: process.env.BCDEVTOOLSET_MCP_EXTENSION_VERSION || '0.0.0'
          }
        });
        break;
      case 'tools/list':
        await ensureStartupToolSettings();
        log(`tools/list enabled=${getToolsForList().map((tool) => tool.name).join(',') || '(none)'}`);
        sendResult(message.id, { tools: getToolsForList() });
        break;
      case 'tools/call':
        sendResult(message.id, await callTool(message.params || {}));
        break;
      case 'resources/list':
        sendResult(message.id, { resources: getResources() });
        break;
      case 'resources/read':
        sendResult(message.id, await readResource(message.params || {}));
        break;
      case 'resources/templates/list':
        sendResult(message.id, { resourceTemplates: [] });
        break;
      case 'prompts/list':
        sendResult(message.id, { prompts: [] });
        break;
      case 'ping':
        sendResult(message.id, {});
        break;
      default:
        sendError(message.id, -32601, `Unsupported method: ${message.method}`);
        break;
    }
  } catch (error) {
    sendError(message.id, -32603, error.message);
  }
}

function getServerInstructions() {
  return [
    readAgentInstructions(),
    'Use bc_dev_toolset_show_help or read bcdevtoolset://help/readme when the user wants to explore, understand, configure, or troubleshoot BC Dev Toolset itself.',
    'The AL test operation reports each completed stage through MCP progress notifications while it runs, then returns a compiled stage and test report. Treat its included failure diagnostics as definitive and do not rerun the build or tests merely to retrieve output.',
    'If bc_dev_toolset_al_runner_test reports an AL Runner tool failure rather than an AL compilation or test failure, report that distinction and suggest bc_dev_toolset_invoke_tests as the container-based fallback. Do not invoke the fallback automatically unless the user asks to proceed with it.',
    'Before answering questions about the active VS Code workspace, workspace file, workspace folders, AL project path, app.json location, .code-workspace settings, local .bcdevtoolset settings path, or AL settings such as assembly probing paths, call bc_dev_toolset_get_workspace or read bcdevtoolset://workspace/current. Do not infer the workspace by scanning parent folders unless this tool/resource is unavailable.',
    'Use bc_dev_toolset_show_active_licenses for requests about the current container license. Use bc_dev_toolset_new_docker_container for creating or recreating containers.',
  ].join('\n');
}

function getProtocolVersion(message) {
  return message.params && message.params.protocolVersion
    ? message.params.protocolVersion
    : defaultProtocolVersion;
}

function getTools() {
  const tools = [
    {
      name: 'bc_dev_toolset_get_workspace',
      description: 'Use this tool first whenever the user asks about the current workspace, active VS Code workspace file, workspace folders, AL project context, app.json location, .code-workspace settings, local .bcdevtoolset settings path, or AL settings such as assembly probing paths. Returns the active VS Code workspace context known to BC Dev Toolset. Do not guess by scanning folders before calling this.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    {
      name: 'bc_dev_toolset_get_operation_status',
      description: 'Get status for a BC Dev Toolset MCP operation session, including pending prompts and captured completion output.',
      inputSchema: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: {
            type: 'string',
            description: 'Session ID returned by an operation that is waiting for input.'
          }
        }
      }
    },
    {
      name: 'bc_dev_toolset_answer_operation_prompt',
      description: 'Answer a pending BC Dev Toolset operation prompt. Use only when a prior operation result or status says it is waiting for input.',
      inputSchema: {
        type: 'object',
        required: ['sessionId', 'answer'],
        properties: {
          sessionId: {
            type: 'string',
            description: 'Session ID returned by the waiting operation.'
          },
          answer: {
            anyOf: [
              { type: 'string' },
              { type: 'boolean' },
              { type: 'number' }
            ],
            description: 'Prompt answer. Use yes/no or true/false for confirmation prompts; use the requested text or choice value for other prompt types.'
          },
          statusTimeoutSeconds: {
            type: 'number',
            description: 'Optional seconds to wait for the resumed operation to complete or reach another prompt. Defaults to 3600.'
          }
        }
      }
    }
  ];
  tools.push(...getOperationTools());
  tools.push(
    {
      name: 'list_bc_dev_toolset_operations',
      description: 'List BC Dev Toolset operation IDs. Use this only for diagnostics or when no direct bc_dev_toolset_* tool matches the request.',
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Optional operation category filter.'
          }
        }
      }
    },
    {
      name: 'run_bc_dev_toolset_operation',
      description: 'Run a BC Dev Toolset operation by operationId. Prefer direct bc_dev_toolset_* tools for natural-language user requests.',
      inputSchema: {
        type: 'object',
        required: ['operationId'],
        properties: {
          operationId: {
            type: 'string',
            description: 'Operation ID from list_bc_dev_toolset_operations.'
          },
          workspacePath: {
            type: 'string',
            description: 'Optional workspace path. Defaults to the workspace that registered the MCP server.'
          },
          workspaceFile: {
            type: 'string',
            description: 'Optional .code-workspace file path.'
          },
          localSettingsPath: {
            type: 'string',
            description: 'Optional .bcdevtoolset/settings.json path.'
          },
          settingsPath: {
            type: 'string',
            description: 'Optional legacy settings path passed to the PowerShell bridge.'
          },
          powershellExecutable: {
            type: 'string',
            description: 'Optional PowerShell executable. Defaults to the extension setting.'
          },
          nonInteractive: {
            type: 'boolean',
            description: 'Run with BCDEVTOOLSET_NON_INTERACTIVE enabled. Defaults to true.'
          },
          confirm: {
            type: 'boolean',
            description: 'Required for operations marked as requiring confirmation.'
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Maximum runtime in seconds. Defaults to 3600.'
          }
        }
      }
    }
  );

  return tools;
}

function getLegacyTools() {
  return [
    {
      name: 'show_active_container_licenses',
      description: 'Show active Business Central container license information for the current workspace. Legacy alias for bc_dev_toolset_show_active_licenses.',
      inputSchema: {
        type: 'object',
        properties: {
          workspacePath: {
            type: 'string',
            description: 'Optional workspace path. Defaults to the workspace that registered the MCP server.'
          },
          workspaceFile: {
            type: 'string',
            description: 'Optional .code-workspace file path.'
          },
          localSettingsPath: {
            type: 'string',
            description: 'Optional .bcdevtoolset/settings.json path.'
          },
          timeoutSeconds: {
            type: 'number',
            description: 'Maximum runtime in seconds. Defaults to 3600.'
          }
        }
      }
    }
  ];
}

function getResources() {
  return [
    {
      uri: 'bcdevtoolset://help/readme',
      name: 'BC Dev Toolset Help',
      description: 'The bundled BC Dev Toolset repository README with setup, operation, configuration, and troubleshooting guidance.',
      mimeType: 'text/markdown'
    },
    {
      uri: 'bcdevtoolset://workspace/current',
      name: 'Current BC Dev Toolset Workspace Context',
      description: 'Active VS Code workspace context known to BC Dev Toolset: workspace file, folders, active AL project, app.json, local settings path, and effective AL settings.',
      mimeType: 'application/json'
    }
  ];
}

async function readResource(params) {
  const uri = String(params.uri || '').trim();
  if (uri === 'bcdevtoolset://help/readme') {
    return {
      contents: [
        {
          uri,
          mimeType: 'text/markdown',
          text: readHelpContent()
        }
      ]
    };
  }

  if (uri === 'bcdevtoolset://workspace/current') {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(await getWorkspaceContextObject(), null, 2)
        }
      ]
    };
  }

  throw new Error(`Unknown resource: ${uri}`);
}

function readHelpContent() {
  const readmePath = resolveWithinRoot(toolsetPath, 'README.md');
  if (!fs.existsSync(readmePath)) {
    throw new Error(`BC Dev Toolset help was not found at ${readmePath}.`);
  }

  return fs.readFileSync(readmePath, 'utf8');
}

function getAllTools() {
  return [...getTools(), ...getLegacyTools(), ...dataTools, ...alDebugTools];
}

function getToolsForList() {
  return getAllTools().filter((tool) => startupToolSettings[tool.name] === true);
}

function getToolByName(toolName) {
  return getAllTools().find((tool) => tool.name === toolName);
}

function getGenericToolsForDocumentation() {
  return [
    {
      name: 'list_bc_dev_toolset_operations',
      inputSchema: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Optional operation category filter.'
          }
        }
      }
    }
  ];
}

async function callTool(params) {
  await ensureStartupToolSettings();
  if (!getToolsForList().some((tool) => tool.name === params.name)) {
    if (dataTools.some(tool => tool.name === params.name)) return dataToolError('disabled', 'This BC Data tool is disabled. Enable it in Configure MCP Tools and restart the MCP client.');
    return textResult(`Tool is disabled or unknown: ${params.name}. Enable its BC Dev Toolset user or workspace setting and restart the MCP server/client.`, true);
  }
  const targetOperation = params.name === 'run_bc_dev_toolset_operation'
    ? (params.arguments || {}).operationId
    : params.name === 'show_active_container_licenses' ? 'showActiveLicenses' : '';
  if (targetOperation && startupToolSettings[`bc_dev_toolset_${toSnakeCase(targetOperation)}`] !== true) {
    return textResult(`Operation tool is disabled: bc_dev_toolset_${toSnakeCase(targetOperation)}. Enable its user or workspace setting and restart the MCP server/client.`, true);
  }
  const toolArguments = params.arguments || {};
  if (alDebugTools.some(tool => tool.name === params.name)) {
    return callAlDebugTool(params.name, toolArguments);
  }
  if (dataTools.some(tool => tool.name === params.name)) {
    if (!validateDataArguments(params.name, toolArguments)) return dataToolError('invalid_input', 'Arguments do not match this BC Data tool schema.');
    if (!shouldUseTerminalBridge()) return dataToolError('bridge_unavailable', 'Reload the matching BC Dev Toolset extension host and restart the MCP client.');
    try {
      const response = await postBridgeJson('/data-call', { name: params.name, arguments: toolArguments });
      if (response.statusCode === 200 && Array.isArray(response.body?.content) && typeof response.body.isError === 'boolean') return response.body;
      return dataToolError(response.statusCode === 403 ? 'disabled' : 'bridge_unavailable', 'BC Data bridge rejected the call. Check tool settings and reload the matching extension host.');
    } catch {
      return dataToolError('bridge_unavailable', 'BC Data workspace bridge is unavailable or mismatched. Reload the matching extension host and restart the MCP client.');
    }
  }
  const progress = createProgressReporter(params._meta && params._meta.progressToken);
  const operationId = getOperationIdForToolName(params.name);
  if (operationId) {
    return runOperation({
      ...toolArguments,
      operationId
    }, progress);
  }

  switch (params.name) {
    case 'bc_dev_toolset_get_workspace':
      return getWorkspaceContext();
    case 'bc_dev_toolset_get_operation_status':
      return getOperationStatus(toolArguments);
    case 'bc_dev_toolset_answer_operation_prompt':
      return answerOperationPrompt(toolArguments, progress);
    case 'list_bc_dev_toolset_operations':
      return textResult(JSON.stringify(listRunnableOperations(toolArguments.category), null, 2));
    case 'run_bc_dev_toolset_operation':
      return runOperation(toolArguments, progress);
    case 'show_active_container_licenses':
      return runOperation({
        ...toolArguments,
        operationId: 'showActiveLicenses'
      }, progress);
    default:
      return textResult(`Unknown tool: ${params.name}`, true);
  }
}

async function callAlDebugTool(name, toolArguments) {
  const recovery = 'Open or reload the matching BC Dev Toolset VS Code workspace, then restart Codex.';
  if (!shouldUseTerminalBridge()) return alDebugError('bridge_unavailable', `The AL debugger requires the VS Code workspace bridge. ${recovery}`);
  let status = '';
  try {
    const response = await postBridgeJson('/al-debug-call', { name, arguments: toolArguments });
    if ([200, 403, 503].includes(response.statusCode) && Array.isArray(response.body?.content) &&
        typeof response.body.isError === 'boolean') return response.body;
    if ([401, 404, 409].includes(response.statusCode)) {
      return alDebugError('bridge_unavailable', `The VS Code workspace bridge rejected the AL debugger request (HTTP ${response.statusCode}). ${recovery}`);
    }
    if (response.statusCode >= 100 && response.statusCode <= 599) status = ` (HTTP ${response.statusCode})`;
  } catch (error) {
    if (['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(error.code)) {
      status = ` (${error.code})`;
    }
    if (error instanceof BridgeHandshakeError && error.statusCode >= 100 && error.statusCode <= 599) {
      status = ` (HTTP ${error.statusCode})`;
    }
    if (error instanceof BridgeHandshakeError || error.bridgeRoute === '/handshake') {
      return alDebugError('bridge_unavailable', `The AL debugger could not connect to the bound VS Code workspace${status}. ${recovery}`);
    }
  }
  const changesState = [alDebugToolNames.start, alDebugToolNames.breakpoint].includes(name);
  const inspect = changesState ? ' Check Run and Debug in VS Code to verify whether the request took effect before retrying.' : '';
  return alDebugError('bridge_unavailable', `The AL debugger did not receive a result from the VS Code workspace bridge${status}.${inspect} ${recovery}`,
    changesState ? 'unknown' : 'not_applied');
}

function dataToolError(category, message) {
  const value = { error: { category, message, outcome: 'not_applied', correlationId: require('node:crypto').randomUUID() } };
  return { ...textResult(JSON.stringify(value), true), structuredContent: value };
}

async function getWorkspaceContext() {
  return textResult(JSON.stringify(await getWorkspaceContextObject(), null, 2));
}

async function getWorkspaceContextObject() {
  if (shouldUseTerminalBridge()) {
    const response = await postBridgeJson('/workspace-context', {});
    if (response.statusCode >= 200 && response.statusCode < 300) {
      return response.body || {};
    }
  }

  return getFallbackWorkspaceContext();
}

function getFallbackWorkspaceContext() {
  if (defaultWorkspaceContext && typeof defaultWorkspaceContext === 'object') {
    return defaultWorkspaceContext;
  }

  const workspaceFilePath = defaultWorkspaceFile || '';
  const workspaceFolders = defaultWorkspacePath
    ? [{ name: path.basename(defaultWorkspacePath), path: defaultWorkspacePath }]
    : [];

  return {
    source: 'mcp-server-env',
    workspacePath: defaultWorkspacePath,
    workspaceFilePath,
    workspaceBasePath: '',
    localSettingsPath: defaultLocalSettingsPath,
    workspaceFolders,
    activeAlProjectPath: defaultWorkspacePath,
    appJsonPath: '',
    settings: {}
  };
}

function parseJsonEnvironmentValue(value) {
  if (!value) {
    return undefined;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    return undefined;
  }
}

function getOperationTools() {
  return loadOperations()
    .filter(isAgentOperation)
    .map((operation) => ({
      name: getOperationToolName(operation),
      description: getOperationToolDescription(operation),
      inputSchema: operation.command === 'showHelp'
        ? { type: 'object', properties: {} }
        : getOperationToolInputSchema(operation)
    }));
}

function isAgentOperation(operation) {
  return Boolean(operation.script || operation.command === 'showHelp');
}

function getOperationToolName(operation) {
  return `bc_dev_toolset_${toSnakeCase(operation.id)}`;
}

function getOperationIdForToolName(toolName) {
  const operation = loadOperations()
    .filter(isAgentOperation)
    .find((candidate) => getOperationToolName(candidate) === toolName);
  return operation ? operation.id : '';
}

function toSnakeCase(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function getOperationToolDescription(operation) {
  if (operation.id === 'configureStoredCredentials') {
    return 'Configure Windows Credential Manager credentials. Human-only setup in VS Code; MCP calls return instructions without prompting or accepting passwords. Other operations resolve bcCredential, remoteCredential and databaseCredential boolean flags internally.';
  }
  if (operation.id === 'configureWinRm') {
    return 'Configure local WinRM startup and optionally append one host to TrustedHosts. Call first for input review, then supply computerName, addTrustedHost, execute:true and confirm:true. No mid-operation prompts or automatic UAC elevation for agents: an already elevated extension host is required, otherwise the operation stops with human setup instructions. Does not enable remoting on an unreachable remote server.';
  }
  if (operation.id === 'backupBcDatabases') {
    return 'Create one SQL backup set from one selected Container or OnPrem configuration into one selected Container configuration backup folder, replacing its .bak files. Call first for input review, then supply sourceConfiguration and destinationConfiguration by exact unique configuration name with execute:true. No mid-operation selection prompts. Readiness is checked only for the selected Container source after both selections; destination containers are not started. A configured databaseServerHost uses databaseName, optional databaseInstance and optional databaseTenants to bypass BC discovery. Successful discovered backups save that mapping for later runs. Agent remoting failures abort without interactive recovery. Use bc_dev_toolset_configure_win_rm to configure local WinRM/TrustedHosts separately, then retry backup. Configure remoteUser/remotePassword beforehand if explicit Windows credentials are required.';
  }
  if (operation.command === 'showHelp') {
    return 'BC Dev Toolset: Show Help. Returns the bundled repository README so you can help users explore, understand, configure, and troubleshoot BC Dev Toolset.';
  }

  const aliases = getOperationToolAliases(operation.id);
  const aliasText = aliases.length > 0
    ? ` Use this when the user asks to ${aliases.join(', ')}.`
    : '';
  const confirmationText = operation.requiresConfirmation
    ? ' This operation changes state and requires confirm: true.'
    : '';
  const preflightText = operation.id === 'invokeTests'
    ? ' Call with execute:false to list workspace codeunits by app and collect all run decisions, including conditional questions. Then call with execute:true and every named answer. Pass codeunitIds to run a subset or omit it to run all workspace tests.'
    : getOperationPromptInputs(operation).length > 0
      ? ' Call without execute:true to return relevant input decisions, including conditional questions, without starting the operation; then call again with execute:true and the answers.'
      : '';
  const compiledReportText = ['invokeTests', 'invokeCompatibilityTests'].includes(operation.id)
    ? ' Reports completed stages through MCP progress notifications and returns one compiled report with stage status, test totals, failure details, and diagnostics for the failed stage; do not rerun a failed build or test merely to retrieve output. The testBuildWarningsAsErrors workspace/local setting defaults to false; when true, compiler warnings block tests. Resolve the reported warnings before rerunning.'
    : ['alRunnerTest', 'alRunnerCompatibilityTest'].includes(operation.id)
    ? ' Distinguishes AL Runner availability or compatibility failures from genuine AL compilation and test failures. On a runner-tool failure, report it and suggest bc_dev_toolset_invoke_tests as the container-based fallback; do not invoke the fallback automatically.'
    : '';
  return `BC Dev Toolset: ${operation.title}. Category: ${operation.category}.${aliasText}${confirmationText}${preflightText}${compiledReportText} A repeated call with promptAnswers resumes the same pending operation and retains answers for later prompts; it does not restart it.`;
}

function getOperationPromptInputs(operation) {
  return Array.isArray(operation && operation.promptInputs) ? operation.promptInputs : [];
}

function getPreflightPromptInputs(operation, args, context) {
  return getOperationPromptInputs(operation);
}

function getOperationToolAliases(operationId) {
  switch (operationId) {
    case 'ensureContainers':
      return [
        'check configured workspace containers and start stopped containers',
        'restart unhealthy configured containers and wait for readiness (120 seconds per container)',
        'leave healthy containers running; report missing containers without creating or replacing them'
      ];
    case 'showActiveLicenses':
      return [
        'show the license from the current container',
        'show active container license details',
        'inspect the active Business Central container license',
        'display current BC license information'
      ];
    case 'showHelp':
      return [
        'show BC Dev Toolset help',
        'explain how BC Dev Toolset works',
        'explore BC Dev Toolset operations and configuration',
        'troubleshoot BC Dev Toolset using its documentation'
      ];
    case 'updateBcLicenseContainer':
      return [
        'update or import the license file into containers',
        'apply a BC license to configured containers'
      ];
    case 'showBcContainerHelperVersions':
      return [
        'show installed and available BcContainerHelper versions',
        'check BcContainerHelper version'
      ];
    case 'newDockerContainer':
      return [
        'create or recreate the development container',
        'create a Business Central Docker container'
      ];
    case 'buildAllApps':
      return [
        'compile, build, or validate the AL apps in the current workspace',
        'build AL projects with workspace package caches and assembly probing paths',
        'resolve DotNet assemblies while compiling AL apps'
      ];
    case 'downloadWorkspaceSymbols':
      return [
        'download AL dependency symbols for all workspace apps from their respective containers',
        'refresh workspace AL package caches from the configured Dev and Test containers'
      ];
    case 'extractContainerAssemblies':
      return [
        'extract assembly probing paths from a Business Central container',
        'copy Business Central and .NET assemblies from a container'
      ];
    case 'addTestToolkitToBcContainer':
      return [
        'add the Business Central Test Toolkit to an existing container',
        'import the Test Toolkit into a configured container'
      ];
    case 'invokeTests':
      return [
        'run AL test tool tests',
        'run Business Central AL test tool tests'
      ];
    case 'invokePageScriptTests':
      return [
        'run page scripting tests',
        'run BC page script recordings'
      ];
    case 'alRunnerTest':
      return [
        'run standalone AL tests with AL Runner',
        'run AL Runner tests without a Business Central container'
      ];
    case 'invokeCompatibilityTests':
      return ['run AL compatibility tests against every configured newer Business Central platform'];
    case 'invokeCompatibilityPageScriptTests':
      return ['run page script compatibility tests against every configured newer Business Central platform'];
    case 'alRunnerCompatibilityTest':
      return ['run AL Runner tests against configured newer Business Central platforms'];
    default:
      return [];
  }
}

function getOperationToolInputSchema(operation) {
  if (operation.id === 'configureStoredCredentials') {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  const properties = {
    workspacePath: {
      type: 'string',
      description: 'Optional workspace path. Defaults to the workspace that registered the MCP server.'
    },
    workspaceFile: {
      type: 'string',
      description: 'Optional .code-workspace file path.'
    },
    localSettingsPath: {
      type: 'string',
      description: 'Optional .bcdevtoolset/settings.json path.'
    },
    timeoutSeconds: {
      type: 'number',
      description: getOperationTimeoutDescription(operation)
    },
    promptAnswers: {
      type: 'object',
      description: 'Optional answers for known operation prompts, keyed by prompt ID. Use this when the answer is already clear and the MCP client may not reliably make a follow-up bc_dev_toolset_answer_operation_prompt call. Example for testing: {"tests.executeInContainer":"yes"}.',
      additionalProperties: {
        anyOf: [
          { type: 'string' },
          { type: 'boolean' },
          { type: 'number' }
        ]
      }
    },
    execute: {
      type: 'boolean',
      description: getOperationPromptInputs(operation).length > 0
        ? 'Set true after reviewing the preflight decisions to start the operation. Omit or set false to return relevant questions, including conditional questions, without starting it.'
        : 'Optional execution flag; operations without declared prompt inputs execute normally.'
    }
  };

  for (const promptInput of getOperationPromptInputs(operation)) {
    if (!promptInput.inputName || properties[promptInput.inputName]) {
      continue;
    }
    properties[promptInput.inputName] = {
      ...(promptInput.inputSchema || { type: promptInput.type === 'confirm' ? 'boolean' : 'string' }),
      description: `${promptInput.question}${promptInput.conditional ? ' This question is conditional and may not be reached at runtime.' : ''}`
    };
  }

  if (operation.id === 'initializeWorkspace') {
    properties.workspaceName = {
      type: 'string',
      description: 'Name for a new workspace. Defaults to the base folder name.'
    };
  }

  if (isTestOperation(operation)) {
    properties.executeTestsInContainer = {
      anyOf: [
        { type: 'boolean' },
        { type: 'string' }
      ],
      description: 'Optional answer for the "execute tests in this container" prompt. Defaults to true/yes when the test operation is requested.'
    };
    properties.pullFullArtifact = {
      anyOf: [
        { type: 'boolean' },
        { type: 'string' }
      ],
      description: 'Optional answer for pulling all artifacts when a missing test container must be created. Defaults to false/no.'
    };
  }

  if (operation.id === 'invokeTests') {
    for (const question of getOperationPromptInputs(operation)) {
      properties[question.inputName] = {
        type: 'boolean',
        description: `${question.question} Answer before launch, even if the question is conditional.`
      };
    }
    properties.codeunitIds = {
      type: 'array', minItems: 1,
      items: { type: 'integer', minimum: 1, maximum: 2 ** 31 - 1 },
      description: 'Workspace test codeunit IDs to run. Omit to run all tests. Call with execute:false to list codeunits by app.'
    };
  }

  if (isContainerBackupOperation(operation)) {
    properties.containerSelection = {
      anyOf: [
        { type: 'string' },
        { type: 'number' }
      ],
      description: 'Optional 1-based choice for the SQL backup container selection prompt. Use 2 for option 2. Non-choice values are rejected when the prompt validates available choices.'
    };
    properties.backupContainerSelection = {
      anyOf: [
        { type: 'string' },
        { type: 'number' }
      ],
      description: 'Alias for containerSelection.'
    };
  }

  if (operation.requiresConfirmation) {
    properties.confirm = {
      type: 'boolean',
      description: 'Required. Set to true to confirm this state-changing operation.'
    };
  }

  return {
    type: 'object',
    properties
  };
}

function getOperationTimeoutDescription(operation) {
  if (operation.id === 'newDockerContainer') {
    return 'Maximum runtime in seconds. Container creation can download artifacts and run for a long time; values below 7200 are raised to 7200.';
  }

  if (operation.id === 'initPrerequisites' || operation.id === 'uninstallPrerequisites' || operation.id === 'updatePowerShell') {
    return 'Maximum runtime in seconds. This operation can run for a long time; values below 3600 are raised to 3600.';
  }

  return 'Maximum runtime in seconds. Defaults to 3600.';
}

function loadOperations() {
  if (!fs.existsSync(operationsPath)) {
    throw new Error(`BC Dev Toolset operation metadata was not found at ${operationsPath}.`);
  }

  return JSON.parse(fs.readFileSync(operationsPath, 'utf8'));
}

function listRunnableOperations(category) {
  return loadOperations()
    .filter(isAgentOperation)
    .filter((operation) => !category || operation.category === category)
    .map((operation) => ({
      id: operation.id,
      title: operation.title,
      category: operation.category,
      requiresConfirmation: Boolean(operation.requiresConfirmation),
      runTool: 'run_bc_dev_toolset_operation',
      runArguments: {
        operationId: operation.id
      }
    }));
}

async function runOperation(args, progress) {
  const operationId = String(args.operationId || '').trim();
  if (!operationId) {
    return textResult('operationId is required.', true);
  }

  const operation = loadOperations().find((candidate) => candidate.id === operationId);
  if (!operation) {
    return textResult(`BC Dev Toolset operation '${operationId}' was not found.`, true);
  }

  if (operation.command === 'showHelp') {
    return textResult(readHelpContent());
  }

  if (operation.id === 'configureStoredCredentials') {
    return textResult('Run BC Dev Toolset: Configure stored credentials in the human VS Code workflow to enter passwords. Agent operations can use existing stored credentials, but setup never accepts passwords through MCP. No operation was started.', true);
  }

  if (!operation.script) {
    return textResult(`BC Dev Toolset operation '${operationId}' is handled by the VS Code extension UI and is not available through MCP.`, true);
  }

  const promptInputs = getOperationPromptInputs(operation);
  const missingPromptInputs = promptInputs.filter((promptInput) => (
    promptInput.inputName &&
    !promptInput.conditional &&
    !Object.prototype.hasOwnProperty.call(args, promptInput.inputName)
  ));
  if (operation.id === 'invokeTests') {
    if (args.execute !== true) return getAlTestPreflight(operation, args);
    try {
      args = validateAlTestOperationInputs(operation, args);
    } catch (error) {
      return textResult(`${error.message} No test operation was started. Call with execute:false to review the test catalog and run questions.`, true);
    }
  } else if (promptInputs.length > 0 && (args.execute !== true || missingPromptInputs.length > 0)) {
    return textResult(JSON.stringify({
      status: 'input_required',
      operationId: operation.id,
      instruction: missingPromptInputs.length > 0 && args.execute === true
        ? 'Required decisions are missing. Review questions, then call this same tool with execute: true and every required named answer. No operation was started.'
        : 'Review all questions together, ask the user for decisions that cannot be made safely, then call this same tool with execute: true and the named answers. Questions without an inputName must be answered by the user in the visible terminal if reached. No operation was started.',
      missingInputs: missingPromptInputs.map((promptInput) => promptInput.inputName),
      questions: getPreflightPromptInputs(operation, args,
        isTestOperation(operation) ? await getWorkspaceContextObject() : {})
    }, null, 2));
  }

  if (operation.requiresConfirmation && args.confirm !== true) {
    return textResult(`BC Dev Toolset operation '${operationId}' requires confirmation. Call again with confirm: true to run it.`, true);
  }

  if (operation.id === 'configureWinRm' && (typeof args.computerName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(args.computerName) || typeof args.addTrustedHost !== 'boolean')) {
    return textResult('computerName must be a single hostname or IP address without wildcards; addTrustedHost must be a boolean. No operation was started.', true);
  }

  if (!fs.existsSync(bridgePath)) {
    return textResult(`BC Dev Toolset operation bridge was not found at ${bridgePath}.`, true);
  }

  if (!shouldUseTerminalBridge()) {
    return textResult(
      `BC Dev Toolset operation '${operation.id}' requires the VS Code terminal bridge, but the bridge is not available. Restart the extension host and check 'BC Dev Toolset: Show MCP Status'.`,
      true
    );
  }

  if (operation.id !== 'invokeTests') {
    const workspacePath = String(args.workspacePath || defaultWorkspacePath || '').trim();
    if (!workspacePath) {
      return textResult('Workspace path is required. Open the intended VS Code workspace and reconnect the MCP client before retrying. No operation was started.', true);
    }
    const validatedWorkspacePath = authorizeExplicitPath(workspacePath, 'Workspace path');
    if (!bridgeIdentity.workspaceOwnsPath(bridgeBinding.workspace, validatedWorkspacePath)) {
      return textResult('The requested workspace path falls outside the workspace bound to the VS Code bridge. Select a path in the bound workspace or open the intended workspace and reconnect the MCP client. No operation was started.', true);
    }
    // The configured bridge identity authorizes this normalized path with a path.relative containment check.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- containment checked above
    if (!fs.existsSync(validatedWorkspacePath)) { // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
      return textResult('Workspace path not found. Check that the selected workspace folder still exists, or open the intended workspace and reconnect the MCP client. No operation was started.', true);
    }
    if (args.workspacePath) args = { ...args, workspacePath: validatedWorkspacePath };
  }

  return runOperationInTerminal(operation, args, progress);
}

async function getAlTestPreflight(operation, args) {
  if (!shouldUseTerminalBridge()) {
    return textResult('AL test preflight could not read the workspace test catalog because the VS Code bridge is unavailable. Start or reload the matching VS Code extension host and retry preflight. No test operation was started.', true);
  }
  let response;
  try {
    response = await postBridgeJson('/test-codeunit-catalog', {
      workspacePath: args.workspacePath,
      workspaceFile: args.workspaceFile,
      localSettingsPath: args.localSettingsPath
    });
  } catch (error) {
    return textResult(formatAlTestPreflightBridgeFailure(error), true);
  }
  if (response.statusCode !== 200 || !Array.isArray(response.body?.testCodeunitCatalog)) {
    return textResult(`AL test preflight could not read the workspace test catalog (HTTP ${response.statusCode}). ${describeAlTestCatalogResponseFailure(response)} No test operation was started.`, true);
  }
  return textResult(JSON.stringify({
    status: 'input_required',
    operationId: operation.id,
    instruction: 'Choose codeunitIds from the source catalog or omit them to run all workspace tests. Codeunits marked conditional may depend on AL preprocessor symbols. The test run verifies that the selected codeunits are deployed before executing any tests. Call this tool with execute:true and an explicit answer to every named question, including conditional questions. No test operation was started.',
    questions: getOperationPromptInputs(operation),
    testCodeunitCatalog: response.body.testCodeunitCatalog
  }, null, 2));
}

function formatAlTestPreflightBridgeFailure(error) {
  const noExecution = 'No test operation was started.';
  const reconnect = 'Reload the extension host in the intended VS Code workspace and restart the MCP client before retrying preflight.';
  if (error instanceof BridgeHandshakeError) {
    if (error.kind === 'workspace') {
      return `AL test preflight failed during the VS Code bridge handshake because the bridge workspace did not match the bound workspace. Open the intended workspace and reconnect the MCP client before retrying preflight. ${noExecution}`;
    }
    if (error.kind === 'identity') {
      return `AL test preflight failed during the VS Code bridge handshake because the extension host identity did not match the MCP binding. ${reconnect} ${noExecution}`;
    }
    const reason = error.statusCode === 401 ? 'The bridge rejected the current binding credentials. '
      : error.statusCode === 409 ? 'The bridge rejected the MCP binding. ' : '';
    return `AL test preflight failed during the VS Code bridge handshake (HTTP ${error.statusCode}). ${reason}${reconnect} ${noExecution}`;
  }

  const stage = error?.bridgeRoute === '/handshake' ? 'the VS Code bridge handshake' : 'the workspace test catalog request';
  const transportReasons = {
    ECONNREFUSED: 'The VS Code bridge refused the connection. Start or reload the extension host in the intended workspace and restart the MCP client.',
    ECONNRESET: `The VS Code bridge connection closed before a complete response. ${reconnect}`,
    EPIPE: `The VS Code bridge connection closed while sending the request. ${reconnect}`,
    ETIMEDOUT: `The VS Code bridge did not respond in time. ${reconnect}`
  };
  if (Object.hasOwn(transportReasons, error?.code)) {
    return `AL test preflight failed during ${stage} (${error.code}). ${transportReasons[error.code]} ${noExecution}`;
  }
  return `AL test preflight failed during ${stage}. The cause could not be determined. ${reconnect} ${noExecution}`;
}

function describeAlTestCatalogResponseFailure({ statusCode, body }) {
  if (statusCode === 422 && body?.code === missingTestWorkspaceFolderCode) {
    return getMissingTestWorkspaceFolderMessage(body.folder, body.folderPosition);
  }

  switch (statusCode) {
    case 200:
      return 'The VS Code bridge returned an invalid test catalog. Reload the matching extension host and restart the MCP client.';
    case 401:
      return 'The VS Code bridge rejected the current binding credentials. Reconnect the MCP client to the intended VS Code workspace.';
    case 404:
      return 'Reload the matching VS Code extension host with the updated extension and restart the MCP client.';
    case 409:
      return 'The VS Code bridge rejected the MCP binding or the requested workspace. Omit workspace path overrides or open the intended workspace and reconnect the MCP client.';
    default:
      return 'Check the open workspace and the BC Dev Toolset extension output, then retry preflight.';
  }
}

function validateAlTestOperationInputs(operation, args) {
  const codeunitIds = normalizeTestCodeunitIds(args.codeunitIds);
  const suppliedAnswers = new Map(Object.entries(args.promptAnswers || {}).map(([id, answer]) => [id.trim(), answer]));
  const promptAnswers = {};
  for (const { inputName, promptId } of getOperationPromptInputs(operation)) {
    if (!suppliedAnswers.has(promptId) && !Object.hasOwn(args, inputName)) {
      throw new Error(`Missing run answer '${inputName}'.`);
    }
    const answer = suppliedAnswers.has(promptId) ? suppliedAnswers.get(promptId) : args[inputName];
    if (typeof answer === 'boolean') promptAnswers[promptId] = answer;
    else if (typeof answer === 'string' && /^(yes|no)$/i.test(answer.trim())) {
      promptAnswers[promptId] = answer.trim().toLowerCase() === 'yes';
    } else {
      throw new Error(`Run answer '${inputName}' must be true or false.`);
    }
  }
  return { ...args, codeunitIds, promptAnswers };
}

async function runOperationInTerminal(operation, args, progress) {
  progress.report(`Starting BC Dev Toolset operation in VS Code terminal: ${operation.title}`, true);
  const response = await postBridgeJson('/run-operation', {
    operationId: operation.id,
    workspacePath: args.workspacePath,
    workspaceFile: args.workspaceFile,
    localSettingsPath: args.localSettingsPath,
    promptAnswers: getOperationPromptAnswers(operation, args),
    codeunitIds: operation.id === 'invokeTests' ? args.codeunitIds : undefined,
    timeoutSeconds: getTerminalTimeoutSeconds(operation, args)
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    if (response.statusCode === 422 && operation.id === 'invokeTests' && args.codeunitIds !== undefined) {
      return textResult(`Could not validate selected AL test codeunits (HTTP ${response.statusCode}). ${describeAlTestCatalogResponseFailure(response)} No test operation was started.`, true);
    }
    return textResult(`Failed to start BC Dev Toolset operation '${operation.id}' in the VS Code terminal: ${response.body.error || response.rawBody}`, true);
  }

  const bridgeResult = response.body || {};
  if (['invokeTests', 'invokeCompatibilityTests'].includes(operation.id) && bridgeResult.status === 'running' && bridgeResult.sessionId) {
    const finalStatus = await waitForTestOperationWithProgress(bridgeResult.sessionId, progress);
    return textResult(formatOperationStatus(finalStatus), finalStatus.status === 'failed' || finalStatus.status === 'timeout');
  }
  const completed = bridgeResult.status === 'completed';
  const running = bridgeResult.status === 'running';
  const startedOnly = bridgeResult.status === 'started';
  const waitingForInput = bridgeResult.status === 'waiting_for_input';
  const promptAnswered = bridgeResult.status === 'prompt_answered';
  if (promptAnswered && bridgeResult.sessionId) {
    const followUpStatus = ['invokeTests', 'invokeCompatibilityTests'].includes(operation.id)
      ? await waitForTestOperationWithProgress(bridgeResult.sessionId, progress, { timeoutSeconds: getPromptAnswerStatusTimeoutSeconds(args) })
      : await waitForOperationStatusAfterPrompt(bridgeResult.sessionId, getPromptAnswerStatusTimeoutSeconds(args));
    const followUpResult = followUpStatus.result || {};
    return textResult([
      `Status: ${bridgeResult.status}`,
      `Session ID: ${bridgeResult.sessionId}`,
      `Answer: ${bridgeResult.answer}`,
      '',
      'FOLLOW-UP STATUS:',
      formatOperationStatus(followUpStatus)
    ].join('\n'), followUpStatus.status === 'failed' || hasAlRunnerToolFailure(followUpStatus.operationId, followUpResult.output));
  }
  const displayOperationTitle = bridgeResult.operationTitle || operation.title;
  const displayOperationId = bridgeResult.operationId || operation.id;
  const alRunnerToolFailure = hasAlRunnerToolFailure(displayOperationId, bridgeResult.output);
  return textResult([
    `Operation: ${displayOperationTitle}`,
    `Operation ID: ${displayOperationId}`,
    `Status: ${alRunnerToolFailure ? 'tool_failure' : bridgeResult.status || 'unknown'}`,
    bridgeResult.blockedByPendingPrompt ? `Blocked operation ID: ${bridgeResult.blockedOperationId || operation.id}` : '',
    bridgeResult.sessionId ? `Session ID: ${bridgeResult.sessionId}` : '',
    typeof bridgeResult.exitCode === 'number' ? `Exit code: ${bridgeResult.exitCode}` : '',
    bridgeResult.exitCodeSource ? `Exit code source: ${bridgeResult.exitCodeSource}` : '',
    `Terminal: ${bridgeResult.terminalName || 'BC Dev Toolset PowerShell terminal'}`,
    waitingForInput
      ? `${bridgeResult.blockedByPendingPrompt ? 'Instruction: Another BC Dev Toolset operation is already waiting for input. Do not start a different operation until this prompt is answered.\n' : ''}${formatPendingPromptInstruction(bridgeResult)}`
      : promptAnswered
      ? 'Instruction: A pending prompt for this operation was answered from promptAnswers and the existing visible VS Code terminal operation has resumed. Do not call this operation tool again. Call bc_dev_toolset_get_operation_status with this session ID to check completion and captured output.'
      : running && bridgeResult.reusedExistingOperation
      ? 'Instruction: This operation is already running in the visible VS Code terminal. Do not start it again. Call bc_dev_toolset_get_operation_status with this session ID to check completion and captured output.'
      : running
      ? 'Instruction: The operation is running visibly in the VS Code terminal. Call bc_dev_toolset_get_operation_status with this session ID to check completion and captured output.'
      : startedOnly
      ? 'Instruction: The operation is running visibly in the VS Code terminal. Terminal output capture was unavailable, so watch that terminal for progress and final output.'
      : alRunnerToolFailure
      ? 'Instruction: AL Runner itself was unavailable or incompatible; AL tests were not executed. Report this as a tool failure and suggest bc_dev_toolset_invoke_tests as the container-based fallback. Do not invoke the fallback automatically unless the user asks to proceed.'
      : ['invokeTests', 'invokeCompatibilityTests'].includes(displayOperationId)
      ? 'Instruction: The operation ran visibly in the VS Code terminal. Use the compiled operation report below as the definitive MCP result; do not rerun a failed stage merely to retrieve diagnostics.'
      : 'Instruction: The operation ran visibly in the VS Code terminal. Use the captured terminal output below as the MCP result.',
    bridgeResult.output ? ['', getOperationOutputLabel(displayOperationId), formatOperationOutput(displayOperationId, bridgeResult.output, bridgeResult.status, bridgeResult.operationReport)].join('\n') : ''
  ].filter((line) => line !== '').join('\n'), alRunnerToolFailure || (!completed && !running && !startedOnly && !waitingForInput && !promptAnswered));
}

function isTestOperation(operation) {
  return operation && ['invokeTests', 'invokePageScriptTests', 'invokeCompatibilityTests', 'invokeCompatibilityPageScriptTests'].includes(operation.id);
}

function isContainerBackupOperation(operation) {
  return operation && (operation.id === 'backupBcContainerDatabases' || operation.id === 'restoreBcContainerDatabases');
}

function getOperationPromptAnswers(operation, args = {}) {
  if (operation.id === 'backupBcDatabases') {
    return { 'backup.source': args.sourceConfiguration, 'backup.destination': args.destinationConfiguration };
  }
  if (operation.id === 'configureWinRm') {
    // This operation consumes its validated upfront inputs directly, never prompt overrides.
    return { 'remoting.computerName': args.computerName, 'remoting.addTrustedHost': args.addTrustedHost };
  }
  const promptAnswers = {};
  for (const promptInput of getOperationPromptInputs(operation)) {
    if (promptInput.inputName && Object.prototype.hasOwnProperty.call(args, promptInput.inputName)) {
      promptAnswers[promptInput.promptId] = args[promptInput.inputName];
    }
  }
  if (operation.id === 'initializeWorkspace' && String(args.workspaceName || '').trim()) {
    promptAnswers['initializeWorkspace.workspaceName'] = String(args.workspaceName).trim();
  }
  if (isTestOperation(operation)) {
    promptAnswers['tests.executeInContainer'] = normalizePromptAliasAnswer(args.executeTestsInContainer, 'yes');
    promptAnswers['tests.createMissingContainer.pullFullArtifact'] = normalizePromptAliasAnswer(args.pullFullArtifact, 'no');
  }
  if (isContainerBackupOperation(operation)) {
    const containerSelection = normalizePromptChoiceAliasAnswer(
      args.containerSelection ?? args.backupContainerSelection,
      ''
    );
    if (containerSelection) {
      promptAnswers['selectIndex.Select.container.for.SQL.backup.export.'] = containerSelection;
      promptAnswers['selectIndex.Select.container.for.SQL.backup.restore.'] = containerSelection;
    }
  }

  if (args.promptAnswers && typeof args.promptAnswers === 'object' && !Array.isArray(args.promptAnswers)) {
    for (const [promptId, answer] of Object.entries(args.promptAnswers)) {
      const normalizedPromptId = String(promptId || '').trim();
      if (normalizedPromptId) {
        promptAnswers[normalizedPromptId] = answer;
      }
    }
  }

  return promptAnswers;
}

function normalizePromptAliasAnswer(value, defaultValue) {
  if (typeof value === 'boolean') {
    return value ? 'yes' : 'no';
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }

  return defaultValue;
}

function normalizePromptChoiceAliasAnswer(value, defaultValue) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return String(value);
  }

  if (typeof value === 'string') {
    const trimmedValue = value.trim();
    return trimmedValue || defaultValue;
  }

  return defaultValue;
}

async function getOperationStatus(args) {
  if (!shouldUseTerminalBridge()) {
    return textResult('BC Dev Toolset MCP operation status requires the VS Code terminal bridge.', true);
  }

  const sessionId = String(args.sessionId || '').trim();
  if (!sessionId) {
    return textResult('sessionId is required.', true);
  }

  const response = await postBridgeJson('/operation-status', { sessionId });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    return textResult(`Failed to get BC Dev Toolset operation status: ${response.body.error || response.rawBody}`, true);
  }

  const status = response.body || {};
  const result = status.result || {};
  return textResult(
    formatOperationStatus(status),
    status.status === 'failed' || hasAlRunnerToolFailure(status.operationId, result.output)
  );
}

async function answerOperationPrompt(args, progress) {
  if (!shouldUseTerminalBridge()) {
    return textResult('BC Dev Toolset MCP prompt answers require the VS Code terminal bridge.', true);
  }

  const sessionId = String(args.sessionId || '').trim();
  let answer;
  try {
    answer = normalizePromptToolAnswer(args.answer);
  } catch (error) {
    return textResult(error.message, true);
  }
  if (!sessionId) {
    return textResult('sessionId is required.', true);
  }

  const response = await postBridgeJson('/prompt/answer', { sessionId, answer });
  if (response.statusCode < 200 || response.statusCode >= 300 || response.body.status === 'failed') {
    return textResult(`Failed to answer BC Dev Toolset prompt: ${response.body.error || response.rawBody}`, true);
  }

  const operationSessionId = response.body.sessionId || sessionId;
  const initialStatus = await postBridgeJson('/operation-status', { sessionId: operationSessionId });
  const followUpStatus = initialStatus.body && ['invokeTests', 'invokeCompatibilityTests'].includes(initialStatus.body.operationId)
    ? await waitForTestOperationWithProgress(operationSessionId, progress, { timeoutSeconds: getPromptAnswerStatusTimeoutSeconds(args) })
    : await waitForOperationStatusAfterPrompt(operationSessionId, getPromptAnswerStatusTimeoutSeconds(args));
  const followUpResult = followUpStatus.result || {};
  return textResult([
    `Status: ${response.body.status}`,
    `Session ID: ${response.body.sessionId}`,
    `Answer: ${response.body.answer}`,
    '',
    'FOLLOW-UP STATUS:',
    formatOperationStatus(followUpStatus)
  ].join('\n'), followUpStatus.status === 'failed' || hasAlRunnerToolFailure(followUpStatus.operationId, followUpResult.output));
}

function reportCompletedTestStages(output, reportedStages, progress) {
  const stageNames = {
    build: 'Build workspace apps',
    prepare: 'Prepare test container and deploy apps',
    tests: 'Execute AL tests'
  };
  const markerPattern = /^__BCDEVTOOLSET_STAGE__(build|prepare|tests)::(succeeded|failed|cancelled)\s*$/gm;
  let match;
  let reported = false;
  while ((match = markerPattern.exec(String(output || ''))) !== null) {
    if (reportedStages.has(match[1])) {
      continue;
    }
    reportedStages.add(match[1]);
    progress.report(`${stageNames[match[1]]}: ${match[2]}`, true);
    reported = true;
  }
  return reported;
}

async function waitForTestOperationWithProgress(sessionId, progress, options = {}) {
  const getStatus = options.getStatus || (() => postBridgeJson('/operation-status', { sessionId }));
  const wait = options.wait || delay;
  const now = options.now || Date.now;
  const timeoutMs = Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
    ? options.timeoutSeconds * 1000
    : undefined;
  const reportedStages = new Set();
  const startedAt = now();
  let lastUpdate = startedAt;
  while (true) {
    const response = await getStatus();
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return { status: 'failed', sessionId, result: { output: `Failed to get BC Dev Toolset operation status: ${response.body.error || response.rawBody}` } };
    }
    const status = response.body || { status: 'unknown', sessionId };
    if (reportCompletedTestStages(status.result && status.result.output, reportedStages, progress)) {
      lastUpdate = now();
    }
    if (status.status !== 'running') {
      return status;
    }
    if (timeoutMs !== undefined && now() - startedAt >= timeoutMs) {
      return { ...status, timedOutWaitingForCompletion: true };
    }
    if (now() - lastUpdate >= 20000) {
      progress.report(`AL test operation is still running (session ${sessionId}).`, true);
      lastUpdate = now();
    }
    await wait(1000);
  }
}

async function waitForOperationStatusAfterPrompt(sessionId, timeoutSeconds) {
  const timeoutMs = timeoutSeconds * 1000;
  const startedAt = Date.now();
  let lastStatus = { status: 'running', sessionId };

  while (Date.now() - startedAt <= timeoutMs) {
    const response = await postBridgeJson('/operation-status', { sessionId });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return {
        status: 'failed',
        sessionId,
        result: {
          output: `Failed to get BC Dev Toolset operation status: ${response.body.error || response.rawBody}`
        }
      };
    }

    lastStatus = response.body || { status: 'unknown', sessionId };
    if (['completed', 'failed', 'waiting_for_input', 'unknown'].includes(lastStatus.status)) {
      return lastStatus;
    }

    await delay(1000);
  }

  return {
    ...lastStatus,
    status: lastStatus.status || 'running',
    timedOutWaitingForCompletion: true
  };
}

function getPromptAnswerStatusTimeoutSeconds(args = {}) {
  const requestedTimeoutSeconds = Number(args.statusTimeoutSeconds);
  if (Number.isFinite(requestedTimeoutSeconds) && requestedTimeoutSeconds > 0) {
    return requestedTimeoutSeconds;
  }

  return 3600;
}

function normalizePromptToolAnswer(answer) {
  if (typeof answer === 'boolean') {
    return answer;
  }

  if (typeof answer === 'number' && Number.isFinite(answer)) {
    return String(answer);
  }

  if (typeof answer === 'string') {
    const trimmedAnswer = answer.trim();
    if (!trimmedAnswer) {
      throw new Error('answer is required.');
    }
    return trimmedAnswer;
  }

  throw new Error('answer is required.');
}

function formatPendingPromptInstruction(bridgeResult) {
  const prompt = bridgeResult.prompt || {};
  const answerHint = prompt.type === 'confirm'
    ? "answer 'yes'/'no' or true/false"
    : 'answer with the requested text or choice value';
  const lines = [
    'Instruction: The operation is waiting for input and remains paused in the visible VS Code terminal.',
    `Prompt ID: ${prompt.id || '(unknown)'}`,
    prompt.question ? `Question: ${prompt.question}` : '',
    prompt.default ? `Default: ${prompt.default}` : '',
    Array.isArray(prompt.choices) ? `Choices: ${prompt.choices.join(', ')}` : '',
    prompt.risk ? `Risk: ${prompt.risk}` : '',
    prompt.agentAllowed === false ? 'Agent autonomous decision allowed: false. Ask the user before answering this prompt.' : 'Agent autonomous decision allowed: true.',
    prompt.destructive ? 'Destructive: true' : '',
    prompt.sensitive ? 'Sensitive: true. Do not answer sensitive prompts through MCP.' : ''
  ];

  if (prompt.sensitive) {
    lines.push('Next: Ask the user to type their answer directly in the VS Code terminal. Do not call answer_operation_prompt for sensitive prompts.');
  } else {
    if (prompt.agentAllowed === false) {
      lines.push('Next: Ask for the explicit user decision in chat, then relay that non-sensitive answer through the prompt answer tool. Terminal keyboard entry is not used for this MCP prompt.');
    }
    lines.push(`Next: Call bc_dev_toolset_answer_operation_prompt with sessionId '${bridgeResult.sessionId}' and ${answerHint}.`);
  }

  return lines.filter((line) => line !== '').join('\n');
}

function formatOperationStatus(status) {
  const result = status.result || {};
  const prompt = status.prompt || {};
  const alRunnerToolFailure = hasAlRunnerToolFailure(status.operationId, result.output);
  return [
    `Status: ${alRunnerToolFailure ? 'tool_failure' : status.status || 'unknown'}`,
    `Session ID: ${status.sessionId || ''}`,
    status.operationId ? `Operation ID: ${status.operationId}` : '',
    status.operationTitle ? `Operation: ${status.operationTitle}` : '',
    status.terminalName ? `Terminal: ${status.terminalName}` : '',
    status.status === 'waiting_for_input' ? formatPendingPromptInstruction(status) : '',
    status.timedOutWaitingForCompletion
      ? 'The wait for completion timed out. The operation may still be running; use bc_dev_toolset_get_operation_status with this session ID to check its result.'
      : '',
    result.exitCodeSource ? `Exit code source: ${result.exitCodeSource}` : '',
    typeof result.exitCode === 'number' ? `Exit code: ${result.exitCode}` : '',
    result.output ? ['', getOperationOutputLabel(status.operationId), formatOperationOutput(status.operationId, result.output, status.status, result.operationReport)].join('\n') : '',
    status.status === 'running' && prompt.id ? `Last prompt: ${prompt.id}` : ''
  ].filter((line) => line !== '').join('\n');
}

function getTerminalTimeoutSeconds(operation, args) {
  const requestedTimeoutSeconds = Number(args.timeoutSeconds);
  const defaultTimeoutSeconds = 3600;
  const minimumTimeoutSeconds = getMinimumTerminalTimeoutSeconds(operation.id);

  if (!Number.isFinite(requestedTimeoutSeconds) || requestedTimeoutSeconds <= 0) {
    return Math.max(defaultTimeoutSeconds, minimumTimeoutSeconds);
  }

  return Math.max(requestedTimeoutSeconds, minimumTimeoutSeconds);
}

function getMinimumTerminalTimeoutSeconds(operationId) {
  switch (operationId) {
    case 'newDockerContainer':
      return 7200;
    case 'initPrerequisites':
    case 'uninstallPrerequisites':
    case 'updatePowerShell':
      return 3600;
    default:
      return 0;
  }
}

function shouldUseTerminalBridge() {
  return Boolean(bridgeUrl && bridgeToken);
}

async function postBridgeJson(route, body) {
  if (route !== '/handshake') {
    bridgeHandshakePromise ||= validateBridgeHandshake();
    await bridgeHandshakePromise;
  }
  return postBridgeJsonRaw(route, body);
}

class BridgeHandshakeError extends Error {
  constructor(kind, message, statusCode) {
    super(message);
    this.kind = kind;
    this.statusCode = statusCode;
  }
}

async function validateBridgeHandshake() {
  const response = await postBridgeJsonRaw('/handshake', {});
  const identity = response.body || {};
  const identityMismatch = 'BC Dev Toolset bridge handshake mismatch; refusing to route across VS Code windows.';
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new BridgeHandshakeError('http', identityMismatch, response.statusCode);
  }
  if (identity.protocolVersion !== bridgeBinding.protocolVersion ||
      identity.instanceId !== bridgeBinding.instanceId ||
      identity.extensionHostPid !== bridgeBinding.extensionHostPid) {
    throw new BridgeHandshakeError('identity', identityMismatch);
  }
  const expectedWorkspace = bridgeBinding.workspace || {};
  const actualWorkspace = identity.workspace || {};
  if ((expectedWorkspace.workspaceFilePath || expectedWorkspace.workspacePath) !==
      (actualWorkspace.workspaceFilePath || actualWorkspace.workspacePath)) {
    throw new BridgeHandshakeError('workspace', 'BC Dev Toolset bridge workspace handshake mismatch; refusing the request.');
  }
}

function postBridgeJsonRaw(route, body) {
  return new Promise((resolve, reject) => {
    const rejectRequest = error => reject(Object.assign(error, { bridgeRoute: route }));
    const url = new URL(route, bridgeUrl);
    const content = JSON.stringify({
      ...(body || {}),
      binding: {
        protocolVersion: bridgeBinding.protocolVersion,
        instanceId: bridgeBinding.instanceId,
        extensionHostPid: bridgeBinding.extensionHostPid
      }
    });
    const request = http.request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridgeToken}`,
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(content)
      }
    }, (response) => {
      let rawBody = '';
      response.setEncoding('utf8');
      response.on('error', rejectRequest);
      response.on('data', (chunk) => {
        rawBody += chunk;
      });
      response.on('end', () => {
        let parsedBody = {};
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : {};
        } catch (error) {
          parsedBody = {};
        }

        resolve({
          statusCode: response.statusCode || 0,
          body: parsedBody,
          rawBody
        });
      });
    });

    const requestTimeout = bridgeRequestTimeouts.get(route);
    if (requestTimeout) {
      request.setTimeout(requestTimeout, () => request.destroy(Object.assign(
        new Error('BC Dev Toolset workspace bridge timed out. Reload the extension host and restart the MCP client.'),
        { code: 'ETIMEDOUT' }
      )));
    }
    request.on('error', rejectRequest);
    request.write(content);
    request.end();
  });
}

function delay(timeoutMs) {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

function resolveBridgeBinding() {
  const directUrl = process.env.BCDEVTOOLSET_MCP_BRIDGE_URL || '';
  if (directUrl) {
    const state = bridgeIdentity.createState({
      instanceId: process.env.BCDEVTOOLSET_MCP_BRIDGE_INSTANCE_ID || '',
      url: directUrl,
      token: process.env.BCDEVTOOLSET_MCP_BRIDGE_TOKEN || '',
      extensionHostPid: Number(process.env.BCDEVTOOLSET_MCP_EXTENSION_HOST_PID),
      workspace: defaultWorkspaceContext || getFallbackWorkspaceContext()
    });
    const error = bridgeIdentity.validateState(state);
    if (error || Number(process.env.BCDEVTOOLSET_MCP_BRIDGE_PROTOCOL_VERSION) !== bridgeIdentity.protocolVersion) {
      log(`direct bridge binding rejected: ${error || 'protocol version mismatch'}`);
      return {};
    }
    return state;
  }
  try {
    return bridgeIdentity.discoverState(bridgeStateDirectory, process.cwd());
  } catch (error) {
    log(`bridge discovery unavailable: ${error.message}`);
    return {};
  }
}

function addOptionalArgument(args, name, value) {
  if (value && String(value).trim()) {
    args.push(name, String(value));
  }
}

function runProcess(command, args, cwd, timeoutSeconds, progress) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        BCDEVTOOLSET_SHORTCUTS: process.env.BCDEVTOOLSET_SHORTCUTS || 'None',
        BCDEVTOOLSET_HOST_HELPER_FOLDER: process.env.BCDEVTOOLSET_HOST_HELPER_FOLDER || 'C:\\ProgramData\\BcContainerHelper'
      },
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const outputProgress = createOutputProgressEmitter(progress);
    const timeout = timeoutSeconds > 0
      ? setTimeout(() => {
          timedOut = true;
          progress.report(`Timeout reached after ${timeoutSeconds} seconds. Stopping operation.`, true);
          child.kill();
        }, timeoutSeconds * 1000)
      : undefined;

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      outputProgress(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      outputProgress(text);
    });
    child.on('error', (error) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve({ exitCode: 1, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on('close', (exitCode) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

function formatProcessResult(operation, result) {
  const succeeded = result.exitCode === 0 && !result.timedOut;
  const parts = [
    `Operation: ${operation.title}`,
    `Operation ID: ${operation.id}`,
    `Status: ${succeeded ? 'completed' : 'failed'}`,
    `Exit code: ${result.exitCode}`,
    succeeded
      ? 'Instruction: Treat this MCP tool result as authoritative. Do not rerun the same BC Dev Toolset operation through PowerShell unless the user explicitly asks for a manual fallback.'
      : 'Instruction: Report this MCP tool failure to the user. Do not try an unrelated BcContainerHelper or PowerShell workaround unless the user explicitly asks for a manual fallback.'
  ];

  if (result.timedOut) {
    parts.push('Timed out: true');
  }

  if (result.stdout.trim()) {
    parts.push('', 'STDOUT:', result.stdout.trim());
  }

  if (result.stderr.trim()) {
    parts.push('', 'STDERR:', result.stderr.trim());
  }

  return parts.join('\n');
}

function truncateOutput(output) {
  if (output.length <= outputLimit) {
    return output;
  }

  return `${output.slice(0, outputLimit)}\n\n[Output truncated to ${outputLimit} characters.]`;
}

function formatOperationOutput(operationId, output, operationStatus, operationReport) {
  if (['invokeTests', 'invokeCompatibilityTests'].includes(operationId)) {
    const compiledReport = compileInvokeTestsReport(output, operationStatus, operationReport);
    return compiledReport || truncateOutput(output);
  }

  if (['alRunnerTest', 'alRunnerCompatibilityTest'].includes(operationId)) {
    const compiledReport = compileAlRunnerTestReport(output);
    return compiledReport || truncateOutput(output);
  }

  return truncateOutput(output);
}

function getOperationOutputLabel(operationId) {
  return ['invokeTests', 'invokeCompatibilityTests', 'alRunnerTest', 'alRunnerCompatibilityTest'].includes(operationId) ? 'OPERATION REPORT:' : 'TERMINAL OUTPUT:';
}

function getAlRunnerToolFailure(output) {
  const text = String(output || '');
  const marker = text.match(/^__BCDEVTOOLSET_AL_RUNNER_TOOL_FAILURE__::([a-z_]+)\s*$/m);
  if (!marker) {
    return undefined;
  }

  const detail = text.match(/^AL Runner tool failure:\s*(.+)\s*$/m);
  return {
    code: marker[1],
    detail: detail ? detail[1].trim() : 'AL Runner could not execute the requested workspace.'
  };
}

function hasAlRunnerToolFailure(operationId, output) {
  return ['alRunnerTest', 'alRunnerCompatibilityTest'].includes(operationId) && Boolean(getAlRunnerToolFailure(output));
}

function compileAlRunnerTestReport(output) {
  const failure = getAlRunnerToolFailure(output);
  if (!failure) {
    return '';
  }

  return [
    'Status: tool failure (AL tests were not executed)',
    `Reason code: ${failure.code}`,
    `Details: ${failure.detail}`,
    'Suggested fallback: bc_dev_toolset_invoke_tests (container-based AL test tool).',
    'Instruction: Report this as an AL Runner tooling failure, not as a BC/AL test failure. Suggest the fallback, but do not invoke it automatically unless the user asks to proceed.'
  ].join('\n');
}

function compileInvokeTestsReport(output, operationStatus, operationReport) {
  const text = String(output || '');
  const markerPattern = /^__BCDEVTOOLSET_STAGE__(build|prepare|tests)::(started|succeeded|failed|cancelled)\s*$/gm;
  const markers = [];
  let markerMatch;
  while ((markerMatch = markerPattern.exec(text)) !== null) {
    markers.push({
      stage: markerMatch[1],
      status: markerMatch[2],
      index: markerMatch.index,
      endIndex: markerPattern.lastIndex
    });
  }
  if (markers.length === 0) {
    return '';
  }

  const stageNames = {
    build: 'Build workspace apps',
    prepare: 'Prepare test container and deploy apps',
    tests: 'Execute AL tests'
  };
  const stages = ['build', 'prepare', 'tests'].map((stage) => {
    const stageMarkers = markers.filter((marker) => marker.stage === stage);
    const startMarker = stageMarkers.find((marker) => marker.status === 'started');
    const endMarker = [...stageMarkers].reverse().find((marker) => marker.status !== 'started');
    const nextMarker = endMarker && markers.find((marker) => marker.index > endMarker.index);
    return {
      id: stage,
      name: stageNames[stage],
      status: endMarker ? endMarker.status : (startMarker ? 'incomplete' : 'not reached'),
      output: startMarker
        ? text.slice(
            startMarker.endIndex,
            endMarker && endMarker.status === 'succeeded'
              ? endMarker.index
              : nextMarker ? nextMarker.index : text.length
          )
        : ''
    };
  });

  const testReport = operationReport && typeof operationReport === 'object'
    ? operationReport
    : undefined;

  const cancelled = stages.some((stage) => stage.status === 'cancelled');
  const failed = stages.some((stage) => stage.status === 'failed') || operationStatus === 'failed';
  const lines = [
    `Status: ${cancelled ? 'cancelled' : failed ? 'failed' : operationStatus || 'completed'}`,
    '',
    'Stages:',
    ...stages
      .filter((stage) => stage.status !== 'not reached')
      .map((stage) => `- ${stage.name}: ${stage.status}`)
  ];

  if (testReport) {
    lines.push(
      '',
      `Tests: ${Number(testReport.total) || 0} total, ${Number(testReport.passed) || 0} passed, ${Number(testReport.failed) || 0} failed, ${Number(testReport.skipped) || 0} skipped`,
      `Applications tested: ${Number(testReport.applicationCount) || 0}`,
      `Duration: ${Number(testReport.durationSeconds) || 0} seconds`
    );

    for (const target of Array.isArray(testReport.targets) ? testReport.targets : []) {
      lines.push(`Target ${target.name || target.container}: configured BC ${target.targetPlatform}, actual application ${target.actualApplicationVersion || 'unknown'}; ${target.status}${target.error ? ` (${target.error})` : ''}`);
    }

    const omittedFailureCount = Number(testReport.omittedFailureCount) || 0;
    if (Object.hasOwn(testReport, 'selectedCodeunitIds')) {
      lines.push(`Test scope: ${Array.isArray(testReport.selectedCodeunitIds) ? `codeunits ${testReport.selectedCodeunitIds.join(', ')}` : 'all workspace test codeunits'}`);
    }
    if (Array.isArray(testReport.testIsolationDisabledCodeunits)) {
      lines.push(`Isolation disabled for codeunits: ${testReport.testIsolationDisabledCodeunits.join(', ') || '(none)'}`);
    }
    for (const group of Array.isArray(testReport.groups) ? testReport.groups : []) {
      lines.push(`- ${group.app} (${group.container}): ${group.isolation}, runner ${group.runner}, filter ${group.codeunitFilter || '(empty)'}; ${group.total} total, ${group.passed} passed, ${group.failed} failed, ${group.skipped} skipped (${group.durationSeconds}s); ${group.status}`);
    }
    if (Array.isArray(testReport.unmatchedCodeunitIds) && testReport.unmatchedCodeunitIds.length > 0) {
      lines.push(`Configured codeunits not discovered: ${testReport.unmatchedCodeunitIds.join(', ')}`);
    }
    if (omittedFailureCount > 0) {
      lines.push(`Failure details omitted: ${omittedFailureCount} (the first ${Array.isArray(testReport.failures) ? testReport.failures.length : 0} are shown)`);
    }

    const failures = Array.isArray(testReport.failures) ? testReport.failures : [];
    if (failures.length > 0) {
      lines.push('', 'Failures:');
      failures.forEach((failure, index) => {
        const location = [failure.app, failure.codeunit, failure.method].filter(Boolean).join(' / ');
        lines.push(`${index + 1}. ${location || 'Unknown test'}`);
        if (failure.message) {
          lines.push(`   Message: ${limitText(failure.message, 1200)}`);
        }
        if (failure.stackTrace) {
          lines.push(`   Stack: ${limitText(failure.stackTrace, 1600)}`);
        }
      });
    }
  }

  const failedStage = stages.find((stage) => stage.status === 'failed');
  if (failedStage) {
    const diagnostics = failedStage.id === 'build'
      ? compactBuildFailureDiagnostics(failedStage.output)
      : compactFailureDiagnostics(failedStage.output);
    lines.push('', `${failedStage.name} diagnostics:`, diagnostics || 'No stage diagnostics were captured.');
  }

  return truncateOutput(lines.join('\n'));
}

function compactBuildFailureDiagnostics(output) {
  const cleaned = cleanFailureDiagnostics(output);
  if (cleaned.includes('__BCDEVTOOLSET_BUILD_WARNINGS_BLOCKED__')) {
    const warnings = cleaned.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /\bwarning\s+[a-z]{2,}\d+\s*:/i.test(line));
    return [
      'Test build blocked: testBuildWarningsAsErrors=true. Resolve the reported compiler warnings, then rerun the AL test operation.',
      ...warnings.slice(0, 20),
      ...(warnings.length > 20 ? [`Build warning diagnostics omitted: ${warnings.length - 20} (the first 20 are shown).`] : [])
    ].join('\n');
  }
  const compilerErrors = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\berror\s+[a-z]{2,}\d+\s*:/i.test(line));

  if (compilerErrors.length === 0) {
    return compactFailureDiagnostics(cleaned);
  }

  const maximumErrors = 20;
  const reportedErrors = compilerErrors.slice(0, maximumErrors);
  const omittedErrorCount = compilerErrors.length - reportedErrors.length;
  if (omittedErrorCount > 0) {
    reportedErrors.push(`Build error diagnostics omitted: ${omittedErrorCount} (the first ${maximumErrors} are shown).`);
  }
  return reportedErrors.join('\n');
}

function compactFailureDiagnostics(output) {
  const cleaned = cleanFailureDiagnostics(output);
  const limit = 40000;
  if (cleaned.length <= limit) {
    return cleaned;
  }

  const headLength = 5000;
  return `${cleaned.slice(0, headLength)}\n\n[${cleaned.length - limit} diagnostic characters omitted.]\n\n${cleaned.slice(-(limit - headLength))}`;
}

function cleanFailureDiagnostics(output) {
  return String(output || '')
    .replace(/^__BCDEVTOOLSET_STAGE__.*$\r?\n?/gm, '')
    .trim();
}

function limitText(value, maximumLength) {
  const text = String(value || '').trim();
  if (text.length <= maximumLength) {
    return text;
  }
  return `${text.slice(0, maximumLength)}…`;
}

function textResult(text, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text
      }
    ],
    isError
  };
}

function createProgressReporter(progressToken) {
  let progress = 0;
  return {
    report(message, force = false) {
      if (!progressToken) {
        return;
      }

      const cleanedMessage = cleanProgressMessage(message);
      if (!cleanedMessage) {
        return;
      }

      progress += force ? 10 : 1;
      sendNotification('notifications/progress', {
        progressToken,
        progress,
        message: cleanedMessage
      });
    }
  };
}

function createOutputProgressEmitter(progress) {
  let buffer = '';
  let lastMessage = '';
  let lastEmittedAt = 0;

  return (text) => {
    buffer += stripAnsi(text).replace(/\r/g, '\n');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const message = cleanProgressMessage(line);
      if (!message || message === lastMessage) {
        continue;
      }

      const now = Date.now();
      if (now - lastEmittedAt < 1500 && !isImportantProgressMessage(message)) {
        continue;
      }

      lastMessage = message;
      lastEmittedAt = now;
      progress.report(message);
    }
  };
}

function cleanProgressMessage(message) {
  return stripAnsi(String(message || ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function stripAnsi(value) {
  return String(value).replace(/\x1b\[[0-9;]*m/g, '');
}

function isImportantProgressMessage(message) {
  return /download|artifact|extract|creating|running|importing|publishing|installing|updating|waiting|container|license|docker|version|done|error|failed/i.test(message);
}

function log(message) {
  process.stderr.write(`[bc-dev-toolset-mcp] ${message}\n`);
}

function logWaitingForMessage(reason) {
  if (waitingForMessageLogged) {
    return;
  }

  waitingForMessageLogged = true;
  log(`waiting ${reason} bufferedBytes=${inputBuffer.length} preview=${formatPreview(inputBuffer.toString('utf8', 0, Math.min(inputBuffer.length, 200)))}`);
}

function formatPreview(value) {
  return JSON.stringify(String(value).replace(/\r/g, '\\r').replace(/\n/g, '\\n'));
}

if (require.main === module) {
  startServer();
}

module.exports = {
  __test: {
    getInputBuffer: () => inputBuffer,
    resetState: () => {
      inputBuffer = Buffer.alloc(0);
      waitingForMessageLogged = false;
      transportMode = 'unknown';
    },
    setInputBuffer: (value) => {
      inputBuffer = Buffer.from(value, 'utf8');
    },
    getTools,
    getAllTools,
    getToolsForList,
    callTool,
    getResources,
    readResource,
    readHelpContent,
    getOperationPromptAnswers,
    getServerInstructions,
    getPreflightPromptInputs,
    compileAlRunnerTestReport,
    compileInvokeTestsReport,
    formatOperationStatus,
    reportCompletedTestStages,
    waitForTestOperationWithProgress,
    normalizePromptToolAnswer,
    tryReadRawJsonMessage
  }
};
