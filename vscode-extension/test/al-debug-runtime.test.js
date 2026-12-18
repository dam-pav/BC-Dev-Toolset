'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createAlDebugRuntime } = require('../al-debug-runtime');
const { assertWithinRoot, authorizeRoot, resolveWithinRoot } = require('../path-security');

const prefix = 'bc_dev_toolset_al_debug_';

function createFixture(t) {
  const tempRoot = authorizeRoot(os.tmpdir(), 'AL debugger test temporary directory');
  const fixturePrefix = resolveWithinRoot(tempRoot, 'bc-toolset-al-debug-');
  const ownedRoot = assertWithinRoot(tempRoot, fs.mkdtempSync(fixturePrefix));
  t.after(() => fs.rmSync(ownedRoot, { force: true, recursive: true }));
  // Resolve the owned fixture only. Windows can supply a short temp path while VS Code uses the canonical path.
  const root = authorizeRoot(fs.realpathSync.native(ownedRoot), 'Canonical AL debugger test directory'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const workspace = resolveWithinRoot(root, 'workspace');
  const outside = resolveWithinRoot(root, 'workspace-other');
  // Both directory paths are fixed children validated under the fresh fixture root.
  fs.mkdirSync(workspace); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  fs.mkdirSync(outside); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const source = resolveWithinRoot(workspace, 'App.al');
  const foreignSource = resolveWithinRoot(outside, 'App.al');
  const linkedDirectory = resolveWithinRoot(workspace, 'linked');
  const aliasDirectory = resolveWithinRoot(workspace, 'alias');
  const linkSource = resolveWithinRoot(linkedDirectory, 'App.al');
  const aliasSource = resolveWithinRoot(aliasDirectory, 'App.al');
  // Source writes are contained in the two validated fixture directories.
  fs.writeFileSync(source, 'codeunit 50100 App\n{\n}\n'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  fs.writeFileSync(foreignSource, 'codeunit 50101 Foreign\n{\n}\n'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  // Links and their targets are fixed paths validated under the same fixture root.
  fs.symlinkSync(outside, linkedDirectory, 'junction'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  fs.symlinkSync(workspace, aliasDirectory, 'junction'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => 'file:' + fsPath });
  const folder = { uri: uri(workspace), name: 'workspace', index: 0 };
  const commands = [];
  const requests = [];
  const opened = [];
  const breakpointChanges = [];
  const breakpoints = [];
  let factory;
  let commandResult = { success: true };
  let disposed = false;
  const vscode = {
    Uri: { file: uri },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Location: class { constructor(document, position) { Object.assign(this, { uri: document, range: { start: position } }); } },
    SourceBreakpoint: class { constructor(location) { this.location = location; } },
    extensions: { getExtension: id => id === 'ms-dynamics-smb.al' ? { isActive: true, packageJSON: { version: '18.1.2842859' } } : undefined },
    workspace: {
      workspaceFolders: [folder],
      getWorkspaceFolder: target => target.fsPath.startsWith(workspace + path.sep) ? folder : undefined,
      async openTextDocument(document) {
        opened.push(document.fsPath);
        return { uri: document, lineCount: 4, languageId: 'al' };
      }
    },
    commands: {
      async getCommands() { return ['al.onlyDebug']; },
      async executeCommand(name) {
        commands.push(name);
        if (commandResult instanceof Error) throw commandResult;
        return commandResult;
      }
    },
    debug: {
      breakpoints,
      registerDebugAdapterTrackerFactory(type, suppliedFactory) {
        assert.equal(type, 'al');
        factory = suppliedFactory;
        return { dispose() { disposed = true; } };
      },
      addBreakpoints(items) { breakpointChanges.push('add'); breakpoints.push(...items); },
      removeBreakpoints(items) {
        breakpointChanges.push('remove');
        items.forEach(item => breakpoints.splice(breakpoints.indexOf(item), 1));
      }
    }
  };
  const runtime = createAlDebugRuntime(vscode);
  t.after(() => { if (!disposed) runtime.dispose(); });

  function debugSession(id, handleRequest, workspaceFolder = folder) {
    const session = {
      id, type: 'al', workspaceFolder,
      async customRequest(command, args) {
        requests.push({ id, command, args });
        return handleRequest(command, args);
      }
    };
    vscode.debug.activeDebugSession = session;
    const tracker = factory.createDebugAdapterTracker(session);
    return {
      event(event, body = {}) { tracker.onDidSendMessage({ type: 'event', event, body }); },
      resume(threadId) { tracker.onWillReceiveMessage({ type: 'request', command: 'continue', arguments: { threadId } }); }
    };
  }
  return {
    vscode, commands, requests, opened, breakpointChanges, breakpoints,
    workspace, source, foreignSource, linkSource, aliasSource, debugSession,
    call: (operation, args = {}) => runtime.call(prefix + operation, args),
    setCommandResult: value => { commandResult = value; },
    dispose() { runtime.dispose(); assert.equal(disposed, true); }
  };
}

function assertFailed(result, message) {
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.error.message, message);
}

test('adding and removing a source breakpoint is idempotent and uses the selected AL line', async t => {
  const fixture = createFixture(t);
  const args = { filePath: fixture.source, lineNumber: 3, action: 'add' };
  const added = await fixture.call('set_breakpoint', args);
  assert.equal(Boolean(added.isError), false);
  assert.equal(added.structuredContent.changed, true);
  assert.equal(fixture.breakpoints[0].location.uri.fsPath, fixture.source);
  assert.equal(fixture.breakpoints[0].location.range.start.line, 2);
  assert.equal((await fixture.call('set_breakpoint', { ...args, filePath: fixture.aliasSource })).structuredContent.changed, false);
  args.action = 'remove';
  assert.equal((await fixture.call('set_breakpoint', args)).structuredContent.changed, true);
  assert.equal((await fixture.call('set_breakpoint', args)).structuredContent.changed, false);
  assert.deepEqual(fixture.breakpointChanges, ['add', 'remove']);
  assert.deepEqual(fixture.breakpoints, []);
});

test('a breakpoint API exception reports an uncertain outcome without retrying', async t => {
  for (const action of ['add', 'remove']) {
    for (const changedBeforeThrow of [false, true]) {
      await t.test(`${action} throws ${changedBeforeThrow ? 'after' : 'before'} changing the breakpoint`, async t => {
        const fixture = createFixture(t);
        const args = { filePath: fixture.source, lineNumber: 3, action };
        if (action === 'remove') {
          const seeded = await fixture.call('set_breakpoint', { ...args, action: 'add' });
          assert.equal(seeded.structuredContent.changed, true);
        }
        const method = action === 'add' ? 'addBreakpoints' : 'removeBreakpoints';
        const { addBreakpoints, removeBreakpoints } = fixture.vscode.debug;
        const original = action === 'add' ? addBreakpoints : removeBreakpoints;
        const failingApi = t.mock.method(fixture.vscode.debug, method, items => {
          if (changedBeforeThrow) original(items);
          throw new Error('PRIVATE_BREAKPOINT_API_PAYLOAD');
        });

        const result = await fixture.call('set_breakpoint', args);
        assertFailed(result, /Inspect the Breakpoints view before retrying/i);
        assert.equal(result.structuredContent.error.category, 'breakpoint_failed');
        assert.equal(result.structuredContent.error.outcome, 'unknown');
        assert.deepEqual(Object.keys(result.structuredContent), ['error']);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BREAKPOINT_API_PAYLOAD/);
        assert.equal(failingApi.mock.callCount(), 1);
        const expectedCount = action === 'add' ? Number(changedBeforeThrow) : Number(!changedBeforeThrow);
        assert.equal(fixture.breakpoints.length, expectedCount);
      });
    }
  }
});

test('breakpoints reject a sibling path, symlink escape, and nonpositive line before opening a document', async t => {
  const fixture = createFixture(t);
  const args = { filePath: fixture.foreignSource, lineNumber: 1, action: 'add' };
  assertFailed(await fixture.call('set_breakpoint', args), /workspace/i);
  assertFailed(await fixture.call('set_breakpoint', { ...args, filePath: fixture.linkSource }), /workspace/i);
  assertFailed(await fixture.call('set_breakpoint', { ...args, filePath: fixture.source, lineNumber: 0 }), /line/i);
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.breakpointChanges, []);
});

test('an AL symlink to a different file type in the workspace is rejected before editor access', async t => {
  const fixture = createFixture(t);
  const target = resolveWithinRoot(fixture.workspace, 'notes.txt');
  const link = resolveWithinRoot(fixture.workspace, 'Notes.al');
  // This fixed test file is validated within the fresh fixture workspace.
  fs.writeFileSync(target, 'This file is not AL source.\n'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const realpath = fsPromises.realpath;
  // Model the file symlink resolution on Windows hosts without file symlink privileges.
  t.mock.method(fsPromises, 'realpath', candidate => realpath(candidate === link ? target : candidate));
  const result = await fixture.call('set_breakpoint', { filePath: link, lineNumber: 1, action: 'add' });
  assertFailed(result, /select.*AL source/i);
  assert.equal(result.structuredContent.error.category, 'invalid_input');
  assert.equal(result.structuredContent.error.outcome, 'not_applied');
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.breakpointChanges, []);
});

test('starting the already published app invokes only Debug without publishing', async t => {
  const fixture = createFixture(t);
  const result = await fixture.call('start');
  assert.equal(Boolean(result.isError), false);
  assert.equal(result.structuredContent.status, 'started');
  fixture.setCommandResult({ success: false });
  const canceled = await fixture.call('start');
  assertFailed(canceled, /Debug without publishing/i);
  assert.equal(canceled.structuredContent.error.outcome, 'not_applied');
  fixture.setCommandResult(new Error('BACKEND_PRIVATE_DEBUG_PAYLOAD'));
  const failure = await fixture.call('start');
  assertFailed(failure, /debug/i);
  assert.match(failure.structuredContent.error.message, /VS Code|configuration|Run and Debug/i);
  assert.equal(failure.structuredContent.error.outcome, 'unknown');
  assert.doesNotMatch(JSON.stringify(failure), /BACKEND_PRIVATE_DEBUG_PAYLOAD/);
  assert.deepEqual(fixture.commands, ['al.onlyDebug', 'al.onlyDebug', 'al.onlyDebug']);
});

test('starting is blocked with installation guidance when Microsoft AL Language is missing', async t => {
  const fixture = createFixture(t);
  fixture.vscode.extensions.getExtension = () => undefined;
  const result = await fixture.call('start');
  assertFailed(result, /Install or enable the Microsoft AL Language extension/i);
  assert.equal(result.structuredContent.error.outcome, 'not_applied');
  assert.deepEqual(fixture.commands, []);
});

test('a stopped AL session exposes stack and frame variables, with references scoped to that stop', async t => {
  const fixture = createFixture(t);
  const adapter = (command, args) => {
    if (command === 'stackTrace') {
      assert.equal(args.threadId, 17);
      return { stackFrames: [{ id: 21, name: 'OnRun', line: 42, column: 1 }] };
    }
    if (command === 'scopes') {
      assert.equal(args.frameId, 21);
      return { scopes: [{ name: 'Locals', variablesReference: 12 }] };
    }
    assert.equal(command, 'variables');
    assert.equal(args.variablesReference, 12);
    return { variables: [{ name: 'Counter', value: '42', type: 'Integer', variablesReference: 0 }] };
  };
  const session = fixture.debugSession('one', adapter);
  assertFailed(await fixture.call('stack_trace'), /breakpoint|pause/i);
  session.event('stopped', { reason: 'breakpoint', threadId: 17 });
  const stack = await fixture.call('stack_trace');
  assert.equal(Boolean(stack.isError), false);
  assert.deepEqual(stack.structuredContent.stackFrames.map(frame => [frame.id, frame.name, frame.line]), [[21, 'OnRun', 42]]);
  const args = { frameId: 21, pauseId: stack.structuredContent.pauseId };
  const locals = await fixture.call('variables', args);
  assert.equal(Boolean(locals.isError), false);
  assert.deepEqual(locals.structuredContent.scopes.map(scope =>
    [scope.name, scope.variables.map(variable => [variable.name, variable.value])]), [['Locals', [['Counter', '42']]]]);
  session.event('continued', { threadId: 17, allThreadsContinued: true });
  assertFailed(await fixture.call('variables', args), /breakpoint|pause/i);
  const otherSession = fixture.debugSession('two', adapter);
  otherSession.event('stopped', { reason: 'step', threadId: 17 });
  assertFailed(await fixture.call('variables', args), /stack|pause/i);
  assert.deepEqual(fixture.requests.map(({ id, command }) => [id, command]),
    [['one', 'stackTrace'], ['one', 'scopes'], ['one', 'variables']]);
  fixture.dispose();
});

test('continuing execution while requesting a stack discards the stale adapter response', async t => {
  const fixture = createFixture(t);
  let respond;
  let signalRequest;
  const requestStarted = new Promise(resolve => { signalRequest = resolve; });
  const adapterResponse = new Promise(resolve => { respond = resolve; });
  const session = fixture.debugSession('one', () => {
    signalRequest();
    return adapterResponse;
  });
  session.event('stopped', { threadId: 17, reason: 'breakpoint' });
  const pending = fixture.call('stack_trace');
  await requestStarted;
  session.resume(17);
  respond({ stackFrames: [{ id: 21, name: 'OLD_FRAME_CANARY', line: 42, column: 1 }] });
  const result = await pending;
  assertFailed(result, /stack|breakpoint|pause/i);
  assert.doesNotMatch(JSON.stringify(result), /OLD_FRAME_CANARY/);
});

test('a refused or malformed scopes response fails safely before requesting variables', async t => {
  for (const response of [new Error('PRIVATE_SCOPE_ADAPTER_PAYLOAD'), { scopes: 'PRIVATE_SCOPE_ADAPTER_PAYLOAD' }]) {
    const fixture = createFixture(t);
    const session = fixture.debugSession('one', command => {
      if (command === 'stackTrace') return { stackFrames: [{ id: 21, name: 'OnRun', line: 42, column: 1 }] };
      assert.equal(command, 'scopes');
      if (response instanceof Error) throw response;
      return response;
    });
    session.event('stopped', { reason: 'breakpoint', threadId: 17 });
    const stack = await fixture.call('stack_trace');
    assert.equal(Boolean(stack.isError), false);
    const result = await fixture.call('variables', { frameId: 21, pauseId: stack.structuredContent.pauseId });
    assertFailed(result, /check.*VS Code.*request.*trace/i);
    assert.equal(result.structuredContent.error.category, 'adapter_failed');
    assert.equal(result.structuredContent.error.outcome, 'not_applied');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SCOPE_ADAPTER_PAYLOAD/);
    assert.deepEqual(fixture.requests.map(({ command }) => command), ['stackTrace', 'scopes']);
  }
});

test('a stopped event without a thread ID resolves a single thread and rejects ambiguity', async t => {
  for (const threadIds of [[17], [17, 18]]) {
    const fixture = createFixture(t);
    const session = fixture.debugSession('one', (command, args) => {
      if (command === 'threads') return { threads: threadIds.map(id => ({ id, name: 'AL thread' })) };
      assert.equal(command, 'stackTrace');
      assert.equal(args.threadId, 17);
      return { stackFrames: [{ id: 21, name: 'OnRun', line: 42, column: 1 }] };
    });
    session.event('stopped', { reason: 'breakpoint', allThreadsStopped: true });
    const result = await fixture.call('stack_trace');
    const commands = fixture.requests.map(({ command }) => command);
    if (threadIds.length === 1) {
      assert.equal(Boolean(result.isError), false);
      assert.equal(result.structuredContent.stackFrames[0].id, 21);
      assert.deepEqual(commands, ['threads', 'stackTrace']);
    } else {
      assertFailed(result, /stop at a breakpoint/i);
      assert.equal(result.structuredContent.error.category, 'adapter_failed');
      assert.deepEqual(commands, ['threads']);
    }
  }
});
