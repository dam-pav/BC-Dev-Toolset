const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const http = require('http');
const os = require('os');
const vscode = require('vscode');
const {
  classifyCodexMcpConfiguration,
  reconcileAlSymbolsMcpConfig,
  reconcileMicrosoftAlMcpConfig,
  removeCodexMcpConfigContent,
  removeManagedAlSymbolsMcpConfig,
  removeManagedMicrosoftAlMcpConfig,
  resolveCodexMcpIntegrationState,
  runCodexMcpIntegrationTransition,
  updateCodexMcpConfigContent
} = require('./codex-mcp-config');
const bridgeIdentity = require('./mcp-bridge-identity');
const { readEffectiveToolSettings, readToolSettingsForScope, toolSchemas, toolDefaults, resolveToolSettings, mergeToolSelection } = require('./mcp-tool-settings');
const { migrateSettingsOnStartup } = require('./settings-migration');
const { configurationPrefix, legacyConfigurationPrefix, createConfigurationAccess, affectsToolsetConfiguration } = require('./configuration-settings');
const { discoverAlTool } = require('./al-tool-discovery');
const { createAlSymbolsMcpLaunch, findInstalledAlSymbolsServer } = require('./optional-al-symbols-mcp');
const { assertWithinRoot, authorizeRoot, resolveWithinRoot } = require('./path-security');
const { registerBcQualityIntegration } = require('./bcquality-vscode');
const { registerCuratedSkillsIntegration } = require('./curated-skills-vscode');
const { syncBuiltInSkills } = require('./built-in-skills');
const { PackagedAgentInstructionsError, readAgentInstructions, syncClaudeInstructions } = require('./agent-instructions');
const { backendFailureDetails } = require('./skill-source-diagnostics');
const { alDebugError, alDebugTools } = require('./al-debug-tools');
const { createAlDebugRuntime } = require('./al-debug-runtime');
const { redactContainerHelperCommandLines } = require('./operation-output');
const {
  MissingTestWorkspaceFolderError,
  assertKnownTestCodeunits,
  getTestCodeunitCatalog,
  normalizeTestCodeunitIds,
  pickTestCodeunits
} = require('./test-codeunit-selection');

let extensionContext;
let runtimeSyncPromise;
let codexMcpSyncPromise = Promise.resolve();
let codexMcpSettingUpdateInProgress = false;
let outputChannel;
let operationTerminal;
let operationTerminalName;
let mcpBridgeServer;
let mcpBridgeUrl;
let mcpBridgeToken;
let mcpBridgeStatePath;
let mcpBridgeInstanceId;
let mcpBridgeWorkspace;
let mcpAlTestStartPending = false;
let bcDataRuntime;
let bcDataCredentialProvider;
let alDebugRuntime;
const mcpPromptSessions = new Map();
const mcpPromptSessionMaxAgeMs = 60 * 60 * 1000;
const mcpPromptSessionMaxCount = 50;
const mcpPromptSessionCleanupIntervalMs = 5 * 60 * 1000;
// Increment when MCP tools or schemas change so VS Code refreshes its cached server definition.
const mcpServerDefinitionRevision = 51;
// Increment when bundled runtime content changes without an extension version bump.
const runtimeToolsetRevision = 82;

const operationsRequiringAlTool = new Set([
  'buildAllApps',
  'downloadWorkspaceSymbols',
  'invokeTests',
  'invokePageScriptTests',
  'invokeCompatibilityTests',
  'invokeCompatibilityPageScriptTests'
]);

const directOperationIds = [
  'showHelp',
  'invokeTests',
  'invokePageScriptTests',
  'alRunnerTest',
  'invokeCompatibilityTests',
  'invokeCompatibilityPageScriptTests',
  'alRunnerCompatibilityTest',
  'showBcContainerHelperVersions',
  'initPrerequisites',
  'uninstallPrerequisites',
  'updatePowerShell',
  'configureCodexMcp',
  'disableCodexMcp',
  'clearAppArtifacts',
  'buildAllApps',
  'downloadWorkspaceSymbols',
  'initializeBcData',
  'newDockerContainer',
  'ensureContainers',
  'extractContainerAssemblies',
  'addTestToolkitToBcContainer',
  'updateLaunchJson',
  'updateBcLicenseContainer',
  'showActiveLicenses',
  'updateBcContainerServerConfiguration',
  'backupBcDatabases',
  'inspectRestoreEnvironment',
  'configureStoredCredentials',
  'configureWinRm',
  'restoreBcContainerDatabases',
  'publishApps',
  'publishDependencies',
  'publishRuntimeApps',
  'unpublishApps',
  'createRuntimePackage',
  'prepareObjectIdRangeVisualizationData',
  'showObjectIdRangeVisualizationData'
];

const requiredRuntimeFiles = [
  'README.md',
  'Invoke-BcDevToolsetOperation.ps1',
  'operations/operations.json',
  'bc-data/manifest.json',
  'bc-data/BCData.app'
];

const runtimeDirectories = [
  'common',
  'operations',
  'visualization',
  'bc-data'
];

async function activate(context) {
  extensionContext = context;
  outputChannel = vscode.window.createOutputChannel('BC Dev Toolset');
  context.subscriptions.push(outputChannel);
  await migrateSettingsOnStartup(vscode, context, writeOutput);
  let claudeInstructionsSync = Promise.resolve();
  function refreshClaudeInstructions() {
    if (isExtensionDevelopmentMode()) return;
    claudeInstructionsSync = claudeInstructionsSync.then(async () => {
      try {
        const configuration = getConfiguration();
        const configured = name => Boolean(configuration.inspect(name)?.globalValue);
        const enabled = configured('bcQualityPath') || (configured('curatedSkillsRepositoryUrl') && configured('curatedSkillsPath'));
        const result = await syncClaudeInstructions(os.homedir(), enabled);
        if (result.warning) writeOutput(`Claude instructions: ${result.warning}`);
      } catch (error) {
        if (error instanceof PackagedAgentInstructionsError) {
          writeOutput(`Claude instructions: ${error.message} No Claude rule changes were started.`);
          return;
        }
        const { statusSuffix } = backendFailureDetails(error);
        const reason = ['EACCES', 'EPERM'].includes(error?.code) ? 'Access was denied. ' : '';
        writeOutput(`Claude instructions: managed rule setup or cleanup failed${statusSuffix}. ${reason}The rule may have changed. Inspect ~/.claude/rules/bc-dev-toolset.md and its directory permissions, then reload VS Code.`);
      }
    });
    return claudeInstructionsSync;
  }
  registerBcQualityIntegration(vscode, context, {
    getPath: () => getConfiguration().inspect('bcQualityPath')?.globalValue ?? '',
    log: writeOutput,
    isDevelopment: isExtensionDevelopmentMode
  });
  registerCuratedSkillsIntegration(vscode, context, {
    getConfiguration: () => ({
      repositoryUrl: getConfiguration().inspect('curatedSkillsRepositoryUrl')?.globalValue ?? '',
      path: getConfiguration().inspect('curatedSkillsPath')?.globalValue ?? ''
    }),
    log: writeOutput,
    isDevelopment: isExtensionDevelopmentMode
  });

  if (vscode.debug) {
    alDebugRuntime = createAlDebugRuntime(vscode);
    context.subscriptions.push(alDebugRuntime);
  }

  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((terminal) => {
      if (terminal === operationTerminal) {
        operationTerminal = undefined;
        operationTerminalName = undefined;
      }
    }),
    vscode.commands.registerCommand('bcDevToolset.initializeWorkspace', () => runOperationById('initializeWorkspace')),
    vscode.commands.registerCommand('bcDevToolset.openLocalSettingsJson', openLocalSettingsJson),
    vscode.commands.registerCommand('bcDevToolset.showObjectIdRangeVisualizationData', showObjectIdRangeVisualizationData),
    vscode.commands.registerCommand('bcDevToolset.showMcpStatus', showMcpStatus),
    vscode.commands.registerCommand('bcDevToolset.configureMcpTools', configureMcpTools),
    vscode.commands.registerCommand('bcDevToolset.signInBcData', signInBcData),
    vscode.commands.registerCommand('bcDevToolset.selectAlTestCodeunits', selectAlTestCodeunits),
    vscode.commands.registerCommand('bcDevToolset.configureCodexMcp', configureCodexMcp),
    vscode.commands.registerCommand('bcDevToolset.disableCodexMcp', disableCodexMcp),
    vscode.commands.registerCommand('bcDevToolset.runOperation', runOperation),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!codexMcpSettingUpdateInProgress && affectsToolsetConfiguration(event, 'codexMcpIntegration.enabled')) {
        queueCodexMcpReconciliation(context, { notifyWhenChanged: true });
      }
      if (['bcQualityPath', 'curatedSkillsRepositoryUrl', 'curatedSkillsPath'].some(name => affectsToolsetConfiguration(event, name))) {
        refreshClaudeInstructions();
      }
    }),
    startMcpBridgeServer(context),
    startMcpPromptSessionCleanup(),
    { dispose: resetBcDataCredentials },
    registerMcpServerDefinitionProvider(context),
    vscode.languages.registerCompletionItemProvider(
      [
        { language: 'json', scheme: 'file' },
        { language: 'jsonc', scheme: 'file' }
      ],
      {
        provideCompletionItems: provideSettingsCompletionItems
      },
      '"',
      ':',
      ' '
    )
  );

  for (const operationId of directOperationIds) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`bcDevToolset.operation.${operationId}`, () => runOperationById(operationId))
    );
  }

  runtimeSyncPromise = syncRuntimeToolsetAfterExtensionUpdate(context);
  queueCodexMcpReconciliation(context, { migrateLegacySetting: true, notifyWhenChanged: true });
  await refreshClaudeInstructions();
}

function deactivate() {}

function startMcpBridgeServer(context) {
  mcpBridgeInstanceId = crypto.randomUUID();
  mcpBridgeWorkspace = getMcpWorkspaceContext();
  mcpBridgeToken = crypto.randomBytes(32).toString('hex');
  mcpBridgeServer = http.createServer((request, response) => {
    void handleMcpBridgeRequest(request, response);
  });

  mcpBridgeServer.listen(0, '127.0.0.1', () => {
    const address = mcpBridgeServer.address();
    if (address && typeof address === 'object') {
      mcpBridgeUrl = `http://127.0.0.1:${address.port}`;
      writeMcpBridgeState(context);
      writeOutput(`BC Dev Toolset MCP bridge listening at ${mcpBridgeUrl}.`);
    }
  });

  return {
    dispose: () => {
      if (mcpBridgeServer) {
        mcpBridgeServer.close();
        mcpBridgeServer = undefined;
        mcpBridgeUrl = undefined;
        removeMcpBridgeState();
      }
    }
  };
}

function startMcpPromptSessionCleanup() {
  const timer = setInterval(pruneMcpPromptSessions, mcpPromptSessionCleanupIntervalMs);
  return {
    dispose: () => clearInterval(timer)
  };
}

function getMcpBridgeStatePath(context) {
  return path.join(getMcpBridgeStateDirectory(context), `${mcpBridgeInstanceId}.json`);
}

function getMcpBridgeStateDirectory(context) {
  return path.join(os.tmpdir(), 'bc-dev-toolset-mcp', 'instances');
}

function writeMcpBridgeState(context) {
  if (!mcpBridgeUrl || !mcpBridgeToken) {
    return;
  }

  const stateDirectory = getMcpBridgeStateDirectory(context);
  bridgeIdentity.cleanupStates(stateDirectory);
  // Version 1.2.6 and earlier used a last-writer-wins file one directory above.
  fs.rmSync(path.join(path.dirname(stateDirectory), bridgeIdentity.legacyStateFileName), { force: true });
  const state = bridgeIdentity.createState({
    instanceId: mcpBridgeInstanceId,
    url: mcpBridgeUrl,
    token: mcpBridgeToken,
    extensionHostPid: process.pid,
    workspace: mcpBridgeWorkspace
  });
  mcpBridgeStatePath = bridgeIdentity.writeOwnedState(stateDirectory, state);
}

function removeMcpBridgeState() {
  if (mcpBridgeStatePath && fs.existsSync(mcpBridgeStatePath)) {
    fs.rmSync(mcpBridgeStatePath, { force: true });
  }
}

async function handleMcpBridgeRequest(request, response) {
  try {
    if (request.method !== 'POST') {
      writeMcpBridgeResponse(response, 404, { error: 'Not found.' });
      return;
    }

    const authorization = request.headers.authorization || '';
    if (authorization !== `Bearer ${mcpBridgeToken}`) {
      writeMcpBridgeResponse(response, 401, { error: 'Unauthorized.' });
      return;
    }

    const body = await readRequestBody(request);
    const bindingError = validateMcpBridgeBinding(body);
    if (bindingError) {
      writeMcpBridgeResponse(response, 409, { error: bindingError });
      return;
    }
    if (request.url === '/handshake') {
      writeMcpBridgeResponse(response, 200, getMcpBridgePublicIdentity());
      return;
    }
    if (request.url === '/prompt/request') {
      await handleMcpPromptRequest(body, response);
      return;
    }

    if (request.url === '/prompt/answer') {
      writeMcpBridgeResponse(response, 200, answerMcpPrompt(body));
      return;
    }

    if (request.url === '/operation-status') {
      writeMcpBridgeResponse(response, 200, getMcpOperationStatus(body));
      return;
    }

    if (request.url === '/tool-settings') {
      writeMcpBridgeResponse(response, 200, { toolSettings: getEffectiveMcpToolSettings() });
      return;
    }

    if (request.url === '/workspace-context') {
      writeMcpBridgeResponse(response, 200, getMcpWorkspaceContext());
      return;
    }

    if (request.url === '/al-debug-call') {
      if (!alDebugTools.some(tool => tool.name === body.name) || getEffectiveMcpToolSettings()[body.name] !== true) {
        writeMcpBridgeResponse(response, 403, alDebugError('disabled',
          'This AL debugger tool is disabled. Enable it in Configure MCP Tools and restart Codex.'));
        return;
      }
      if (!alDebugRuntime) {
        writeMcpBridgeResponse(response, 503, alDebugError('bridge_unavailable',
          'AL debugger support is unavailable in this VS Code host. Reload the workspace and restart Codex.'));
        return;
      }
      writeMcpBridgeResponse(response, 200, await alDebugRuntime.call(body.name, body.arguments));
      return;
    }

    if (request.url === '/data-call') {
      // Recheck current settings at the authenticated bridge, even if an MCP
      // process still advertises an earlier enabled selection.
      const settings = getEffectiveMcpToolSettings();
      if (typeof body.name !== 'string' || !body.name.startsWith('bc_dev_toolset_data_') || settings[body.name] !== true) {
        writeMcpBridgeResponse(response, 403, { error: 'BC Data tool is disabled.' });
        return;
      }
      bcDataRuntime ||= require('./bc-data-runtime').createDataRuntime({
        getConfigurations: getBcDataConfigurations,
        getToolSettings: getEffectiveMcpToolSettings,
        getStoredCredential: readBcDataStoredCredential,
        getCloudSession: ({ tenant }) => require('./bc-data-auth').getCloudDataSession(vscode.authentication, tenant),
        windowsTransport: request => getBcDataCredentialProvider().request(request),
        invalidateCredentials: resetBcDataCredentials
      });
      writeMcpBridgeResponse(response, 200, await bcDataRuntime.call(body.name, body.arguments));
      return;
    }

    if (!['/run-operation', '/test-codeunit-catalog'].includes(request.url)) {
      writeMcpBridgeResponse(response, 404, { error: 'Not found.' });
      return;
    }

    const requestedPaths = [body.workspacePath, body.workspaceFile, body.localSettingsPath].filter(Boolean);
    if (requestedPaths.some((candidate) => !bridgeIdentity.workspaceOwnsPath(mcpBridgeWorkspace, candidate))) {
      writeMcpBridgeResponse(response, 409, { error: 'The requested workspace does not belong to this bound BC Dev Toolset bridge.' });
      return;
    }

    const operationId = String(body.operationId || '').trim();
    if (request.url === '/test-codeunit-catalog' || operationId === 'invokeTests') {
      const workspaceOverrides = [
        [body.workspacePath, mcpBridgeWorkspace.workspacePath],
        [body.workspaceFile, mcpBridgeWorkspace.workspaceFilePath]
      ];
      if (workspaceOverrides.some(([requested, bound]) =>
        requested && (!bound || typeof requested !== 'string' || path.relative(bound, requested) !== ''))) {
        writeMcpBridgeResponse(response, 409, {
          error: 'AL test preflight and execution require the open VS Code workspace. Omit the workspace path overrides or open the intended workspace and reconnect. No test operation was started.'
        });
        return;
      }
    }

    if (request.url === '/test-codeunit-catalog') {
      writeMcpBridgeResponse(response, 200, { testCodeunitCatalog: await getTestCodeunitCatalog(vscode) });
      return;
    }

    if (!operationId) {
      writeMcpBridgeResponse(response, 400, { error: 'operationId is required.' });
      return;
    }
    let codeunitIds;
    if (operationId === 'invokeTests' && body.codeunitIds !== undefined) {
      try {
        codeunitIds = normalizeTestCodeunitIds(body.codeunitIds);
        assertKnownTestCodeunits(codeunitIds, await getTestCodeunitCatalog(vscode));
      } catch (error) {
        if (error instanceof MissingTestWorkspaceFolderError) throw error;
        writeMcpBridgeResponse(response, 400, { error: `${error.message} No test operation was started.` });
        return;
      }
    }

    const existingTestRun = operationId === 'invokeTests'
      ? getExistingMcpOperationForPromptAnswers(operationId, body.promptAnswers)
      : undefined;
    if (existingTestRun) {
      const activeScope = mcpPromptSessions.get(existingTestRun.sessionId)?.codeunitIds;
      if (JSON.stringify(activeScope) !== JSON.stringify(codeunitIds)) {
        writeMcpBridgeResponse(response, 409, {
          error: `AL test session '${existingTestRun.sessionId}' is already running with a different codeunit selection. Use bc_dev_toolset_get_operation_status to wait for that session, then retry. No new test operation was started.`
        });
        return;
      }
    } else if (operationId === 'invokeTests' && mcpAlTestStartPending) {
      writeMcpBridgeResponse(response, 409, {
        error: 'An AL test operation is already starting. Check the existing request or VS Code terminal for its outcome before retrying. No new test operation was started.'
      });
      return;
    }

    const promptAnswerResult = answerWaitingMcpPromptFromPromptAnswers(operationId, body.promptAnswers);
    if (promptAnswerResult) {
      writeMcpBridgeResponse(response, promptAnswerResult.status === 'failed' ? 400 : 200, promptAnswerResult);
      return;
    }

    const existingOperationResult = existingTestRun || getExistingMcpOperationForPromptAnswers(operationId, body.promptAnswers);
    if (existingOperationResult) {
      writeMcpBridgeResponse(response, existingOperationResult.status === 'failed' ? 400 : 200, existingOperationResult);
      return;
    }

    const blockingPromptResult = getBlockingMcpPromptForOperationStart(operationId);
    if (blockingPromptResult) {
      writeMcpBridgeResponse(response, 200, blockingPromptResult);
      return;
    }

    const timeoutSeconds = Number(body.timeoutSeconds);
    const options = {
      workspacePath: operationId === 'invokeTests' ? mcpBridgeWorkspace.workspacePath : body.workspacePath,
      workspaceFile: operationId === 'invokeTests' ? mcpBridgeWorkspace.workspaceFilePath : body.workspaceFile,
      localSettingsPath: body.localSettingsPath,
      promptAnswers: body.promptAnswers,
      codeunitIds,
      timeoutMs: Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
        ? timeoutSeconds * 1000
        : undefined
    };
    if (operationId === 'invokeTests') mcpAlTestStartPending = true;
    try {
      const result = await runOperationByIdForMcp(operationId, options);
      writeMcpBridgeResponse(response, 200, result);
    } finally {
      if (operationId === 'invokeTests') mcpAlTestStartPending = false;
    }
  } catch (error) {
    if (error instanceof MissingTestWorkspaceFolderError) {
      writeMcpBridgeResponse(response, 422, {
        code: error.code,
        folder: error.folder,
        folderPosition: error.folderPosition,
        error: `${error.message} No test operation was started.`
      });
      return;
    }
    writeMcpBridgeResponse(response, 500, { error: error.message });
  }
}

async function handleMcpPromptRequest(body, response) {
  const sessionId = String((body && body.sessionId) || '').trim();
  const prompt = body && body.prompt;
  if (!sessionId || !prompt || typeof prompt !== 'object') {
    writeMcpBridgeResponse(response, 400, { error: 'sessionId and prompt are required.' });
    return;
  }

  const session = getOrCreateMcpPromptSession(sessionId);
  const promptRequest = {
    ...prompt,
    requestedAt: new Date().toISOString()
  };
  session.status = 'waiting_for_input';
  session.prompt = promptRequest;
  session.answer = undefined;
  session.respondedAt = undefined;
  touchMcpPromptSession(session);
  writeOutput(`BC Dev Toolset MCP operation is waiting for input: ${promptRequest.question || promptRequest.id || '(unknown prompt)'}`);

  let automaticAnswer;
  try {
    automaticAnswer = getMcpAutomaticPromptAnswer(session, promptRequest);
  } catch (error) {
    writeOutput(`BC Dev Toolset MCP pre-supplied answer for prompt '${promptRequest.id}' was rejected: ${error.message}`);
  }
  if (automaticAnswer) {
    session.status = 'running';
    session.answer = automaticAnswer;
    session.respondedAt = new Date().toISOString();
    touchMcpPromptSession(session);
    writeOutput(`BC Dev Toolset MCP operation prompt '${promptRequest.id}' was answered from pre-supplied MCP promptAnswers.`);
    writeMcpBridgeResponse(response, 200, automaticAnswer);
    return;
  }

  await new Promise((resolve) => {
    response.setTimeout(0);
    session.resolvePrompt = (answer) => {
      session.status = 'running';
      session.answer = answer;
      session.respondedAt = new Date().toISOString();
      touchMcpPromptSession(session);
      writeMcpBridgeResponse(response, 200, answer);
      resolve();
    };
    requestCleanupOnResponseClose(response, session);
  });
}

function getMcpBridgePublicIdentity() {
  return {
    protocolVersion: bridgeIdentity.protocolVersion,
    instanceId: mcpBridgeInstanceId,
    extensionHostPid: process.pid,
    extensionPath: extensionContext.extensionPath,
    extensionVersion: extensionContext.extension.packageJSON.version,
    developmentMode: isExtensionDevelopmentMode(),
    toolsetPath: getToolsetPath(),
    workspace: mcpBridgeWorkspace
  };
}

function validateMcpBridgeBinding(body) {
  const binding = body && body.binding;
  if (!bridgeIdentity.validateBinding({ instanceId: mcpBridgeInstanceId, extensionHostPid: process.pid }, binding)) {
    return 'MCP bridge identity mismatch. The request was rejected to prevent cross-window routing.';
  }
  return '';
}

function getMcpAutomaticPromptAnswer(session, prompt) {
  if (!session || !prompt || prompt.sensitive) {
    return undefined;
  }

  const promptId = String(prompt.id || '').trim();
  if (!promptId || !session.promptAnswers || typeof session.promptAnswers !== 'object') {
    return undefined;
  }

  if (!Object.prototype.hasOwnProperty.call(session.promptAnswers, promptId)) {
    return undefined;
  }

  const normalizedAnswer = normalizeMcpPromptAnswer(session.promptAnswers[promptId], prompt);
  return { answer: normalizedAnswer, answeredBy: 'mcp-promptAnswers' };
}

function normalizeMcpPromptAnswers(promptAnswers) {
  if (!promptAnswers || typeof promptAnswers !== 'object' || Array.isArray(promptAnswers)) {
    return {};
  }

  const normalizedPromptAnswers = {};
  for (const [promptId, answer] of Object.entries(promptAnswers)) {
    const normalizedPromptId = String(promptId || '').trim();
    if (normalizedPromptId) {
      normalizedPromptAnswers[normalizedPromptId] = answer;
    }
  }

  return normalizedPromptAnswers;
}

function answerWaitingMcpPromptFromPromptAnswers(operationId, promptAnswers) {
  const normalizedPromptAnswers = normalizeMcpPromptAnswers(promptAnswers);
  if (Object.keys(normalizedPromptAnswers).length === 0) {
    return undefined;
  }

  const normalizedOperationId = String(operationId || '').trim();
  for (const session of mcpPromptSessions.values()) {
    if (
      session.operationId !== normalizedOperationId ||
      session.status !== 'waiting_for_input' ||
      !session.resolvePrompt ||
      !session.prompt
    ) {
      continue;
    }

    const promptId = String(session.prompt.id || '').trim();
    if (!Object.prototype.hasOwnProperty.call(normalizedPromptAnswers, promptId)) {
      continue;
    }

    if (session.prompt.sensitive) {
      return {
        status: 'failed',
        sessionId: session.sessionId,
        operationId: session.operationId,
        operationTitle: session.operationTitle,
        error: 'Sensitive prompts cannot be answered through MCP promptAnswers.'
      };
    }

    let normalizedAnswer;
    try {
      normalizedAnswer = normalizeMcpPromptAnswer(normalizedPromptAnswers[promptId], session.prompt);
    } catch (error) {
      return {
        status: 'failed',
        sessionId: session.sessionId,
        operationId: session.operationId,
        operationTitle: session.operationTitle,
        prompt: session.prompt,
        error: error.message
      };
    }

    // Keep every answer supplied on the resumed operation call. The active
    // prompt consumes its answer below; later prompts in the same operation
    // are then answered by getMcpAutomaticPromptAnswer without another tool
    // lookup or terminal round-trip.
    session.promptAnswers = {
      ...normalizeMcpPromptAnswers(session.promptAnswers),
      ...normalizedPromptAnswers
    };
    session.resolvePrompt({ answer: normalizedAnswer, answeredBy: 'mcp-promptAnswers-operation-call' });
    session.resolvePrompt = undefined;
    return {
      status: 'prompt_answered',
      sessionId: session.sessionId,
      operationId: session.operationId,
      operationTitle: session.operationTitle,
      terminalName: session.terminalName,
      prompt: session.prompt,
      answer: normalizedAnswer
    };
  }

  return undefined;
}

function getExistingMcpOperationForPromptAnswers(operationId, promptAnswers) {
  const normalizedPromptAnswers = normalizeMcpPromptAnswers(promptAnswers);
  if (Object.keys(normalizedPromptAnswers).length === 0) {
    return undefined;
  }

  const normalizedOperationId = String(operationId || '').trim();
  const matchingSessions = [...mcpPromptSessions.values()]
    .filter((session) => session.operationId === normalizedOperationId && session.capture)
    .sort((left, right) => {
      const leftTime = Date.parse(left.updatedAt || left.startedAt || '') || 0;
      const rightTime = Date.parse(right.updatedAt || right.startedAt || '') || 0;
      return rightTime - leftTime;
    });

  const session = matchingSessions[0];
  if (!session) {
    return undefined;
  }

  const status = getMcpOperationStatus({ sessionId: session.sessionId });
  if (status.status !== 'running' && status.status !== 'waiting_for_input') {
    return undefined;
  }

  return {
    ...status,
    reusedExistingOperation: true
  };
}

function getBlockingMcpPromptForOperationStart(operationId) {
  const normalizedOperationId = String(operationId || '').trim();
  const waitingSessions = [...mcpPromptSessions.values()]
    .filter((session) => (
      session.status === 'waiting_for_input' &&
      session.resolvePrompt &&
      session.prompt &&
      session.operationId !== normalizedOperationId
    ))
    .sort((left, right) => {
      const leftTime = Date.parse(left.updatedAt || left.startedAt || '') || 0;
      const rightTime = Date.parse(right.updatedAt || right.startedAt || '') || 0;
      return rightTime - leftTime;
    });

  const session = waitingSessions[0];
  if (!session) {
    return undefined;
  }

  return {
    ...getMcpPromptSessionSnapshot(session),
    blockedOperationId: normalizedOperationId,
    blockedByPendingPrompt: true
  };
}

function requestCleanupOnResponseClose(response, session) {
  response.on('close', () => {
    if (!response.writableEnded && session.resolvePrompt) {
      session.resolvePrompt = undefined;
      session.status = 'running';
      touchMcpPromptSession(session);
    }
  });
}

function answerMcpPrompt(body) {
  const sessionId = String((body && body.sessionId) || '').trim();
  const answer = body && body.answer;
  if (!sessionId) {
    return { status: 'failed', error: 'sessionId is required.' };
  }

  const session = mcpPromptSessions.get(sessionId);
  if (!session || session.status !== 'waiting_for_input' || !session.resolvePrompt) {
    return { status: 'failed', sessionId, error: 'No pending prompt was found for this session.' };
  }
  touchMcpPromptSession(session);

  const prompt = session.prompt || {};
  if (prompt.sensitive) {
    return { status: 'failed', sessionId, error: 'Sensitive prompts cannot be answered through MCP.' };
  }

  let normalizedAnswer;
  try {
    normalizedAnswer = normalizeMcpPromptAnswer(answer, prompt);
  } catch (error) {
    return { status: 'failed', sessionId, error: error.message };
  }
  session.resolvePrompt({ answer: normalizedAnswer, answeredBy: 'mcp' });
  session.resolvePrompt = undefined;
  return { status: 'answered', sessionId, answer: normalizedAnswer };
}

function normalizeMcpPromptAnswer(answer, prompt = {}) {
  if (typeof answer === 'boolean') {
    return answer ? 'yes' : 'no';
  }

  const value = String(answer || '').trim().toLowerCase();
  if (prompt.type && prompt.type !== 'confirm') {
    if (!value && prompt.default) {
      return validateMcpPromptChoice(String(prompt.default), prompt);
    }
    if (!value) {
      throw new Error('answer is required.');
    }
    return validateMcpPromptChoice(String(answer).trim(), prompt);
  }

  if (['yes', 'y', 'true', '1'].includes(value)) {
    return 'yes';
  }
  if (['no', 'n', 'false', '0'].includes(value)) {
    return 'no';
  }

  throw new Error('answer must be yes or no.');
}

function validateMcpPromptChoice(answer, prompt = {}) {
  if (!Array.isArray(prompt.choices) || prompt.choices.length === 0) {
    return answer;
  }

  const normalizedAnswer = String(answer || '').trim();
  const allowedChoices = prompt.choices.map((choice) => String(choice).trim());
  if (allowedChoices.includes(normalizedAnswer)) {
    return normalizedAnswer;
  }

  throw new Error(`answer must be one of: ${allowedChoices.join(', ')}`);
}

function getMcpOperationStatus(body) {
  pruneMcpPromptSessions();
  const sessionId = String((body && body.sessionId) || '').trim();
  if (!sessionId) {
    return { status: 'failed', error: 'sessionId is required.' };
  }

  const session = mcpPromptSessions.get(sessionId);
  if (!session) {
    return { status: 'unknown', sessionId };
  }
  touchMcpPromptSession(session);

  if (session.capture && session.operationId && session.terminalName) {
    const result = readMcpCaptureResult(
      { id: session.operationId, title: session.operationTitle || session.operationId },
      session.terminalName,
      session.capture
    );
    if (result) {
      if (!session.completedAt) bcDataRuntime?.invalidate();
      session.status = result.status;
      session.completedAt = session.completedAt || new Date().toISOString();
      session.result = result;
      touchMcpPromptSession(session);
    } else if (['invokeTests', 'invokeCompatibilityTests'].includes(session.operationId) && (session.status === 'running' || session.status === 'waiting_for_input')) {
      session.result = {
        output: cleanPowerShellTranscript(readTextFileIfExists(session.capture.transcriptPath)),
        operationReport: readJsonFileIfExists(session.capture.reportPath)
      };
    }
  }

  return getMcpPromptSessionSnapshot(session);
}

function getOrCreateMcpPromptSession(sessionId) {
  pruneMcpPromptSessions();
  const existing = mcpPromptSessions.get(sessionId);
  if (existing) {
    touchMcpPromptSession(existing);
    return existing;
  }

  const now = new Date().toISOString();
  const session = {
    sessionId,
    status: 'running',
    prompt: undefined,
    promptAnswers: undefined,
    answer: undefined,
    startedAt: now,
    updatedAt: now,
    completedAt: undefined,
    result: undefined,
    resolvePrompt: undefined
  };
  mcpPromptSessions.set(sessionId, session);
  pruneMcpPromptSessions();
  return session;
}

function touchMcpPromptSession(session) {
  session.updatedAt = new Date().toISOString();
}

function pruneMcpPromptSessions() {
  const now = Date.now();
  for (const [sessionId, session] of mcpPromptSessions) {
    const sessionTime = Date.parse(session.updatedAt || session.completedAt || session.startedAt || '');
    if (Number.isFinite(sessionTime) && now - sessionTime > mcpPromptSessionMaxAgeMs) {
      deleteMcpPromptSession(sessionId, session);
    }
  }

  if (mcpPromptSessions.size <= mcpPromptSessionMaxCount) {
    return;
  }

  const removableSessions = [...mcpPromptSessions.entries()]
    .filter(([, session]) => !session.resolvePrompt)
    .sort((left, right) => getMcpPromptSessionSortTime(left[1]) - getMcpPromptSessionSortTime(right[1]));

  while (mcpPromptSessions.size > mcpPromptSessionMaxCount && removableSessions.length > 0) {
    const [sessionId, session] = removableSessions.shift();
    deleteMcpPromptSession(sessionId, session);
  }
}

function getMcpPromptSessionSortTime(session) {
  const value = Date.parse(session.updatedAt || session.completedAt || session.startedAt || '');
  return Number.isFinite(value) ? value : 0;
}

function deleteMcpPromptSession(sessionId, session) {
  mcpPromptSessions.delete(sessionId);
  cleanupMcpCaptureFiles(session && session.capture);
}

function cleanupMcpCaptureFiles(capture) {
  if (!capture) {
    return;
  }

  for (const filePath of [capture.transcriptPath, capture.resultPath, capture.reportPath]) {
    const validatedPath = filePath ? assertMcpCapturePath(filePath) : '';
    if (validatedPath && fs.existsSync(validatedPath)) { // nosemgrep -- confined to the MCP capture root
      try {
        fs.rmSync(validatedPath, { force: true }); // nosemgrep -- confined to the MCP capture root
      } catch (error) {
        writeOutput(`Failed to remove MCP capture file ${validatedPath}: ${error.message}`);
      }
    }
  }
}

function getMcpPromptSessionSnapshot(session) {
  return {
    sessionId: session.sessionId,
    status: session.status,
    operationId: session.operationId,
    operationTitle: session.operationTitle,
    terminalName: session.terminalName,
    prompt: session.prompt,
    answer: session.answer,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
    result: session.result
  };
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let content = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      content += chunk;
      if (content.length > 1024 * 1024) {
        reject(new Error('Request body is too large.'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(content ? JSON.parse(content) : {});
      } catch (error) {
        reject(new Error(`Invalid JSON request body: ${error.message}`));
      }
    });
    request.on('error', reject);
  });
}

function writeMcpBridgeResponse(response, statusCode, body) {
  const content = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(content)
  });
  response.end(content);
}

function waitForMcpBridgeServer() {
  if (mcpBridgeUrl) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const interval = setInterval(() => {
      if (mcpBridgeUrl || Date.now() - startedAt > 5000) {
        clearInterval(interval);
        resolve();
      }
    }, 50);
  });
}

function registerMcpServerDefinitionProvider(context) {
  const definitionsChanged = new vscode.EventEmitter();
  context.subscriptions.push(definitionsChanged, vscode.workspace.onDidChangeConfiguration((event) => {
    bcDataRuntime?.invalidate();
    if (affectsToolsetConfiguration(event, 'mcpTools') || affectsToolsetConfiguration(event, 'localSettingsPath')) {
      definitionsChanged.fire();
      queueCodexMcpReconciliation(context, { notifyWhenChanged: false });
      vscode.window.showInformationMessage('BC Dev Toolset MCP tool settings changed. Restart the MCP server/client to apply them.');
    }
  }));
  if (vscode.workspace.workspaceFolders?.length || vscode.workspace.workspaceFile) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(getWorkspaceBasePath(), '**/*'));
    const changed = uri => {
      const root = authorizeRoot(getWorkspaceBasePath(), 'Workspace root');
      const localPath = resolveWithinRoot(root, getConfiguration().get('localSettingsPath') || '.bcdevtoolset/settings.json');
      if (path.relative(localPath, uri.fsPath) === '') {
        bcDataRuntime?.invalidate();
        definitionsChanged.fire();
      }
    };
    context.subscriptions.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
  }
  if (!vscode.lm || !vscode.lm.registerMcpServerDefinitionProvider || !vscode.McpStdioServerDefinition) {
    writeOutput('VS Code MCP server definition provider API is not available in this VS Code version.');
    return { dispose: () => {} };
  }

  return vscode.lm.registerMcpServerDefinitionProvider('bcDevToolset.operations', {
    onDidChangeMcpServerDefinitions: definitionsChanged.event,
    provideMcpServerDefinitions: async () => [
      createMcpServerDefinition(context)
    ],
    resolveMcpServerDefinition: async (server) => {
      await waitForRuntimeSync();
      await waitForMcpBridgeServer();
      server.env = {
        ...server.env,
        BCDEVTOOLSET_MCP_BRIDGE_URL: mcpBridgeUrl || '',
        BCDEVTOOLSET_MCP_BRIDGE_TOKEN: mcpBridgeToken || '',
        BCDEVTOOLSET_MCP_BRIDGE_INSTANCE_ID: mcpBridgeInstanceId || '',
        BCDEVTOOLSET_MCP_BRIDGE_PROTOCOL_VERSION: String(bridgeIdentity.protocolVersion),
        BCDEVTOOLSET_MCP_EXTENSION_HOST_PID: String(process.pid)
      };
      return server;
    }
  });
}

function createMcpServerDefinition(context) {
  const serverPath = path.join(context.extensionPath, 'mcp-server.js');
  const workspacePath = getOptionalWorkspacePath();
  const workspaceFile = getOptionalWorkspaceFileName();
  const localSettingsPath = getOptionalLocalSettingsPath();
  const nodeExecutable = getMcpNodeExecutable();
  const mcpServerVersion = getMcpServerVersion(context);

  const serverDefinition = new vscode.McpStdioServerDefinition(
    'BC Dev Toolset Operations',
    nodeExecutable,
    [serverPath],
    {
      BCDEVTOOLSET_MCP_TOOL_SETTINGS: JSON.stringify(getEffectiveMcpToolSettings()),
      BCDEVTOOLSET_MCP_TOOLSET_PATH: getToolsetPath(),
      BCDEVTOOLSET_MCP_WORKSPACE_PATH: workspacePath,
      BCDEVTOOLSET_MCP_WORKSPACE_FILE: workspaceFile,
      BCDEVTOOLSET_MCP_WORKSPACE_CONTEXT: JSON.stringify(getMcpWorkspaceContext()),
      BCDEVTOOLSET_MCP_LOCAL_SETTINGS_PATH: localSettingsPath,
      BCDEVTOOLSET_MCP_POWERSHELL_EXECUTABLE: getConfiguration().get('powershellExecutable') || 'pwsh',
      BCDEVTOOLSET_MCP_EXTENSION_VERSION: mcpServerVersion,
      BCDEVTOOLSET_MCP_BRIDGE_URL: mcpBridgeUrl || '',
      BCDEVTOOLSET_MCP_BRIDGE_TOKEN: mcpBridgeToken || '',
      BCDEVTOOLSET_MCP_BRIDGE_INSTANCE_ID: mcpBridgeInstanceId || '',
      BCDEVTOOLSET_MCP_BRIDGE_PROTOCOL_VERSION: String(bridgeIdentity.protocolVersion),
      BCDEVTOOLSET_MCP_EXTENSION_HOST_PID: String(process.pid),
      BCDEVTOOLSET_MCP_BRIDGE_STATE_DIR: getMcpBridgeStateDirectory(context),
      BCDEVTOOLSET_SHORTCUTS: getShortcutMode(),
      BCDEVTOOLSET_HOST_HELPER_FOLDER: getHostHelperFolder(),
      ELECTRON_RUN_AS_NODE: '1'
    },
    mcpServerVersion
  );
  serverDefinition.cwd = vscode.Uri.file(context.extensionPath);
  return serverDefinition;
}

function getLocalMcpSettings() {
  if (!vscode.workspace.workspaceFolders?.length && !vscode.workspace.workspaceFile) return { settings: {} };
  const root = authorizeRoot(getWorkspaceBasePath(), 'Workspace root');
  const validatedLocalPath = resolveWithinRoot(root, getConfiguration().get('localSettingsPath') || '.bcdevtoolset/settings.json');
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(validatedLocalPath, 'utf8')); // nosemgrep -- resolveWithinRoot checks containment in the authorized workspace root
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    settings = {};
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Local settings must be a JSON object.');
  return { settings, validatedLocalPath };
}

function getEffectiveMcpToolSettings() {
  return readEffectiveToolSettings(getMcpToolConfiguration(), getLocalMcpSettings().settings.mcpTools);
}

function getBcDataConfigurations() {
  // Toolset Merge-Settings appends local target entries to shared entries.
  // Ambiguous names are rejected by the data runtime instead of choosing one.
  const shared = getConfiguration().get('configurations');
  const local = getLocalMcpSettings().settings;
  if ((shared !== undefined && !Array.isArray(shared)) ||
      (local.configurations !== undefined && !Array.isArray(local.configurations))) throw new Error('Configurations must be arrays.');
  return [...(shared || []), ...(local.configurations || [])];
}

function resetBcDataCredentials() {
  bcDataCredentialProvider?.dispose();
  bcDataCredentialProvider = undefined;
}

function getBcDataCredentialProvider() {
  bcDataCredentialProvider ||= require('./bc-data-credentials').createCredentialProvider({
    toolsetRoot: getToolsetPath(),
    powershellExecutable: getConfiguration().get('powershellExecutable') || 'pwsh'
  });
  return bcDataCredentialProvider;
}

async function signInBcData() {
  const all = getBcDataConfigurations();
  const choices = all.filter(value => value?.serverType === 'Cloud' && typeof value.name === 'string' &&
    all.filter(other => other?.name?.toLowerCase() === value.name.toLowerCase()).length === 1)
    .map(value => ({ label: value.name, description: value.environmentName, tenant: value.tenant }));
  const selected = await vscode.window.showQuickPick(choices, { placeHolder: 'Select the Cloud configuration for BC Data sign-in' });
  if (!selected) return;
  try {
    await require('./bc-data-auth').getCloudDataSession(vscode.authentication, selected.tenant, true);
    bcDataRuntime?.invalidate();
    await vscode.window.showInformationMessage(`BC Data sign-in completed for '${selected.label}'.`);
  } catch {
    await vscode.window.showErrorMessage('BC Data sign-in failed. Check the configured tenant, Microsoft account access and consent.');
  }
}

async function readBcDataStoredCredential({ container, configuration, kind = 'bc' }) {
  const provider = getBcDataCredentialProvider();
  if (!configuration) return provider.read(container);
  // The selected workspace authorizes this fixed credential-scope file. Only
  // its explicit UUID crosses the private pipe; paths never become identities.
  const root = authorizeRoot(getWorkspaceBasePath(), 'BC Data workspace');
  const scopePath = resolveWithinRoot(root, '.bcdevtoolset', 'credential-scope.json');
  const scope = JSON.parse(fs.readFileSync(scopePath, 'utf8')); // nosemgrep -- fixed scope file confined to the selected workspace root above
  if (typeof scope.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scope.id)) throw new Error('Invalid credential scope.');
  return provider.readConfiguration(configuration, scope.id, kind);
}

function getMcpToolConfiguration() {
  const root = vscode.workspace.getConfiguration();
  const sources = [
    root.inspect('bcDevToolset'),
    root.inspect('dam-pav.bcDevToolset'),
    root.inspect('dam-pav.bcdevtoolset')
  ];
  const scopes = ['globalValue', 'workspaceValue', 'workspaceFolderValue'];
  return {
    inspect(key) {
      if (key !== 'mcpTools') return undefined;
      return Object.fromEntries(scopes.map((scope) => {
        for (const source of sources) {
          const value = source?.[scope]?.mcpTools;
          if (value && typeof value === 'object' && !Array.isArray(value)) return [scope, value];
        }
        return [scope, undefined];
      }));
    }
  };
}

async function configureMcpTools() {
  const scopes = [{ label: 'User', target: vscode.ConfigurationTarget.Global, field: 'globalValue' }];
  if (vscode.workspace.workspaceFolders?.length || vscode.workspace.workspaceFile) {
    scopes.unshift({ label: 'Local', field: 'local' }, { label: 'Workspace', target: vscode.ConfigurationTarget.Workspace, field: 'workspaceValue' });
  }
  const scope = await vscode.window.showQuickPick(scopes, { title: 'Configure MCP Tools', placeHolder: 'Save tool selections in local, workspace, or user settings' });
  if (!scope) return;
  const configuration = getConfiguration();
  const toolConfiguration = getMcpToolConfiguration();
  const localOverrides = scope.field === 'local' ? getLocalMcpSettings().settings.mcpTools : {};
  const before = readToolSettingsForScope(toolConfiguration, scope.field === 'local' ? 'local' : scope.field, localOverrides);
  const selected = await vscode.window.showQuickPick(Object.entries(toolSchemas).map(([name, schema]) => ({
    label: name.replace(/^bc_dev_toolset_/, '').replace(/_/g, ' '),
    description: schema.description, name, picked: before[name]
  })), { title: `MCP Tools — ${scope.label}`, canPickMany: true, matchOnDescription: true, placeHolder: 'Select tools to declare to AI clients' });
  if (!selected) return;
  if (scope.field === 'local') {
    // Re-read so other local edits made while the picker was open are preserved.
    const { settings, validatedLocalPath } = getLocalMcpSettings();
    const updated = mergeToolSelection(settings, selected.map(item => item.name));
    if (updated) {
      const validatedLocalDirectory = assertWithinRoot(authorizeRoot(getWorkspaceBasePath(), 'Workspace root'), path.dirname(validatedLocalPath));
      fs.mkdirSync(validatedLocalDirectory, { recursive: true }); // nosemgrep -- parent directory is checked against the authorized workspace root
      fs.writeFileSync(validatedLocalPath, JSON.stringify(updated, null, 2) + '\n', 'utf8'); // nosemgrep -- getLocalMcpSettings checks containment in the authorized workspace root
      vscode.window.showInformationMessage('BC Dev Toolset MCP tool settings changed. Restart the MCP server/client to apply them.');
    }
    return;
  }
  const root = vscode.workspace.getConfiguration();
  // Read again after the picker closes to retain other settings edited in the meantime.
  const existing = root.inspect('bcDevToolset')?.[scope.field] || {};
  const updated = mergeToolSelection(existing, selected.map(item => item.name));
  if (updated) await root.update('bcDevToolset', updated, scope.target);
}

async function showMcpStatus() {
  const hasMcpApi = Boolean(vscode.lm && vscode.lm.registerMcpServerDefinitionProvider && vscode.McpStdioServerDefinition);
  const serverPath = extensionContext ? path.join(extensionContext.extensionPath, 'mcp-server.js') : '';
  const nodeExecutable = getMcpNodeExecutable();
  const integrationSetting = getCodexMcpIntegrationSetting();
  const configPath = getCodexConfigPath();
  const configContent = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const codexConfiguration = classifyCodexMcpConfiguration(configContent, serverPath);
  const configuredServerExists = Boolean(codexConfiguration.configuredServerPath && fs.existsSync(codexConfiguration.configuredServerPath));
  const effectiveMcpToolSettings = getEffectiveMcpToolSettings();
  const message = [
    `Extension path: ${extensionContext ? extensionContext.extensionPath : '(not set)'}`,
    `MCP API available: ${hasMcpApi}`,
    `MCP server file exists: ${serverPath ? fs.existsSync(serverPath) : false}`,
    `MCP Node executable: ${nodeExecutable}`,
    `MCP terminal bridge: ${mcpBridgeUrl || '(not ready)'}`,
    `MCP protocol version: ${bridgeIdentity.protocolVersion}`,
    `MCP bound instance: ${mcpBridgeInstanceId || '(not ready)'}`,
    `Extension-host PID: ${process.pid}`,
    `MCP bound workspace: ${(mcpBridgeWorkspace && (mcpBridgeWorkspace.workspaceFilePath || mcpBridgeWorkspace.workspacePath)) || '(not ready)'}`,
    `Effective MCP tools: ${Object.keys(effectiveMcpToolSettings).filter((name) => effectiveMcpToolSettings[name]).join(', ') || '(none)'}`,
    `MCP bridge state: ${mcpBridgeStatePath || (extensionContext ? getMcpBridgeStatePath(extensionContext) : '(not ready)')}`,
    `Toolset path: ${getToolsetPath()}`,
    `Codex integration setting: ${formatCodexMcpIntegrationSetting(integrationSetting)}`,
    `Codex configuration: ${configPath}`,
    `Codex MCP configuration status: ${codexConfiguration.status}`,
    `Codex configured MCP server: ${codexConfiguration.configuredServerPath || '(not configured)'}`,
    `Codex configured MCP server exists: ${configuredServerExists}`
  ].join('\n');

  writeOutput(message);
  await vscode.window.showInformationMessage(message, { modal: true });
}

async function configureCodexMcp() {
  const result = await queueCodexMcpReconciliation(extensionContext, { force: true, forceEnabled: true });
  if (!result || !result.enabled || result.error) {
    return false;
  }

  const message = result.settingError
    ? `Codex MCP configuration is current at ${result.configPath}, but VS Code could not save the automatic maintenance setting. Reload the VS Code window so the migration can retry.`
    : `Codex MCP configuration is enabled and current at ${result.configPath}. Codex global instructions are current at ${result.agentsPath}. Restart Codex to load the configured MCP servers.`;
  const notice = [message, result.microsoftAlWarning, result.alSymbolsWarning, ...result.skillFailures].filter(Boolean).join(' ');
  writeOutput(notice);
  await (result.settingError || result.microsoftAlWarning || result.alSymbolsWarning || result.skillFailures.length
    ? vscode.window.showWarningMessage(notice)
    : vscode.window.showInformationMessage(notice));
  return !result.settingError && !result.skillFailures.length;
}

async function disableCodexMcp() {
  const answer = await vscode.window.showWarningMessage(
    'Disable BC Dev Toolset Codex MCP integration and remove its managed Codex configuration, global instructions, and Built-in Skills registrations?',
    { modal: true },
    'Disable'
  );
  if (answer !== 'Disable') {
    return;
  }
  return queueCodexMcpUpdate(disableCodexMcpConfiguration);
}

async function disableCodexMcpConfiguration() {
  let configChanged;
  try {
    const configPath = getCodexConfigPath();
    const existingContent = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const expectedServerPath = path.join(extensionContext.extensionPath, 'mcp-server.js');
    const configuration = classifyCodexMcpConfiguration(existingContent, expectedServerPath);
    const canRemoveConfiguration = configuration.status === 'current' || configuration.status === 'stale';
    const withoutManagedAl = removeManagedAlSymbolsMcpConfig(removeManagedMicrosoftAlMcpConfig(existingContent));
    const updatedContent = canRemoveConfiguration ? removeCodexMcpConfigContent(withoutManagedAl).trimEnd() : withoutManagedAl;
    const normalizedContent = canRemoveConfiguration && updatedContent ? `${updatedContent}\n` : updatedContent;
    configChanged = writeFileWithBackupIfChanged(getCodexHomePath(), configPath, normalizedContent, existingContent);
  } catch (error) {
    const detail = error.code === 'CODEX_CONFIG_CHANGED'
      ? error.message
      : `The Toolset could not update the Codex configuration${formatCodexMcpFailureStatus(error)}. Check the configuration file and its folder permissions, then rerun Disable Codex MCP Integration.`;
    const message = `Codex MCP integration could not be disabled. ${detail}`;
    writeOutput(message);
    await vscode.window.showWarningMessage(message);
    return false;
  }
  let agentsResult;
  try {
    agentsResult = removeCodexGlobalAgentsInstructions();
  } catch (error) {
    const message = `The Codex MCP configuration was removed, but the managed global instructions could not be removed${formatCodexMcpFailureStatus(error)}. Check the Codex home permissions and rerun Disable Codex MCP Integration.`;
    writeOutput(message);
    await vscode.window.showWarningMessage(message);
    return false;
  }
  const skills = await maintainCodexBuiltInSkills(extensionContext, false);
  let settingError;
  try {
    await setCodexMcpIntegrationSetting(false);
    await extensionContext.globalState.update('codexMcpIntegrationLegacyMigrationCompleted', true);
  } catch (error) {
    settingError = error;
    writeOutput(`Codex MCP integration was removed, but its disabled setting could not be saved: ${error.message}`);
  }
  const message = settingError
    ? 'BC Dev Toolset Codex MCP integration was removed, but VS Code could not save the disabled setting. Reload the VS Code window and run this command again.'
    : configChanged || agentsResult.changed || skills.changed
      ? 'BC Dev Toolset Codex MCP integration was disabled. Restart Codex to unload the MCP server.'
      : 'BC Dev Toolset Codex MCP integration is disabled.';
  const notice = skills.failures.length
    ? ['The Codex MCP configuration and global instructions were removed. Some Built-in Skills registrations could not be removed.', ...skills.failures,
      settingError && 'Check VS Code User settings and rerun Disable Codex MCP Integration so the disabled setting is also saved.'].filter(Boolean).join(' ')
    : message;
  writeOutput(notice);
  await (settingError || skills.failures.length ? vscode.window.showWarningMessage(notice) : vscode.window.showInformationMessage(notice));
  return !settingError && !skills.failures.length;
}

async function maintainCodexBuiltInSkills(context, enabled) {
  if (isExtensionDevelopmentMode()) return { changed: false, failures: [] };
  const result = await syncBuiltInSkills({ extensionRoot: context.extensionPath, homeRoot: os.homedir(), enabled });
  for (const failure of result.failures) writeOutput(failure);
  return result;
}

function queueCodexMcpReconciliation(context, options = {}) {
  return queueCodexMcpUpdate(() => reconcileCodexMcpConfiguration(context, options));
}

function queueCodexMcpUpdate(update) {
  codexMcpSyncPromise = codexMcpSyncPromise
    .catch((error) => writeOutput(`Previous Codex MCP configuration update failed: ${error.message}`))
    .then(update);
  return codexMcpSyncPromise;
}

async function reconcileCodexMcpConfiguration(context, options = {}) {
  await waitForRuntimeSync();

  if (isExtensionDevelopmentMode() && !options.force) {
    return { enabled: getCodexMcpIntegrationSetting() === true, changed: false, skipped: 'extension development mode' };
  }

  const explicitSetting = getCodexMcpIntegrationSetting();
  const migrationKey = 'codexMcpIntegrationLegacyMigrationCompleted';
  const migrationCompleted = context.globalState.get(migrationKey) === true;
  const configPath = getCodexConfigPath();
  const content = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const expectedServerPath = path.join(context.extensionPath, 'mcp-server.js');
  const configuration = classifyCodexMcpConfiguration(content, expectedServerPath);
  const integrationState = options.forceEnabled
    ? {
        enabled: true,
        persistSetting: explicitSetting !== true,
        completeMigration: !migrationCompleted
      }
    : resolveCodexMcpIntegrationState({
        explicitValue: explicitSetting,
        migrationCompleted,
        allowLegacyMigration: options.migrateLegacySetting === true,
        configurationStatus: configuration.status
      });

  if (!integrationState.enabled) {
    try {
      const result = await runCodexMcpIntegrationTransition(integrationState, {
        applyConfiguration: () => Promise.resolve({ enabled: false, changed: false }),
        persistSetting: setCodexMcpIntegrationSetting,
        completeMigration: () => context.globalState.update(migrationKey, true)
      });
      if (result.settingError) {
        writeOutput(`Codex MCP disabled setting could not be saved. The migration will retry after VS Code reloads its configuration registry: ${result.settingError.message}`);
      }
      if (explicitSetting !== false) return result;
      const skills = await maintainCodexBuiltInSkills(context, false);
      const cleanupResult = { ...result, changed: result.changed || skills.changed, skillFailures: skills.failures };
      if (skills.failures.length) {
        const message = skills.failures.join(' ');
        if (options.notifyWhenChanged) await vscode.window.showWarningMessage(message);
        cleanupResult.error = new Error(message);
      }
      return cleanupResult;
    } catch (error) {
      writeOutput(`Automatic Codex MCP setting migration failed: ${error.message}`);
      return { enabled: false, changed: false, error };
    }
  }

  try {
    const result = await runCodexMcpIntegrationTransition(integrationState, {
      applyConfiguration: () => applyCodexMcpConfiguration(context, { repairStaleMicrosoftAl: options.forceEnabled === true }),
      persistSetting: setCodexMcpIntegrationSetting,
      completeMigration: () => context.globalState.update(migrationKey, true)
    });
    if (result.settingError) {
      if (options.forceEnabled) {
        await context.globalState.update(migrationKey, false);
      }
      writeOutput(`Codex MCP configuration was repaired, but its automatic maintenance setting could not be saved. The migration will retry after VS Code reloads its configuration registry: ${result.settingError.message}`);
    }
    if (result.skillFailures.length && options.notifyWhenChanged) {
      await vscode.window.showWarningMessage(result.skillFailures.join(' '));
    } else if (result.changed && options.notifyWhenChanged) {
      const message = result.settingError
        ? 'BC Dev Toolset updated the Codex MCP configuration. Reload the VS Code window so automatic maintenance can finish, then restart Codex.'
        : 'BC Dev Toolset updated the Codex MCP configuration. Restart Codex to load the current extension version.';
      writeOutput(message);
      await vscode.window.showInformationMessage(message);
    }
    return result;
  } catch (error) {
    writeOutput(`Automatic Codex MCP configuration update failed: ${error.message}`);
    await vscode.window.showWarningMessage(`BC Dev Toolset could not update the Codex MCP configuration: ${error.message}`);
    return { enabled: true, changed: false, error };
  }
}

async function applyCodexMcpConfiguration(context, { repairStaleMicrosoftAl } = {}) {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    throw new Error('BC Dev Toolset runtime could not be resolved.');
  }

  const mcpServerPath = path.join(context.extensionPath, 'mcp-server.js');
  if (!fs.existsSync(mcpServerPath)) {
    throw new Error(`BC Dev Toolset MCP server was not found at ${mcpServerPath}.`);
  }

  const alExtension = vscode.extensions.getExtension('ms-dynamics-smb.al');
  let alLauncherPath;
  let availabilityReason = 'The Microsoft AL Language extension is missing.';
  if (alExtension) {
    try {
      alLauncherPath = discoverAlTool(alExtension.extensionPath, { requireMcp: true });
    } catch (error) {
      availabilityReason = describeMicrosoftAlLauncherFailure(error);
    }
  }
  const alSymbols = detectCodexAlSymbolsServer(alExtension);
  const configPath = getCodexConfigPath();
  const existingContent = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  let repairWarning;
  const microsoftAl = reconcileMicrosoftAlMcpConfig(existingContent, {
    launcherPath: alLauncherPath,
    isStaleStockPath: repairStaleMicrosoftAl && alLauncherPath
      ? (candidate) => {
          try {
            return isMissingStockAlExtension(candidate, alExtension.extensionPath);
          } catch (error) {
            const status = formatCodexMcpFailureStatus(error);
            repairWarning = `The existing Microsoft AL MCP registration was preserved because its previous installation could not be inspected${status}. Check the launcher path and folder permissions in the Codex configuration, then rerun Configure Codex MCP Integration.`;
            return false;
          }
        }
      : undefined
  });
  const alSymbolsContent = alSymbols.discoveryFailed
    ? microsoftAl.content
    : reconcileAlSymbolsMcpConfig(microsoftAl.content, alSymbols.server).content;
  const updatedContent = updateCodexMcpConfigContent(alSymbolsContent, {
    mcpServerPath,
    toolsetPath,
    bridgeStateDirectory: getMcpBridgeStateDirectory(context)
  });
  const agentInstructions = readAgentInstructions();
  const configChanged = writeFileWithBackupIfChanged(getCodexHomePath(), configPath, updatedContent, existingContent);
  const agentsResult = ensureCodexGlobalAgentsInstructions(agentInstructions);
  const skills = await maintainCodexBuiltInSkills(context, true);
  const microsoftAlWarning = microsoftAl.status === 'unavailable'
    ? `Microsoft AL MCP is unavailable. ${availabilityReason} Update or reinstall the Microsoft AL Language extension, reload VS Code, and rerun Configure Codex MCP Integration.`
    : repairWarning;
  if (microsoftAlWarning && !repairStaleMicrosoftAl) writeOutput(microsoftAlWarning);
  if (alSymbols.warning && !repairStaleMicrosoftAl) writeOutput(alSymbols.warning);
  return {
    enabled: true,
    changed: configChanged || agentsResult.changed || skills.changed,
    configPath,
    agentsPath: agentsResult.path,
    microsoftAlWarning,
    alSymbolsWarning: alSymbols.warning,
    skillFailures: skills.failures
  };
}

function detectCodexAlSymbolsServer(alExtension) {
  let server;
  try {
    server = findInstalledAlSymbolsServer();
  } catch (error) {
    const status = formatCodexMcpFailureStatus(error);
    return {
      discoveryFailed: true,
      warning: `The Toolset could not verify the installed AL Dependency MCP package${status}. Its existing Codex registration was preserved. Check the global npm package and rerun Configure Codex MCP Integration.`
    };
  }
  if (!server) return {};
  try {
    if (!alExtension) throw Object.assign(new Error(), { code: 'AL_EXTENSION_MISSING' });
    const alToolPath = discoverAlTool(alExtension.extensionPath, { requireSymbolPackages: true });
    return { server: createAlSymbolsMcpLaunch(server, { alExtensionRoot: alExtension.extensionPath, alToolPath }) };
  } catch (error) {
    const status = formatCodexMcpFailureStatus(error);
    return {
      warning: `The AL Dependency MCP package is installed, but the verified Microsoft ALTool for symbol extraction is unavailable${status}. Update or repair AL Language, reload VS Code, and rerun Configure Codex MCP Integration.`
    };
  }
}

function formatCodexMcpFailureStatus(error) {
  const status = /^[A-Z][A-Z0-9_]{0,40}$/.test(error.code || '') ? error.code
    : Number.isSafeInteger(error.status) ? `exit ${error.status}` : '';
  return status ? ` (${status})` : '';
}

function describeMicrosoftAlLauncherFailure(error) {
  const knownReasons = {
    ENOENT: 'The bundled ALTool executable was not found',
    ALTOOL_MCP_UNSUPPORTED: 'The bundled ALTool does not expose the launchmcpserver command',
    ETIMEDOUT: 'The ALTool check timed out',
    EACCES: 'Access to the ALTool installation was denied',
    EPERM: 'Access to the ALTool installation was denied'
  };
  const reason = Object.hasOwn(knownReasons, error.code)
    ? knownReasons[error.code] : 'The Toolset could not verify the bundled ALTool launcher';
  return `${reason}${formatCodexMcpFailureStatus(error)}.`;
}

function isMissingStockAlExtension(candidate, installedExtensionPath) {
  const installedRoot = authorizeRoot(installedExtensionPath, 'Microsoft AL extension root');
  const extensionsRoot = path.dirname(installedRoot);
  const relative = path.relative(extensionsRoot, candidate);
  const [installationName] = relative.split(path.sep);
  if (!/^ms-dynamics-smb\.al-\d+(?:\.\d+)+(?:-[a-z\d-]+)?$/i.test(installationName)) return false;
  const installation = resolveWithinRoot(extensionsRoot, installationName);
  // The registration's executable must belong to this versioned sibling installation.
  assertWithinRoot(installation, candidate);
  try {
    fs.lstatSync(installation); // nosemgrep -- checks only an authorized direct child of the active extensions directory
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

function getCodexMcpIntegrationSetting() {
  const inspected = getConfiguration().inspect('codexMcpIntegration.enabled');
  return inspected ? inspected.globalValue : undefined;
}

async function setCodexMcpIntegrationSetting(value) {
  codexMcpSettingUpdateInProgress = true;
  try {
    await getConfiguration().update('codexMcpIntegration.enabled', value, vscode.ConfigurationTarget.Global);
  } finally {
    codexMcpSettingUpdateInProgress = false;
  }
}

function formatCodexMcpIntegrationSetting(value) {
  if (value === undefined) {
    return 'undefined (not explicitly configured)';
  }
  return value ? 'enabled' : 'disabled';
}

function getCodexHomePath() {
  if (process.env.CODEX_HOME) {
    return authorizeRoot(process.env.CODEX_HOME, 'Codex home directory');
  }

  const homePath = process.env.USERPROFILE || process.env.HOME;
  if (!homePath) {
    throw new Error('Could not resolve the user profile folder for Codex config.');
  }

  return resolveWithinRoot(authorizeRoot(homePath, 'User profile directory'), '.codex');
}

function getCodexConfigPath() {
  return resolveWithinRoot(getCodexHomePath(), 'config.toml');
}

function getTimestampForFileName() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function writeFileWithBackupIfChanged(authorizedRoot, filePath, content, expectedContent) {
  const validatedPath = assertWithinRoot(authorizedRoot, filePath);
  const currentContent = fs.existsSync(validatedPath) ? fs.readFileSync(validatedPath, 'utf8') : ''; // nosemgrep -- containment checked
  if (currentContent === content) {
    return false;
  }
  function concurrentUpdateError() {
    return Object.assign(new Error('Codex configuration changed during the operation. The Toolset did not replace it. Rerun the Codex MCP integration command after the other update finishes.'), {
      code: 'CODEX_CONFIG_CHANGED'
    });
  }
  if (expectedContent !== undefined && expectedContent !== currentContent) {
    throw concurrentUpdateError();
  }

  fs.mkdirSync(path.dirname(validatedPath), { recursive: true }); // nosemgrep -- validated path is within authorizedRoot
  if (currentContent) {
    const backupPath = assertWithinRoot(authorizedRoot, `${validatedPath}.${getTimestampForFileName()}.bak`);
    fs.writeFileSync(backupPath, currentContent, 'utf8'); // nosemgrep -- containment checked
  }

  const temporaryPath = assertWithinRoot(authorizedRoot, `${validatedPath}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporaryPath, content, 'utf8'); // nosemgrep -- containment checked
    if (expectedContent !== undefined) {
      const latestContent = fs.existsSync(validatedPath) ? fs.readFileSync(validatedPath, 'utf8') : ''; // nosemgrep -- containment checked
      if (latestContent !== currentContent) throw concurrentUpdateError();
    }
    fs.renameSync(temporaryPath, validatedPath); // nosemgrep -- both paths share authorizedRoot
  } catch (error) {
    if (fs.existsSync(temporaryPath)) { // nosemgrep -- containment checked
      fs.unlinkSync(temporaryPath); // nosemgrep -- containment checked
    }
    throw error;
  }

  return true;
}

function ensureCodexGlobalAgentsInstructions(section) {
  const codexHomePath = getCodexHomePath();
  const agentsPath = getCodexGlobalAgentsPath(codexHomePath);
  const currentContent = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const updatedContent = upsertGeneratedMarkdownSection(
    currentContent,
    'bc-dev-toolset-codex-mcp',
    section
  );

  return {
    path: agentsPath,
    changed: writeFileWithBackupIfChanged(codexHomePath, agentsPath, updatedContent)
  };
}

function removeCodexGlobalAgentsInstructions() {
  const codexHomePath = getCodexHomePath();
  const agentsPath = getCodexGlobalAgentsPath(codexHomePath);
  if (!fs.existsSync(agentsPath)) {
    return { path: agentsPath, changed: false };
  }

  const currentContent = fs.readFileSync(agentsPath, 'utf8');
  const updatedContent = removeGeneratedMarkdownSection(currentContent, 'bc-dev-toolset-codex-mcp');
  return {
    path: agentsPath,
    changed: writeFileWithBackupIfChanged(codexHomePath, agentsPath, updatedContent)
  };
}

function getCodexGlobalAgentsPath(codexHomePath) {
  const overridePath = resolveWithinRoot(codexHomePath, 'AGENTS.override.md');
  if (fs.existsSync(overridePath) && fs.readFileSync(overridePath, 'utf8').trim()) {
    return overridePath;
  }

  return resolveWithinRoot(codexHomePath, 'AGENTS.md');
}

function upsertGeneratedMarkdownSection(content, sectionId, sectionContent) {
  const startMarker = `<!-- BEGIN ${sectionId} -->`;
  const endMarker = `<!-- END ${sectionId} -->`;
  const generatedSection = `${startMarker}\n${sectionContent.trimEnd()}\n${endMarker}\n`;
  const source = content || '';
  const startIndex = source.indexOf(startMarker);
  const endIndex = source.indexOf(endMarker);

  if (startIndex >= 0 && endIndex > startIndex) {
    return `${source.slice(0, startIndex)}${generatedSection}${source.slice(endIndex + endMarker.length).replace(/^\r?\n/, '')}`;
  }

  const separator = source.trim() ? (source.endsWith('\n') ? '\n' : '\n\n') : '';
  return `${source}${separator}${generatedSection}`;
}

function removeGeneratedMarkdownSection(content, sectionId) {
  const startMarker = `<!-- BEGIN ${sectionId} -->`;
  const endMarker = `<!-- END ${sectionId} -->`;
  const source = content || '';
  const startIndex = source.indexOf(startMarker);
  const endIndex = source.indexOf(endMarker);
  if (startIndex < 0 || endIndex <= startIndex) {
    return source;
  }

  const before = source.slice(0, startIndex).trimEnd();
  const after = source.slice(endIndex + endMarker.length).trimStart();
  if (!before) {
    return after ? `${after}\n` : '';
  }
  if (!after) {
    return `${before}\n`;
  }
  return `${before}\n\n${after}\n`;
}

function getMcpNodeExecutable() {
  const nodeExecutable = resolveExecutablePath('node');
  if (nodeExecutable && nodeExecutable !== 'node') {
    return nodeExecutable;
  }

  return process.execPath;
}

function getMcpServerVersion(context) {
  const extensionVersion = context.extension.packageJSON.version || 'unknown';
  const settingsRevision = crypto.createHash('sha256').update(JSON.stringify(getEffectiveMcpToolSettings())).digest('hex').slice(0, 16);
  return `${extensionVersion}.${mcpServerDefinitionRevision}.${settingsRevision}`;
}

function getConfiguration() {
  return createConfigurationAccess(
    vscode.workspace.getConfiguration(configurationPrefix),
    vscode.workspace.getConfiguration(legacyConfigurationPrefix),
    vscode.workspace.getConfiguration('dam-pav.bcDevToolset')
  );
}

function getShortcutMode() {
  return getConfiguration().get('shortcuts') || 'None';
}

function getHostHelperFolder() {
  return authorizeRoot(
    getConfiguration().get('hostHelperFolder') || 'C:\\ProgramData\\BcContainerHelper',
    'BC Dev Toolset host helper folder'
  );
}

function getDefaultToolsetPath() {
  const localAppData = process.env.LOCALAPPDATA || process.env.HOME || process.env.USERPROFILE;
  return path.join(localAppData, 'BC-Dev-Toolset', 'toolset');
}

function getToolsetPath() {
  const developmentToolsetPath = getDevelopmentToolsetPath();
  if (developmentToolsetPath) {
    return authorizeRoot(developmentToolsetPath, 'BC Dev Toolset development path');
  }

  const configuredPath = getConfiguration().get('toolsetPath');
  if (configuredPath && configuredPath.trim()) {
    return authorizeRoot(configuredPath, 'BC Dev Toolset installation path');
  }

  return authorizeRoot(getDefaultToolsetPath(), 'BC Dev Toolset installation path');
}

function getValidatedBundledAlToolPath(operationId) {
  try {
    const alExtension = vscode.extensions.getExtension('ms-dynamics-smb.al');
    if (!alExtension) {
      throw new Error('The Microsoft AL Language extension is required to run AL compilation operations.');
    }

    const validatedAlToolPath = discoverAlTool(alExtension.extensionPath);
    writeOutput(`AL extension ${alExtension.packageJSON.version}; ALTool: ${validatedAlToolPath}`);
    return validatedAlToolPath;
  } catch (error) {
    // Let the symbol operation report the prerequisite failure through its normal launcher result.
    if (operationId === 'downloadWorkspaceSymbols') return '';
    throw error;
  }
}

function getDevelopmentToolsetPath() {
  if (!isExtensionDevelopmentMode()) {
    return '';
  }

  const candidatePath = path.resolve(extensionContext.extensionPath, '..');
  return isDevelopmentToolsetPath(candidatePath) ? candidatePath : '';
}

function isExtensionDevelopmentMode() {
  return extensionContext && extensionContext.extensionMode === vscode.ExtensionMode.Development;
}

function isDevelopmentToolsetPath(candidatePath) {
  const packagePath = resolveWithinRoot(candidatePath, 'vscode-extension', 'package.json');
  return fs.existsSync(getOperationMetadataPath(candidatePath)) && // nosemgrep -- derived within candidatePath
    fs.existsSync(getOperationBridgePath(candidatePath)) && // nosemgrep -- derived within candidatePath
    fs.existsSync(packagePath); // nosemgrep -- derived within candidatePath
}

function getOperationMetadataPath(toolsetPath) {
  return resolveWithinRoot(toolsetPath, 'operations', 'operations.json');
}

function getOperationBridgePath(toolsetPath) {
  return resolveWithinRoot(toolsetPath, 'Invoke-BcDevToolsetOperation.ps1');
}

function getMissingRuntimeFiles(toolsetPath) {
  return requiredRuntimeFiles.filter((relativePath) => !fs.existsSync(resolveWithinRoot(toolsetPath, relativePath))); // nosemgrep -- each path is contained by toolsetPath
}

function getMissingBundledRuntimeItems(runtimePath) {
  return [
    ...getMissingRuntimeFiles(runtimePath),
    ...runtimeDirectories.filter((relativePath) => !fs.existsSync(resolveWithinRoot(runtimePath, relativePath))) // nosemgrep -- each path is contained by runtimePath
  ];
}

async function resolveToolsetRuntimePath() {
  await waitForRuntimeSync();

  const configuredToolsetPath = getToolsetPath();
  const missingFiles = getMissingRuntimeFiles(configuredToolsetPath);
  if (missingFiles.length === 0) {
    return configuredToolsetPath;
  }

  await vscode.window.showErrorMessage(
    fs.existsSync(configuredToolsetPath)
      ? `BC Dev Toolset at ${configuredToolsetPath} is missing required runtime files after automatic sync: ${missingFiles.join(', ')}.`
      : `BC Dev Toolset runtime was not installed at ${configuredToolsetPath} by automatic sync.`
  );

  return '';
}

function getWorkspacePath() {
  if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
    throw new Error('Open a workspace or folder before running BC Dev Toolset commands.');
  }

  const workspaceFolder = vscode.workspace.workspaceFolders.find((folder) => path.basename(folder.uri.fsPath) !== '.bcdevtoolset');
  return (workspaceFolder || vscode.workspace.workspaceFolders[0]).uri.fsPath;
}

function getOptionalWorkspacePath() {
  try {
    return getWorkspacePath();
  } catch (error) {
    return '';
  }
}

function getWorkspaceBasePath() {
  if (vscode.workspace.workspaceFile) {
    return path.dirname(vscode.workspace.workspaceFile.fsPath);
  }

  return getWorkspacePath();
}

function getConfigPath() {
  return path.join(getWorkspaceBasePath(), '.bcdevtoolset');
}

function getVisualizationDataPath() {
  return path.join(getConfigPath(), `${getWorkspaceName()}.visualization.json`);
}

function getWorkspaceName() {
  const workspaceFile = getWorkspaceFileName();
  if (workspaceFile) {
    return path.basename(workspaceFile, '.code-workspace');
  }

  return path.basename(getWorkspacePath());
}

function resolveWorkspaceBasePath(value) {
  if (!value || !value.trim()) {
    return '';
  }

  return path.isAbsolute(value) ? value : path.join(getWorkspaceBasePath(), value);
}

function getWorkspaceFileName() {
  return vscode.workspace.workspaceFile ? vscode.workspace.workspaceFile.fsPath : '';
}

function getOptionalWorkspaceFileName() {
  try {
    return getWorkspaceFileName();
  } catch (error) {
    return '';
  }
}

function getOptionalLocalSettingsPath() {
  try {
    const configuredLocalSettingsPath = resolveWorkspaceBasePath(getConfiguration().get('localSettingsPath'));
    return configuredLocalSettingsPath || path.join(getConfigPath(), 'settings.json');
  } catch (error) {
    return '';
  }
}

function getMcpWorkspaceContext() {
  const workspaceFolders = (vscode.workspace.workspaceFolders || []).map((folder) => ({
    name: folder.name,
    path: folder.uri.fsPath,
    uri: folder.uri.toString()
  }));
  const activeAlProjectPath = getActiveAlProjectPath(workspaceFolders.map((folder) => folder.path));
  const appJsonPath = activeAlProjectPath ? path.join(activeAlProjectPath, 'app.json') : '';

  return {
    source: 'vscode',
    workspaceUri: vscode.workspace.workspaceFile
      ? vscode.workspace.workspaceFile.toString()
      : (workspaceFolders[0] && workspaceFolders[0].uri) || '',
    workspacePath: getOptionalWorkspacePath(),
    workspaceFilePath: getOptionalWorkspaceFileName(),
    workspaceBasePath: getOptionalValue(getWorkspaceBasePath),
    localSettingsPath: getOptionalLocalSettingsPath(),
    workspaceFolders,
    activeAlProjectPath,
    appJsonPath: fs.existsSync(appJsonPath) ? appJsonPath : '',
    settings: getMcpWorkspaceSettings()
  };
}

function getOptionalValue(callback) {
  try {
    return callback();
  } catch (error) {
    return '';
  }
}

function getActiveAlProjectPath(workspaceFolderPaths) {
  const firstAppFolder = workspaceFolderPaths.find((folderPath) => fs.existsSync(path.join(folderPath, 'app.json')));
  return firstAppFolder || '';
}

function getMcpWorkspaceSettings() {
  const alConfiguration = vscode.workspace.getConfiguration('al');
  return {
    'al.assemblyProbingPaths': alConfiguration.get('assemblyProbingPaths') || [],
    'al.enableCodeAnalysis': alConfiguration.get('enableCodeAnalysis'),
    'al.enableCodeActions': alConfiguration.get('enableCodeActions'),
    'al.compilationOptions': alConfiguration.get('compilationOptions') || {}
  };
}

function getDefaultLocalSettings() {
  return {
    licenseFile: '',
    certificateFile: '',
    packageOutputPath: '',
    dependenciesPaths: [],
    pageScriptTestHeaded: 'false',
    configurations: getDefaultLocalConfigurations()
  };
}

function getDefaultLocalConfigurations() {
  return [getDefaultLocalConfiguration(), getDefaultLocalConfiguration('Test')];
}

function getDefaultLocalConfiguration(targetType = 'Dev') {
  const workspaceName = getWorkspaceName();
  const isTest = targetType === 'Test';
  return {
    name: isTest ? 'Local Test' : 'Local',
    serverType: 'Container',
    targetType,
    container: `${workspaceName.replace(/ /g, '-')}${isTest ? '-test' : ''}`,
    includeTestToolkit: isTest ? 'true' : 'false',
    authentication: 'UserPassword',
    bcUser: 'admin',
    bcPassword: 'P@ssw0rd',
    sqlBackupPath: '',
    ...(isTest ? { autoRestoreBackup: false } : {}),
    network: '',
    hostIP: '',
    updateHosts: true
  };
}

function provideSettingsCompletionItems(document, position) {
  if (!isBcDevToolsetSettingsDocument(document)) {
    return undefined;
  }

  const completionContext = getMacAddressCompletionContext(document, position);
  if (completionContext) {
    if (!isMacAddressAllowedForCurrentConfiguration(document, position)) {
      return undefined;
    }

    const macAddress = generateLocalMacAddress();
    const item = new vscode.CompletionItem(macAddress, vscode.CompletionItemKind.Value);
    item.detail = 'Random locally administered MAC address';
    item.insertText = completionContext.insertQuotes ? `"${macAddress}"` : macAddress;
    item.range = completionContext.range;
    item.sortText = '0000';
    return [item];
  }

  return undefined;
}

function isBcDevToolsetSettingsDocument(document) {
  const normalizedPath = document.uri.fsPath.replace(/\\/g, '/');
  return normalizedPath.endsWith('/.bcdevtoolset/settings.json') || normalizedPath.endsWith('.code-workspace');
}

function getMacAddressCompletionContext(document, position) {
  const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
  const quotedValueMatch = linePrefix.match(/"macAddress"\s*:\s*"[^"]*$/);
  if (quotedValueMatch) {
    const valueStart = linePrefix.lastIndexOf('"') + 1;
    return {
      insertQuotes: false,
      range: new vscode.Range(position.line, valueStart, position.line, position.character)
    };
  }

  const emptyValueMatch = linePrefix.match(/"macAddress"\s*:\s*$/);
  if (emptyValueMatch) {
    return {
      insertQuotes: true,
      range: new vscode.Range(position, position)
    };
  }

  return undefined;
}

function isMacAddressAllowedForCurrentConfiguration(document, position) {
  const objectContext = getEnclosingJsonObjectContext(document, position);
  if (!objectContext || !isInsideConfigurationsArray(document.getText(), objectContext.start)) {
    return false;
  }

  const serverType = getJsonStringPropertyValue(objectContext.text, 'serverType');
  const network = getJsonStringPropertyValue(objectContext.text, 'network');
  return serverType === 'Container' && network === 'transparent';
}

function getJsonStringPropertyValue(objectText, propertyName) {
  const escapedPropertyName = propertyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const propertyMatch = objectText.match(new RegExp(`"${escapedPropertyName}"\\s*:\\s*"([^"]*)"`));
  return propertyMatch ? propertyMatch[1] : undefined;
}

function getEnclosingJsonObjectContext(document, position) {
  const text = document.getText();
  const offset = document.offsetAt(position);
  const objectStart = findEnclosingObjectStart(text, offset);
  if (objectStart < 0) {
    return undefined;
  }

  const objectEnd = findMatchingObjectEnd(text, objectStart);
  if (objectEnd < 0) {
    return {
      start: objectStart,
      text: text.slice(objectStart, offset)
    };
  }

  return {
    start: objectStart,
    text: text.slice(objectStart, objectEnd + 1)
  };
}

function findEnclosingObjectStart(text, offset) {
  const stack = [];
  let inString = false;
  let escaped = false;

  for (let index = 0; index < offset; index++) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === '\\' && inString) {
      escaped = true;
      continue;
    }

    if (character === '"') {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (character === '{') {
      stack.push(index);
    } else if (character === '}') {
      stack.pop();
    }
  }

  return stack.length > 0 ? stack[stack.length - 1] : -1;
}

function isInsideConfigurationsArray(text, offset) {
  const prefix = text.slice(0, offset);
  const configurationsArrayMatches = Array.from(prefix.matchAll(/"configurations"\s*:\s*\[/g));
  const configurationsArrayMatch = configurationsArrayMatches[configurationsArrayMatches.length - 1];
  if (!configurationsArrayMatch) {
    return false;
  }

  const arrayStart = configurationsArrayMatch.index + configurationsArrayMatch[0].lastIndexOf('[');
  return isArrayOpenAtOffset(text, arrayStart, offset);
}

function isArrayOpenAtOffset(text, arrayStart, offset) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = arrayStart; index < offset; index++) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === '\\' && inString) {
      escaped = true;
      continue;
    }

    if (character === '"') {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (character === '[') {
      depth++;
    } else if (character === ']') {
      depth--;
    }
  }

  return depth > 0;
}

function findMatchingObjectEnd(text, objectStart) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = objectStart; index < text.length; index++) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === '\\' && inString) {
      escaped = true;
      continue;
    }

    if (character === '"') {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (character === '{') {
      depth++;
    } else if (character === '}') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function generateLocalMacAddress() {
  return ['02', ...Array.from(crypto.randomBytes(5), (byte) => byte.toString(16).padStart(2, '0').toUpperCase())].join(':');
}

function ensureDefaultLocalConfiguration(configPath, sharedConfigurations = []) {
  const localPath = resolveWithinRoot(configPath, 'settings.json');
  const createSettings = !fs.existsSync(localPath); // nosemgrep -- fixed settings path is contained by the caller-authorized configuration root
  const localSettings = createSettings
    ? { ...getDefaultLocalSettings(), configurations: [] }
    : JSON.parse(fs.readFileSync(localPath, 'utf8')); // nosemgrep -- fixed settings path is contained by the caller-authorized configuration root
  const configurations = Array.isArray(localSettings.configurations) ? localSettings.configurations : [];
  const shared = Array.isArray(sharedConfigurations) ? sharedConfigurations : [];
  let changed = createSettings || Object.prototype.hasOwnProperty.call(localSettings, 'executeTestsInContainerName');
  delete localSettings.executeTestsInContainerName;
  for (const defaultConfiguration of getDefaultLocalConfigurations()) {
    const combinedConfigurations = [...configurations, ...shared];
    if (combinedConfigurations.some((configuration) => String(configuration.name).toLowerCase() === defaultConfiguration.name.toLowerCase())) {
      continue;
    }
    const conflict = combinedConfigurations.find((configuration) =>
      String(configuration.serverType).toLowerCase() === 'container' &&
      String(configuration.container).toLowerCase() === defaultConfiguration.container.toLowerCase());
    if (conflict) {
      writeOutput(`${defaultConfiguration.name} was not added because container '${defaultConfiguration.container}' is already used by configuration '${conflict.name}'. Existing values were preserved. Review the container names in local or workspace settings and rename the conflicting container or add the intended configuration, then rerun Initialize Workspace.`);
      continue;
    }
    configurations.push(defaultConfiguration);
    changed = true;
  }
  if (changed) {
    localSettings.configurations = configurations;
    fs.writeFileSync(localPath, `${JSON.stringify(localSettings, null, 2)}\n`, 'utf8'); // nosemgrep -- fixed settings path is contained by the caller-authorized configuration root
  }
}

function quotePowerShellArgument(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function getPowerShellTerminalName(powershellExecutable) {
  return `BC Dev Toolset: ${path.basename(powershellExecutable)}`;
}

function isPathLike(value) {
  return path.isAbsolute(value) || value.includes('/') || value.includes('\\');
}

function resolveExecutablePath(executable) {
  if (!executable || !executable.trim()) {
    return executable;
  }

  if (isPathLike(executable)) {
    return executable;
  }

  try {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    const args = [executable];
    const result = childProcess.execFileSync(command, args, { encoding: 'utf8' });
    return result.split(/\r?\n/).find((line) => line.trim()) || executable;
  } catch (error) {
    return executable;
  }
}

function getOperationTerminal(powershellExecutable) {
  const terminalName = getPowerShellTerminalName(powershellExecutable);
  if (!operationTerminal || operationTerminalName !== terminalName) {
    operationTerminal = vscode.window.terminals.find((terminal) => terminal.name === terminalName);
    operationTerminalName = operationTerminal ? terminalName : undefined;
  }

  if (!operationTerminal) {
    const shellPath = resolveExecutablePath(powershellExecutable);
    operationTerminal = vscode.window.createTerminal({
      name: terminalName,
      shellPath,
      shellArgs: ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass']
    });
    operationTerminalName = terminalName;
  }

  operationTerminal.show();
  return operationTerminal;
}

function getRuntimeSyncStateKey(context) {
  const extensionVersion = context.extension.packageJSON.version || 'unknown';
  return `${extensionVersion}.${runtimeToolsetRevision}|${getToolsetPath()}`;
}

async function syncRuntimeToolsetAfterExtensionUpdate(context) {
  if (isExtensionDevelopmentMode()) {
    return;
  }

  const syncStateKey = getRuntimeSyncStateKey(context);
  if (context.globalState.get('runtimeToolsetSyncedForExtension') === syncStateKey && getMissingRuntimeFiles(getToolsetPath()).length === 0) {
    return;
  }

  try {
    await syncRuntimeToolsetQuietly();
    await context.globalState.update('runtimeToolsetSyncedForExtension', syncStateKey);
  } catch (error) {
    writeOutput(`Automatic runtime toolset update failed: ${error.message}`);
    vscode.window.showWarningMessage('BC Dev Toolset runtime update failed. Operations may be unavailable until automatic sync succeeds.');
  }
}

async function waitForRuntimeSync() {
  if (!runtimeSyncPromise) {
    return;
  }

  await runtimeSyncPromise;
}

async function syncRuntimeToolsetQuietly() {
  const toolsetPath = getToolsetPath();
  const bundledRuntimePath = getBundledRuntimePath();

  const missingBundledRuntimeItems = getMissingBundledRuntimeItems(bundledRuntimePath);
  if (missingBundledRuntimeItems.length > 0) {
    throw new Error(`Bundled runtime folder is incomplete: ${missingBundledRuntimeItems.join(', ')}.`);
  }

  writeOutput(`Synchronizing BC Dev Toolset runtime at ${toolsetPath} from bundled extension assets.`);

  fs.mkdirSync(toolsetPath, { recursive: true });
  copyRuntimeFile(bundledRuntimePath, toolsetPath, 'README.md');
  copyRuntimeFile(bundledRuntimePath, toolsetPath, 'Invoke-BcDevToolsetOperation.ps1');
  for (const runtimeDirectory of runtimeDirectories) {
    copyRuntimeDirectory(bundledRuntimePath, toolsetPath, runtimeDirectory);
  }

  const missingRuntimeFiles = getMissingRuntimeFiles(toolsetPath);
  if (missingRuntimeFiles.length > 0) {
    throw new Error(`Runtime sync did not install required files: ${missingRuntimeFiles.join(', ')}.`);
  }
}

function getBundledRuntimePath() {
  return path.join(extensionContext.extensionPath, 'runtime');
}

function copyRuntimeFile(sourceRoot, targetRoot, relativePath) {
  const sourcePath = resolveWithinRoot(sourceRoot, relativePath);
  const targetPath = resolveWithinRoot(targetRoot, relativePath);

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);
}

function copyRuntimeDirectory(sourceRoot, targetRoot, relativePath) {
  const sourcePath = resolveWithinRoot(sourceRoot, relativePath);
  const targetPath = resolveWithinRoot(targetRoot, relativePath);
  const temporaryTargetPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;

  fs.rmSync(temporaryTargetPath, { recursive: true, force: true });
  copyDirectoryRecursive(sourcePath, temporaryTargetPath);
  fs.rmSync(targetPath, { recursive: true, force: true });
  fs.renameSync(temporaryTargetPath, targetPath);
}

function copyDirectoryRecursive(sourcePath, targetPath) {
  fs.mkdirSync(targetPath, { recursive: true });

  for (const entry of fs.readdirSync(sourcePath, { withFileTypes: true })) {
    const sourceEntryPath = resolveWithinRoot(sourcePath, entry.name);
    const targetEntryPath = resolveWithinRoot(targetPath, entry.name);

    if (entry.isDirectory()) {
      copyDirectoryRecursive(sourceEntryPath, targetEntryPath);
      continue;
    }

    fs.copyFileSync(sourceEntryPath, targetEntryPath);
  }
}

function writeOutput(message) {
  if (!outputChannel) {
    return;
  }

  outputChannel.appendLine(message);
}

async function openLocalSettingsJson() {
  const configPath = authorizeRoot(getConfigPath(), 'BC Dev Toolset configuration directory');
  const localPath = resolveWithinRoot(configPath, 'settings.json');

  fs.mkdirSync(configPath, { recursive: true });
  ensureDefaultLocalConfiguration(configPath, getConfiguration().get('configurations') || []);

  await vscode.window.showTextDocument(vscode.Uri.file(localPath));
}

async function showHelp() {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    return;
  }

  const readmePath = resolveWithinRoot(toolsetPath, 'README.md');
  if (!fs.existsSync(readmePath)) { // nosemgrep -- fixed path is contained by the authorized toolset root
    await vscode.window.showErrorMessage(`BC Dev Toolset help was not found at ${readmePath}.`);
    return;
  }

  await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(readmePath));
}

async function showObjectIdRangeVisualizationData() {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    return;
  }

  const htmlPath = path.join(toolsetPath, 'visualization', 'WorkspaceAnalysis.html');
  const dataPath = getVisualizationDataPath();

  if (!fs.existsSync(htmlPath)) {
    await vscode.window.showErrorMessage(`WorkspaceAnalysis.html was not found at ${htmlPath}.`);
    return;
  }

  if (!fs.existsSync(dataPath)) {
    const selection = await vscode.window.showWarningMessage(
      `Visualization data was not found at ${dataPath}.`,
      'Prepare Data'
    );
    if (selection === 'Prepare Data') {
      await runOperationById('prepareObjectIdRangeVisualizationData');
    }
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'bcDevToolsetWorkspaceAnalysis',
    'BC Dev Toolset Workspace Analysis',
    vscode.ViewColumn.One,
    {
      enableScripts: true
    }
  );

  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  const injectedDataScript = `<script>window.bcDevToolsetData = ${JSON.stringify(data).replace(/</g, '\\u003c')};</script>`;
  const html = fs.readFileSync(htmlPath, 'utf8').replace('</head>', `${injectedDataScript}\n</head>`);
  panel.webview.html = html;
}

function writeJsonIfMissing(authorizedRoot, filePath, value) {
  const validatedPath = assertWithinRoot(authorizedRoot, filePath);
  if (fs.existsSync(validatedPath)) { // nosemgrep -- containment checked against authorizedRoot
    return;
  }

  fs.writeFileSync(validatedPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8'); // nosemgrep -- containment checked against authorizedRoot
}

async function runOperation() {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    return;
  }

  const operations = getOperations(toolsetPath);
  const categories = Array.from(new Set(operations.map((operation) => operation.category)));
  const pickedCategory = await vscode.window.showQuickPick(
    categories.map((category) => ({
      label: category,
      description: `${operations.filter((operation) => operation.category === category).length} operations`
    })),
    { placeHolder: 'Select a BC Dev Toolset operation category' }
  );

  if (!pickedCategory) {
    return;
  }

  const filteredOperations = operations.filter((operation) => operation.category === pickedCategory.label);
  const pickedOperation = await vscode.window.showQuickPick(
    filteredOperations.map((operation) => ({
      label: operation.title,
      detail: operation.id,
      operation
    })),
    { placeHolder: `Select a ${pickedCategory.label} operation` }
  );

  if (!pickedOperation) {
    return;
  }

  return executeOperation(pickedOperation.operation, toolsetPath);
}

async function runOperationById(operationId) {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    return;
  }

  const operation = getOperations(toolsetPath).find((candidate) => candidate.id === operationId);
  if (!operation) {
    await vscode.window.showErrorMessage(`BC Dev Toolset operation '${operationId}' was not found.`);
    return;
  }

  return executeOperation(operation, toolsetPath);
}

async function runOperationByIdForMcp(operationId, options = {}) {
  const toolsetPath = await resolveToolsetRuntimePath();
  if (!toolsetPath) {
    throw new Error('BC Dev Toolset runtime could not be resolved.');
  }

  const operation = getOperations(toolsetPath).find((candidate) => candidate.id === operationId);
  if (!operation) {
    throw new Error(`BC Dev Toolset operation '${operationId}' was not found.`);
  }

  return executeOperationInTerminalForMcp(operation, toolsetPath, options);
}

function getOperations(toolsetPath) {
  return JSON.parse(fs.readFileSync(getOperationMetadataPath(toolsetPath), 'utf8'));
}

async function selectAlTestCodeunits() {
  try {
    return await pickTestCodeunits(vscode, getWorkspaceBasePath(), getOptionalLocalSettingsPath());
  } catch (error) {
    await vscode.window.showErrorMessage(`BC Dev Toolset: Select AL test codeunits. ${error.message} No test operation was started.`);
    return undefined;
  }
}

async function executeOperation(operation, toolsetPath) {
  if (['configureCuratedSkillsAccessToken', 'removeCuratedSkillsAccessToken', 'checkCuratedSkillsAccess'].includes(operation.command)) {
    try {
      return await vscode.commands.executeCommand(`bcDevToolset.${operation.command}`) !== false;
    } catch {
      const state = operation.command === 'checkCuratedSkillsAccess'
        ? 'No checkout, adapter or credential changes were requested.'
        : 'The credential storage outcome is unknown. Check the configured repository and inspect access before changing its stored token again.';
      await vscode.window.showErrorMessage(`BC Dev Toolset: ${operation.title} could not complete. ${state} Reload VS Code and use Check Curated Skills Access. No automatic retry was performed.`);
      return false;
    }
  }

  if (operation.command === 'updateCuratedSkills' || operation.command === 'showCuratedSkillsStatus') {
    try {
      return await vscode.commands.executeCommand(`bcDevToolset.${operation.command}`) !== false;
    } catch {
      const recovery = operation.command === 'updateCuratedSkills'
        ? 'Maintenance may have partially completed. Run Show Curated Skills Status and inspect the configured checkout and personal adapters before retrying. Verify the bcDevToolset.curatedSkillsRepositoryUrl and bcDevToolset.curatedSkillsPath User settings.'
        : 'The status report could not be opened. Reload the VS Code window and retry Show Curated Skills Status. No maintenance was started by this command.';
      await vscode.window.showErrorMessage(`BC Dev Toolset: ${operation.title} could not complete. ${recovery}`);
      return false;
    }
  }

  if (operation.command === 'updateBcQuality' || operation.command === 'showBcQualityStatus') {
    try {
      await vscode.commands.executeCommand(`bcDevToolset.${operation.command}`);
    } catch {
      const recovery = operation.command === 'updateBcQuality'
        ? 'Maintenance may have partially completed. Run Show BCQuality Status to inspect the current state and verify the bcDevToolset.bcQualityPath User setting before retrying.'
        : 'The status report could not be opened. Reload the VS Code window and retry Show BCQuality Status. No maintenance was started by this command.';
      await vscode.window.showErrorMessage(`BC Dev Toolset: ${operation.title} could not complete. ${recovery}`);
      return false;
    }
    return true;
  }

  if (operation.command === 'showHelp') {
    await showHelp();
    return;
  }

  if (operation.command === 'openLocalSettingsJson') {
    await openLocalSettingsJson();
    return;
  }

  if (operation.command === 'selectAlTestCodeunits') {
    await selectAlTestCodeunits();
    return;
  }

  if (operation.command === 'configureCodexMcp') {
    return configureCodexMcp();
  }

  if (operation.command === 'disableCodexMcp') {
    return disableCodexMcp();
  }

  if (operation.command === 'configureMcpTools') {
    await configureMcpTools();
    return;
  }

  if (operation.command === 'signInBcData') {
    await signInBcData();
    return;
  }

  if (operation.command === 'showMcpStatus') {
    await showMcpStatus();
    return;
  }

  if (operation.command === 'showObjectIdRangeVisualizationData') {
    await showObjectIdRangeVisualizationData();
    return;
  }

  if (!operation.script) {
    await vscode.window.showErrorMessage(`BC Dev Toolset operation '${operation.id}' cannot be run by this extension.`);
    return;
  }

  let codeunitIds;
  if (operation.id === 'invokeTests') {
    const scope = await vscode.window.showInformationMessage(
      'Do you want to select test codeunits to run? Select No to run all the tests. (y/N)',
      { modal: true }, 'Yes', 'No'
    );
    if (scope === undefined) return;
    if (scope === 'Yes') {
      codeunitIds = await selectAlTestCodeunits();
      if (codeunitIds === undefined) return;
    }
  }
  const { command, powershellExecutable } = buildOperationTerminalCommand(operation, toolsetPath, { nonInteractive: false, codeunitIds });

  bcDataRuntime?.invalidate();
  const terminal = getOperationTerminal(powershellExecutable);
  terminal.sendText(command);
}

async function executeOperationInTerminalForMcp(operation, toolsetPath, options = {}) {
  if (!operation.script) {
    throw new Error(`BC Dev Toolset operation '${operation.id}' cannot be run by this extension.`);
  }

  bcDataRuntime?.invalidate();
  const capture = createMcpCapturePaths();
  const session = getOrCreateMcpPromptSession(capture.sessionId);
  session.operationId = operation.id;
  session.operationTitle = operation.title;
  session.codeunitIds = options.codeunitIds;
  session.promptAnswers = normalizeMcpPromptAnswers(options.promptAnswers);
  touchMcpPromptSession(session);
  const { command, powershellExecutable } = buildOperationTerminalCommand(operation, toolsetPath, {
    nonInteractive: false,
    includeMcpCapture: true,
    transcriptPath: capture.transcriptPath,
    resultPath: capture.resultPath,
    reportPath: capture.reportPath,
    mcpSessionId: capture.sessionId,
    remotingInputs: operation.id === 'configureWinRm' ? options.promptAnswers : undefined,
    backupInputs: operation.id === 'backupBcDatabases' ? options.promptAnswers : undefined,
    codeunitIds: options.codeunitIds,
    workspacePath: options.workspacePath,
    workspaceFile: options.workspaceFile,
    localSettingsPath: options.localSettingsPath
  });
  const terminal = getOperationTerminal(powershellExecutable);
  const terminalName = getPowerShellTerminalName(powershellExecutable);
  session.terminalName = terminalName;
  session.capture = capture;
  touchMcpPromptSession(session);
  const shellIntegration = await waitForTerminalShellIntegration(terminal, 3000);

  if (!shellIntegration) {
    terminal.sendText(command);
    if (['invokeTests', 'invokeCompatibilityTests'].includes(operation.id)) {
      void monitorMcpTestCapture(operation, terminalName, capture, options, session);
      return getMcpPromptSessionSnapshot(session);
    }
    return waitForMcpCaptureResult(operation, terminalName, capture, options);
  }

  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number.isFinite(Number(process.env.BCDEVTOOLSET_MCP_TERMINAL_TIMEOUT_MS))
        ? Number(process.env.BCDEVTOOLSET_MCP_TERMINAL_TIMEOUT_MS)
        : 60 * 60 * 1000);
  const execution = shellIntegration.executeCommand(command);
  const outputParts = [];
  const readPromise = readTerminalExecutionOutput(execution, outputParts);
  if (['invokeTests', 'invokeCompatibilityTests'].includes(operation.id)) {
    void monitorMcpTestCapture(operation, terminalName, capture, { timeoutMs }, session, readPromise);
    return getMcpPromptSessionSnapshot(session);
  }
  const captureResult = await waitForMcpCaptureResult(operation, terminalName, capture, { timeoutMs });
  await waitForTerminalReadToSettle(readPromise, 2000);
  return captureResult;
}

async function monitorMcpTestCapture(operation, terminalName, capture, options, session, readPromise) {
  try {
    await waitForMcpCaptureResult(operation, terminalName, capture, options);
    if (readPromise) {
      await waitForTerminalReadToSettle(readPromise, 2000);
    }
  } catch (error) {
    session.status = 'failed';
    session.completedAt = new Date().toISOString();
    session.result = { output: `MCP test capture failed: ${error.message}` };
    touchMcpPromptSession(session);
    writeOutput(session.result.output);
  }
}

function buildOperationTerminalCommand(operation, toolsetPath, options = {}) {
  const workspacePath = options.workspacePath || getWorkspacePath();
  const bridgePath = getOperationBridgePath(toolsetPath);
  const powershellExecutable = operation.powerShellExecutable || getConfiguration().get('powershellExecutable') || 'pwsh';
  const workspaceFile = options.workspaceFile || getWorkspaceFileName();
  const configPath = getConfigPath();
  const localSettingsPath = options.localSettingsPath || resolveWorkspaceBasePath(getConfiguration().get('localSettingsPath')) || path.join(configPath, 'settings.json');
  const localSettingsArguments = ` -LocalSettingsPath ${quotePowerShellArgument(localSettingsPath)}`;
  const workspaceFileArguments = workspaceFile
    ? ` -WorkspaceFile ${quotePowerShellArgument(workspaceFile)}`
    : '';
  const alToolArguments = operationsRequiringAlTool.has(operation.id)
    ? ` -ValidatedAlToolPath ${quotePowerShellArgument(getValidatedBundledAlToolPath(operation.id))}`
    : '';

  const operationInvocation =
    `& ${quotePowerShellArgument(bridgePath)}` +
    ` -Operation ${quotePowerShellArgument(operation.id)}` +
    ` -WorkspacePath ${quotePowerShellArgument(workspacePath)}` +
    workspaceFileArguments +
    localSettingsArguments +
    alToolArguments +
    (options.nonInteractive ? ' -NonInteractive' : '');
  const operationCommand = operation.id === 'initPrerequisites'
    ? '$bcDevToolsetPreviousAlSymbolsContext = $env:BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT; ' +
      `try { ${buildOptionalAlSymbolsTerminalEnvironment()}${operationInvocation} } ` +
      'finally { $env:BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT = $bcDevToolsetPreviousAlSymbolsContext }'
    : operationInvocation;

  const remotingEnvironment = `$env:BCDEVTOOLSET_REMOTING_INPUTS = ${quotePowerShellArgument(options.mcpSessionId && operation.id === 'configureWinRm' ? JSON.stringify(options.remotingInputs || {}) : '')}; `;
  const backupEnvironment = `$env:BCDEVTOOLSET_BACKUP_INPUTS = ${quotePowerShellArgument(options.mcpSessionId && operation.id === 'backupBcDatabases' ? JSON.stringify(options.backupInputs || {}) : '')}; `;
  const testCodeunitEnvironment = operation.id === 'invokeTests' && options.codeunitIds !== undefined
    ? `$env:BCDEVTOOLSET_TEST_CODEUNIT_IDS = ${quotePowerShellArgument(JSON.stringify(options.codeunitIds))}; `
    : '$env:BCDEVTOOLSET_TEST_CODEUNIT_IDS = $null; ';
  const mcpPromptEnvironment = options.mcpSessionId
    ? [
        `$env:BCDEVTOOLSET_MCP_SESSION_ID = ${quotePowerShellArgument(options.mcpSessionId)}`,
        `$env:BCDEVTOOLSET_MCP_PROMPT_URL = ${quotePowerShellArgument(`${mcpBridgeUrl}/prompt/request`)}`,
        `$env:BCDEVTOOLSET_MCP_PROMPT_TOKEN = ${quotePowerShellArgument(mcpBridgeToken)}`,
        `$env:BCDEVTOOLSET_MCP_PROMPT_BINDING = ${quotePowerShellArgument(JSON.stringify({ protocolVersion: bridgeIdentity.protocolVersion, instanceId: mcpBridgeInstanceId, extensionHostPid: process.pid }))}`,
        `$env:BCDEVTOOLSET_MCP_REPORT_PATH = ${quotePowerShellArgument(options.reportPath || '')}`
      ].join('; ') + '; '
    : [
        '$env:BCDEVTOOLSET_MCP_SESSION_ID = $null',
        '$env:BCDEVTOOLSET_MCP_PROMPT_URL = $null',
        '$env:BCDEVTOOLSET_MCP_PROMPT_TOKEN = $null',
        '$env:BCDEVTOOLSET_MCP_PROMPT_BINDING = $null',
        '$env:BCDEVTOOLSET_MCP_REPORT_PATH = $null'
      ].join('; ') + '; ';

  const command =
    `$env:BCDEVTOOLSET_SHORTCUTS = ${quotePowerShellArgument(getShortcutMode())}; ` +
    `$env:BCDEVTOOLSET_HOST_HELPER_FOLDER = ${quotePowerShellArgument(getHostHelperFolder())}; ` +
    mcpPromptEnvironment +
    remotingEnvironment +
    backupEnvironment +
    testCodeunitEnvironment +
    (options.includeMcpCapture
      ? buildMcpCapturedPowerShellCommand(operationCommand, options.transcriptPath, options.resultPath)
      : options.includeMcpExitMarker
        ? `try { ${operationCommand}; $bcDevToolsetMcpExitCode = if ($?) { 0 } else { 1 } } catch { Write-Error $_; $bcDevToolsetMcpExitCode = 1 }; Write-Host ${quotePowerShellArgument('__BCDEVTOOLSET_MCP_EXIT_CODE__')} $bcDevToolsetMcpExitCode`
      : operationCommand);

  return { command, powershellExecutable };
}

function buildOptionalAlSymbolsTerminalEnvironment() {
  const alExtension = vscode.extensions.getExtension('ms-dynamics-smb.al');
  let alToolPath;
  if (alExtension) {
    try {
      alToolPath = discoverAlTool(alExtension.extensionPath, { requireSymbolPackages: true });
    } catch {
      // The optional setup reports launcher verification failure if selected.
    }
  }
  const globalStorage = extensionContext?.globalStorageUri?.fsPath;
  const editorProfileRoot = globalStorage ? path.dirname(path.dirname(globalStorage)) : undefined;
  const context = {
    initiatingUserSid: null,
    copilotHome: process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'),
    workspaceRoot: getWorkspaceBasePath(),
    editorProfileRoot,
    alExtensionRoot: alExtension?.extensionPath,
    alToolPath
  };
  const contextJson = quotePowerShellArgument(JSON.stringify(context));
  return `$bcDevToolsetAlSymbols = ConvertFrom-Json -InputObject ${contextJson}; ` +
    '$bcDevToolsetAlSymbols.initiatingUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
    '$env:BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $bcDevToolsetAlSymbols -Compress))); ';
}

function buildMcpCapturedPowerShellCommand(operationCommand, transcriptPath, resultPath) {
  const quotedTranscriptPath = quotePowerShellArgument(transcriptPath);
  const quotedResultPath = quotePowerShellArgument(resultPath);
  return [
    `$bcDevToolsetMcpTranscriptPath = ${quotedTranscriptPath}`,
    `$bcDevToolsetMcpResultPath = ${quotedResultPath}`,
    '$bcDevToolsetMcpExitCode = 1',
    '$bcDevToolsetMcpError = $null',
    'try {',
    '  Start-Transcript -Path $bcDevToolsetMcpTranscriptPath -Force | Out-Null',
    `  try { ${operationCommand}; $bcDevToolsetMcpExitCode = if ($?) { 0 } else { 1 } } catch { $bcDevToolsetMcpError = $_.Exception.Message; Write-Error $_; $bcDevToolsetMcpExitCode = 1 }`,
    '} finally {',
    '  try { Stop-Transcript | Out-Null } catch {}',
    '  [pscustomobject]@{ exitCode = $bcDevToolsetMcpExitCode; error = $bcDevToolsetMcpError } | ConvertTo-Json -Compress | Set-Content -LiteralPath $bcDevToolsetMcpResultPath -Encoding UTF8',
    '}'
  ].join('; ');
}

function createMcpCapturePaths() {
  const temporaryRoot = authorizeRoot(os.tmpdir(), 'Operating system temporary directory');
  const directoryPath = resolveWithinRoot(temporaryRoot, 'bc-dev-toolset-mcp');
  fs.mkdirSync(directoryPath, { recursive: true });
  const id = crypto.randomUUID();
  return {
    sessionId: id,
    transcriptPath: resolveWithinRoot(directoryPath, `${id}.transcript.txt`),
    resultPath: resolveWithinRoot(directoryPath, `${id}.result.json`),
    reportPath: resolveWithinRoot(directoryPath, `${id}.report.json`)
  };
}

async function waitForMcpCaptureResult(operation, terminalName, capture, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60 * 60 * 1000;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = readMcpCaptureResult(operation, terminalName, capture);
    if (result) {
      const session = getOrCreateMcpPromptSession(capture.sessionId);
      session.status = result.status;
      session.completedAt = new Date().toISOString();
      session.result = result;
      touchMcpPromptSession(session);
      return result;
    }

    const session = mcpPromptSessions.get(capture.sessionId);
    if (session && session.status === 'waiting_for_input') {
      return {
        status: 'waiting_for_input',
        operationId: operation.id,
        operationTitle: operation.title,
        terminalName,
        sessionId: capture.sessionId,
        prompt: session.prompt,
        exitCode: null,
        exitCodeSource: 'mcp-prompt',
        timedOut: false,
        outputAvailable: fs.existsSync(capture.transcriptPath),
        output: cleanPowerShellTranscript(readTextFileIfExists(capture.transcriptPath))
      };
    }

    await delay(500);
  }

  const timeoutResult = {
    status: 'timeout',
    operationId: operation.id,
    operationTitle: operation.title,
    terminalName,
    exitCode: null,
    exitCodeSource: 'mcp-capture-timeout',
    timedOut: true,
    outputAvailable: fs.existsSync(capture.transcriptPath),
    output: cleanPowerShellTranscript(readTextFileIfExists(capture.transcriptPath)) || 'The terminal operation did not finish before the MCP timeout.'
  };
  const session = getOrCreateMcpPromptSession(capture.sessionId);
  session.status = timeoutResult.status;
  session.completedAt = new Date().toISOString();
  session.result = timeoutResult;
  touchMcpPromptSession(session);
  return timeoutResult;
}

function readMcpCaptureResult(operation, terminalName, capture) {
  const resultText = readTextFileIfExists(capture.resultPath);
  const transcriptPath = assertMcpCapturePath(capture.transcriptPath);
  if (!resultText) {
    return undefined;
  }

  const result = JSON.parse(resultText.replace(/^\uFEFF/, ''));
  const output = cleanPowerShellTranscript(readTextFileIfExists(transcriptPath));
  const operationReport = readJsonFileIfExists(capture.reportPath);
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 1;
  return {
    status: exitCode === 0 ? 'completed' : 'failed',
    operationId: operation.id,
    operationTitle: operation.title,
    terminalName,
    exitCode,
    exitCodeSource: 'mcp-capture-file',
    timedOut: false,
    outputAvailable: true,
    output: result.error ? cleanPowerShellTranscript(`${output}\n\nError: ${result.error}`) : output,
    operationReport
  };
}

function readJsonFileIfExists(filePath) {
  if (!filePath) {
    return undefined;
  }
  const value = readTextFileIfExists(filePath);
  if (!value) {
    return undefined;
  }
  try {
    return JSON.parse(value.replace(/^\uFEFF/, ''));
  } catch (error) {
    writeOutput(`Failed to parse MCP operation report ${assertMcpCapturePath(filePath)}: ${error.message}`);
    return undefined;
  }
}

function readTextFileIfExists(filePath) {
  const validatedPath = assertMcpCapturePath(filePath);
  // validatedPath is normalized and confined to the extension-owned MCP capture root.
  return fs.existsSync(validatedPath) ? fs.readFileSync(validatedPath, 'utf8') : ''; // nosemgrep
}

function assertMcpCapturePath(filePath) {
  return assertWithinRoot(resolveWithinRoot(os.tmpdir(), 'bc-dev-toolset-mcp'), filePath);
}

function cleanPowerShellTranscript(value) {
  return redactContainerHelperCommandLines(stripAnsi(String(value || '')))
    .replace(/\*{10,}\s*\nWindows PowerShell transcript start[\s\S]*?Transcript started, output file is .*\n/i, '')
    .replace(/\*{10,}\s*\nWindows PowerShell transcript end[\s\S]*$/i, '')
    .trim();
}

function delay(timeoutMs) {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

function getMcpExitCodeFromTerminalOutput(output) {
  const match = String(output).match(/__BCDEVTOOLSET_MCP_EXIT_CODE__\s+(-?\d+)/);
  return match ? Number(match[1]) : undefined;
}

function removeMcpExitCodeFromTerminalOutput(output) {
  return String(output)
    .replace(/\s*__BCDEVTOOLSET_MCP_EXIT_CODE__\s+-?\d+\s*/g, '\n')
    .trim();
}

function isSuccessfulOperationOutput(output) {
  const text = String(output || '');
  if (/(\bfailed\b|\berror\b|exception|timed out)/i.test(text)) {
    return false;
  }

  return /Running BC Dev Toolset operation:/i.test(text) &&
    /Operation ID:/i.test(text) &&
    /(!{4,}\s*DONE\s*!{4,}|Active license information|Current installed BcContainerHelper version|Docker Client Version)/i.test(text);
}

function waitForTerminalShellIntegration(terminal, timeoutMs) {
  if (terminal.shellIntegration) {
    return Promise.resolve(terminal.shellIntegration);
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      subscription.dispose();
      resolve(terminal.shellIntegration);
    }, timeoutMs);

    const subscription = vscode.window.onDidChangeTerminalShellIntegration((event) => {
      if (event.terminal === terminal) {
        clearTimeout(timeout);
        subscription.dispose();
        resolve(event.shellIntegration);
      }
    });
  });
}

async function readTerminalExecutionOutput(execution, outputParts) {
  try {
    for await (const data of execution.read()) {
      outputParts.push(data);
    }
  } catch (error) {
    outputParts.push(`\nFailed to read terminal output: ${error.message}`);
  }
}

function waitForTerminalExecutionEnd(execution, timeoutMs) {
  return Promise.race([
    waitForTerminalExecutionEndEvent(execution),
    waitForTerminalExecutionExitCode(execution),
    new Promise((resolve) => setTimeout(() => resolve({ exitCode: null, timedOut: true }), timeoutMs))
  ]);
}

function waitForTerminalExecutionEndEvent(execution) {
  return new Promise((resolve) => {
    const subscription = vscode.window.onDidEndTerminalShellExecution((event) => {
      if (event.execution === execution) {
        subscription.dispose();
        resolve({
          exitCode: typeof event.exitCode === 'number' ? event.exitCode : null,
          timedOut: false
        });
      }
    });
  });
}

async function waitForTerminalExecutionExitCode(execution) {
  try {
    const exitCode = await execution.exitCode;
    return {
      exitCode: typeof exitCode === 'number' ? exitCode : null,
      timedOut: false
    };
  } catch (error) {
    return {
      exitCode: null,
      timedOut: false
    };
  }
}

function waitForTerminalReadToSettle(readPromise, timeoutMs) {
  return Promise.race([
    readPromise,
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

function stripAnsi(value) {
  return String(value).replace(/\x1b\[[0-9;]*m/g, '');
}

module.exports = {
  activate,
  deactivate
};
