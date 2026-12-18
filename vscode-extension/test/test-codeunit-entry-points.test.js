const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { BcQualityFiles } = require('../bcquality-files');
const { assertWithinRoot, authorizeRoot, resolveWithinRoot } = require('../path-security');
const selection = require('../test-codeunit-selection');

const extensionRoot = authorizeRoot(path.resolve(__dirname, '..'), 'Extension source root');
const source = fs.readFileSync(resolveWithinRoot(extensionRoot, 'extension.js'), 'utf8'); // nosemgrep -- The fixed filename is contained by the authorized extension root.
const operation = { id: 'invokeTests', title: 'Run AL test tool tests', script: 'operations/Invoke-Tests.ps1' };
const testScopeQuestion = 'Do you want to select test codeunits to run? Select No to run all the tests. (y/N)';

async function createMissingFolderWorkspace(t) {
  const tempRoot = authorizeRoot(os.tmpdir(), 'Temporary fixture parent');
  const prefix = resolveWithinRoot(tempRoot, 'bcdevtoolset-missing-test-folder-');
  const root = assertWithinRoot(tempRoot, await fs.promises.mkdtemp(prefix)); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename -- fixed prefix is confined to the authorized OS temporary parent
  const files = new BcQualityFiles(root);
  t.after(() => files.rm(root, { recursive: true, force: true }));
  const workspace = {
    workspaceFolders: [
      { name: 'BCQuality reference', uri: { scheme: 'file', fsPath: root } },
      { name: 'BCQuality reference', uri: { scheme: 'file', fsPath: resolveWithinRoot(root, 'missing-reference') } }
    ]
  };
  await files.writeFile(resolveWithinRoot(root, 'app.json'), JSON.stringify({
    id: '00000000-0000-0000-0000-000000000001', name: 'Payroll Tests', application: '27.0.0.0'
  }));
  await files.writeFile(resolveWithinRoot(root, 'Codeunits.al'), 'codeunit 60990 PayrollTest { Subtype = Test; }');
  return { root, files, workspace };
}

function loadExtensionFunction(name, dependencies) {
  const functions = source.matchAll(/^(?:async )?function (\w+)\([^]*?^}/gm);
  const definition = functions.find(match => match[1] === name)?.[0];
  assert.ok(definition, `Expected extension function ${name}`);
  return vm.runInNewContext(`(${definition})`, dependencies);
}

test('the extension rejects unauthenticated, mismatched and disabled AL debugger requests before dispatch', async () => {
  const name = 'bc_dev_toolset_al_debug_start';
  const calls = [];
  const replies = [];
  const result = { isError: false, structuredContent: { status: 'started' } };
  let enabled = false;
  const handle = loadExtensionFunction('handleMcpBridgeRequest', {
    mcpBridgeToken: 'test-token',
    readRequestBody: async request => request.body,
    validateMcpBridgeBinding: body => body.binding === 'valid-binding' ? '' : 'MCP bridge identity mismatch.',
    alDebugTools: [{ name }],
    alDebugError: (category, message) => ({ isError: true, structuredContent: { error: { category, message } } }),
    getEffectiveMcpToolSettings: () => ({ [name]: enabled }),
    alDebugRuntime: { async call(tool, args) { calls.push([tool, args]); return result; } },
    writeMcpBridgeResponse: (_response, status, payload) => replies.push({ status, payload })
  });
  const request = (authorization, binding) => handle({
    method: 'POST', url: '/al-debug-call', headers: { authorization }, body: { name, binding, arguments: {} }
  }, {});
  await request('Bearer wrong-token', 'valid-binding');
  await request('Bearer test-token', 'wrong-binding');
  await request('Bearer test-token', 'valid-binding');
  assert.deepEqual(replies.map(reply => reply.status), [401, 409, 403]);
  assert.equal(replies[2].payload.isError, true);
  assert.match(replies[2].payload.structuredContent.error.message, /Enable it in Configure MCP Tools/i);
  assert.deepEqual(calls, []);
  enabled = true;
  await request('Bearer test-token', 'valid-binding');
  assert.deepEqual(replies.at(-1), { status: 200, payload: result });
  assert.deepEqual(calls, [[name, {}]]);
});

function mockManualTestCommand({ decision, select }) {
  const calls = { prompts: [], picker: 0, launches: [] };
  const execute = loadExtensionFunction('executeOperation', {
    vscode: { window: { showInformationMessage: async (...args) => {
      calls.prompts.push(args);
      return decision;
    } } },
    selectAlTestCodeunits: async () => {
      calls.picker++;
      return select();
    },
    buildOperationTerminalCommand: (selectedOperation, _toolsetPath, options) => {
      assert.equal(selectedOperation.id, operation.id);
      return { command: JSON.stringify(options.codeunitIds ?? null), powershellExecutable: 'pwsh' };
    },
    bcDataRuntime: undefined,
    getOperationTerminal: () => ({ sendText: command => calls.launches.push(JSON.parse(command)) })
  });
  return { execute, calls };
}

test('manual No launches one comprehensive run and leaves the picker untouched', async () => {
  const { execute, calls } = mockManualTestCommand({ decision: 'No' });
  await execute(operation, extensionRoot);
  assert.equal(calls.prompts.length, 1);
  const [question, options, ...choices] = calls.prompts[0];
  assert.equal(question, testScopeQuestion);
  assert.equal(options.modal, true);
  assert.deepEqual(choices, ['Yes', 'No']);
  assert.equal(calls.picker, 0);
  assert.deepEqual(calls.launches, [null]);
});

test('manual Yes launches once with the IDs returned by the picker', async () => {
  for (const ids of [[60990, 60992], [60991]]) {
    const { execute, calls } = mockManualTestCommand({ decision: 'Yes', select: () => ids });
    await execute(operation, extensionRoot);
    assert.equal(calls.picker, 1);
    assert.deepEqual(calls.launches, [ids]);
  }
});

test('manual dismissal or absence of a saved picker selection stops before terminal launch', async () => {
  const noDecision = mockManualTestCommand({});
  await noDecision.execute(operation, extensionRoot);
  assert.equal(noDecision.calls.picker, 0);
  assert.deepEqual(noDecision.calls.launches, []);

  const noSelection = mockManualTestCommand({ decision: 'Yes', select: () => undefined });
  await noSelection.execute(operation, extensionRoot);
  assert.equal(noSelection.calls.picker, 1);
  assert.deepEqual(noSelection.calls.launches, []);
});

test('the standalone picker passes the workspace base and configured local settings path', async () => {
  const workspace = path.join(extensionRoot, 'test');
  const settings = path.join(workspace, 'custom', 'settings.json');
  const vscode = {};
  const calls = [];
  const pickTestCodeunits = async (...args) => {
    calls.push(args);
    return [60990];
  };
  const select = loadExtensionFunction('selectAlTestCodeunits', {
    vscode,
    pickTestCodeunits,
    getWorkspaceBasePath: () => workspace,
    getOptionalLocalSettingsPath: () => settings
  });
  assert.deepEqual(await select(), [60990]);
  assert.deepEqual(calls, [[vscode, workspace, settings]]);
});

test('a missing workspace folder is shown in the VS Code test picker and blocks launch without changing the saved selection', async t => {
  const { root, files, workspace } = await createMissingFolderWorkspace(t);
  const settingsDir = resolveWithinRoot(root, 'settings');
  const settingsPath = resolveWithinRoot(settingsDir, 'custom.json');
  const savedPath = resolveWithinRoot(settingsDir, 'test-codeunit-selection.json');
  const savedSelection = JSON.stringify({ codeunitIds: [60990] });
  await files.mkdir(settingsDir);
  await files.writeFile(savedPath, savedSelection);
  const messages = [];
  const select = loadExtensionFunction('selectAlTestCodeunits', {
    vscode: { workspace, window: {
      showErrorMessage: async message => { messages.push(message); },
      showQuickPick: async () => assert.fail('A partial picker must not open')
    } },
    ...selection,
    getWorkspaceBasePath: () => root,
    getOptionalLocalSettingsPath: () => settingsPath
  });
  const { execute, calls } = mockManualTestCommand({ decision: 'Yes', select });
  await execute(operation, extensionRoot);

  assert.equal(messages.length, 1);
  assert.match(messages[0], /BCQuality reference.*missing/i);
  assert.match(messages[0], /workspace folder entry 2/i);
  assert.match(messages[0], /restore.*update.*remove.*workspace/i);
  assert.match(messages[0], /No test operation was started/);
  assert.deepEqual(calls.launches, []);
  assert.equal(await files.readFile(savedPath, 'utf8'), savedSelection);
});

test('the VS Code picker identifies a missing folder in a single-folder window', async t => {
  const { workspace } = await createMissingFolderWorkspace(t);
  const missingFolder = workspace.workspaceFolders[1];
  const messages = [];
  const select = loadExtensionFunction('selectAlTestCodeunits', {
    vscode: {
      workspace: { workspaceFolders: [missingFolder] },
      window: {
        showErrorMessage: async message => { messages.push(message); },
        showQuickPick: async () => assert.fail('The picker must not open for a missing workspace root')
      }
    },
    ...selection,
    getWorkspaceBasePath: () => missingFolder.uri.fsPath,
    getOptionalLocalSettingsPath: () => undefined
  });

  assert.equal(await select(), undefined);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /BCQuality reference.*missing.*workspace folder entry 1/i);
  assert.match(messages[0], /restore.*update.*remove.*workspace/i);
  assert.match(messages[0], /No test operation was started/);
});

test('terminal launch serializes test IDs and clears the selection for a later comprehensive run', () => {
  const build = loadExtensionFunction('buildOperationTerminalCommand', {
    path,
    getWorkspacePath: () => extensionRoot,
    getOperationBridgePath: () => './mcp-operation.ps1',
    getConfiguration: () => ({ get: () => undefined }),
    getWorkspaceFileName: () => '',
    getConfigPath: () => path.join(extensionRoot, '.bcdevtoolset'),
    resolveWorkspaceBasePath: () => undefined,
    quotePowerShellArgument: value => `'${String(value).replace(/'/g, "''")}'`,
    operationsRequiringAlTool: new Set(),
    getShortcutMode: () => '',
    getHostHelperFolder: () => ''
  });
  const selected = build(operation, extensionRoot, { codeunitIds: [60990, 60992] });
  assert.match(selected.command, /\$env:BCDEVTOOLSET_TEST_CODEUNIT_IDS = '\[60990,60992\]';/);
  assert.match(build(operation, extensionRoot).command, /\$env:BCDEVTOOLSET_TEST_CODEUNIT_IDS = (?:''|\$null);/);
});

test('MCP dispatch follows the terminal route with the supplied IDs and no interactive picker', async () => {
  const observedOptions = [];
  const sent = [];
  const session = {};
  const execute = loadExtensionFunction('executeOperationInTerminalForMcp', {
    bcDataRuntime: undefined,
    createMcpCapturePaths: () => ({ sessionId: 'test' }),
    getOrCreateMcpPromptSession: () => session,
    normalizeMcpPromptAnswers: answers => answers,
    touchMcpPromptSession: () => {},
    buildOperationTerminalCommand: (_, __, options) => {
      observedOptions.push(options);
      return { command: 'test command', powershellExecutable: 'pwsh' };
    },
    getOperationTerminal: () => ({ sendText: command => sent.push(command) }),
    getPowerShellTerminalName: () => 'test',
    waitForTerminalShellIntegration: async () => undefined,
    monitorMcpTestCapture: async () => {},
    getMcpPromptSessionSnapshot: () => session
  });
  const codeunitIds = [60990, 60992];
  await execute(operation, extensionRoot, { codeunitIds });
  await execute(operation, extensionRoot);
  assert.equal(observedOptions.length, 2);
  assert.deepEqual(observedOptions[0].codeunitIds, codeunitIds);
  assert.equal(observedOptions[1].codeunitIds, undefined);
  assert.deepEqual(sent, ['test command', 'test command']);
});

function mockTestBridge(body, { activeScope, pending = false, vscode = {}, readCatalog } = {}) {
  const launches = [];
  const replies = [];
  const workspace = { workspacePath: extensionRoot, workspaceFilePath: path.join(extensionRoot, 'current.code-workspace') };
  const catalog = [{
    appId: '00000000-0000-0000-0000-000000000001',
    appName: 'App A',
    codeunits: [{ id: 60990, name: 'First test' }, { id: 60992, name: 'Second test' }]
  }];
  let catalogReads = 0;
  let promptResumes = 0;
  const handle = loadExtensionFunction('handleMcpBridgeRequest', {
    ...selection,
    mcpBridgeToken: 'test-token',
    mcpBridgeWorkspace: workspace,
    mcpAlTestStartPending: pending,
    mcpPromptSessions: new Map(activeScope === undefined ? [] : [['active', { codeunitIds: activeScope }]]),
    path,
    bridgeIdentity: { workspaceOwnsPath: (bound, candidate) => bound === workspace && candidate.startsWith(extensionRoot) },
    readRequestBody: async () => body,
    validateMcpBridgeBinding: () => '',
    vscode,
    normalizeTestCodeunitIds: ids => [...new Set(ids)],
    getTestCodeunitCatalog: async host => {
      assert.equal(host, vscode);
      catalogReads++;
      return readCatalog ? readCatalog(host) : catalog;
    },
    assertKnownTestCodeunits: (ids, groups) => {
      assert.equal(groups, catalog);
      if (ids.includes(99999)) {
        throw new Error('Codeunit 99999 is missing from workspace tests. Select a codeunit from the catalog.');
      }
    },
    answerWaitingMcpPromptFromPromptAnswers: () => { promptResumes++; },
    getExistingMcpOperationForPromptAnswers: () => activeScope === undefined ? undefined : { sessionId: 'active', status: 'running' },
    getBlockingMcpPromptForOperationStart: () => undefined,
    runOperationByIdForMcp: async (id, options) => {
      launches.push({ id, options });
      return { status: 'running' };
    },
    writeMcpBridgeResponse: (_, status, payload) => replies.push({ status, payload })
  });
  return {
    launches, replies, catalog,
    get catalogReads() { return catalogReads; },
    get promptResumes() { return promptResumes; },
    request: (url, authorization = 'Bearer test-token') => handle({ method: 'POST', url, headers: { authorization } }, {})
  };
}

test('the authenticated workspace-bound bridge forwards codeunit IDs into the test operation', async () => {
  const codeunitIds = [60990, 60992];
  const promptAnswers = { 'tests.executeInContainer': 'yes' };
  const { request, launches, replies } = mockTestBridge({ operationId: operation.id, codeunitIds: [...codeunitIds, 60990], promptAnswers });
  await request('/run-operation');
  assert.equal(replies[0].status, 200);
  assert.equal(replies[0].payload.status, 'running');
  assert.equal(launches.length, 1);
  assert.equal(launches[0].id, operation.id);
  assert.deepEqual(launches[0].options.codeunitIds, codeunitIds);
  assert.deepEqual(launches[0].options.promptAnswers, promptAnswers);
});

test('an unknown selected ID is rejected by the extension bridge before terminal launch', async () => {
  const { request, launches, replies } = mockTestBridge({ operationId: operation.id, codeunitIds: [60990, 99999] });
  await request('/run-operation');
  assert.equal(replies[0].status, 400);
  assert.match(replies[0].payload.error, /99999.*Select a codeunit from the catalog.*No test operation was started/);
  assert.equal(launches.length, 0);
});

test('the authenticated bridge reports a missing workspace folder in preflight and stops a selected run', async t => {
  const { files, workspace } = await createMissingFolderWorkspace(t);
  const vscode = { workspace };
  const readCatalog = selection.getTestCodeunitCatalog;
  const reference = workspace.workspaceFolders[1].uri.fsPath;
  await files.mkdir(reference);
  const available = mockTestBridge({}, { vscode, readCatalog });
  await available.request('/test-codeunit-catalog');
  assert.equal(available.replies[0].status, 200);
  const ids = available.replies[0].payload.testCodeunitCatalog[0].codeunits.map(codeunit => codeunit.id);
  assert.deepEqual(ids, [60990]);

  await files.rmdir(reference);
  for (const route of ['/test-codeunit-catalog', '/run-operation']) {
    const bridge = mockTestBridge({ operationId: operation.id, codeunitIds: ids }, { vscode, readCatalog });
    await bridge.request(route);

    assert.equal(bridge.catalogReads, 1);
    assert.equal(bridge.replies.length, 1);
    const { status, payload } = bridge.replies[0];
    assert.equal(status, 422);
    assert.equal(payload.code, 'AL_TEST_WORKSPACE_FOLDER_MISSING');
    assert.equal(payload.folder, 'BCQuality reference');
    assert.equal(payload.folderPosition, 2);
    assert.match(payload.error, /workspace folder entry 2/i);
    assert.match(payload.error, /restore.*update.*remove.*workspace/i);
    assert.match(payload.error, /No test operation was started/);
    assert.equal(bridge.promptResumes, 0);
    assert.deepEqual(bridge.launches, []);
  }
});

test('a distinct scope cannot resume or reuse an active MCP test run', async () => {
  for (const codeunitIds of [[60990], undefined]) {
    const bridge = mockTestBridge({ operationId: operation.id, codeunitIds }, { activeScope: [60992] });
    await bridge.request('/run-operation');
    assert.equal(bridge.replies[0].status, 409);
    assert.match(bridge.replies[0].payload.error, /'active'.*different codeunit selection.*bc_dev_toolset_get_operation_status.*No new test operation was started/);
    assert.equal(bridge.promptResumes, 0);
    assert.equal(bridge.launches.length, 0);
  }
  const matching = mockTestBridge({ operationId: operation.id, codeunitIds: [60992] }, { activeScope: [60992] });
  await matching.request('/run-operation');
  assert.equal(matching.replies[0].payload.sessionId, 'active');
  assert.equal(matching.launches.length, 0);
});

test('a second MCP test request cannot start while the first is resolving the runtime', async () => {
  const bridge = mockTestBridge({ operationId: operation.id }, { pending: true });
  await bridge.request('/run-operation');
  assert.equal(bridge.replies[0].status, 409);
  assert.match(bridge.replies[0].payload.error, /already starting.*Check the existing request.*No new test operation was started/);
  assert.equal(bridge.launches.length, 0);
});

test('catalog preflight enforces bridge authentication and workspace binding without launching an operation', async () => {
  const bound = mockTestBridge({ workspacePath: extensionRoot });
  await bound.request('/test-codeunit-catalog', '');
  assert.equal(bound.replies[0].status, 401);
  assert.equal(bound.catalogReads, 0);
  await bound.request('/test-codeunit-catalog');
  assert.equal(bound.replies[1].status, 200);
  assert.equal(bound.replies[1].payload.testCodeunitCatalog, bound.catalog);
  assert.equal(bound.catalogReads, 1);
  assert.equal(bound.launches.length, 0);

  const foreign = mockTestBridge({ workspacePath: path.dirname(extensionRoot) });
  await foreign.request('/test-codeunit-catalog');
  assert.equal(foreign.replies[0].status, 409);
  assert.match(foreign.replies[0].payload.error, /bound BC Dev Toolset bridge/);
  assert.equal(foreign.catalogReads, 0);
  assert.equal(foreign.launches.length, 0);
});

test('a different workspace file within a bound root cannot change which apps the AL test operation sees', async () => {
  for (const route of ['/test-codeunit-catalog', '/run-operation']) {
    const bridge = mockTestBridge({ operationId: operation.id, workspaceFile: path.join(extensionRoot, 'different.code-workspace') });
    await bridge.request(route);
    assert.equal(bridge.replies[0].status, 409);
    assert.match(bridge.replies[0].payload.error, /open VS Code workspace.*Omit the workspace path overrides.*No test operation was started/);
    assert.equal(bridge.catalogReads, 0);
    assert.equal(bridge.launches.length, 0);
  }
});
