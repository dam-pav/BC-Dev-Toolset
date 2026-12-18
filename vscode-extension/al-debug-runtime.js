'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { assertWithinRoot } = require('./path-security');
const { alDebugError, alDebugResult, toolNames } = require('./al-debug-tools');

const stackLimit = 20;
const scopeLimit = 8;
const variableLimit = 40;
const textLimit = 512;
const pauseInvalidatingRequests = new Set([
  'continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue',
  'restartFrame', 'goto', 'restart', 'terminate', 'disconnect'
]);

class DebugFailure extends Error {
  constructor(category, message, outcome) {
    super(message);
    this.category = category;
    this.outcome = outcome;
  }
}

function isWithinRoot(root, candidate) {
  try {
    assertWithinRoot(root, candidate);
    return true;
  } catch {
    return false;
  }
}

function shortText(value) {
  if (typeof value !== 'string') return undefined;
  return value.length > textLimit ? `${value.slice(0, textLimit)}…` : value;
}

function createAlDebugRuntime(vscode) {
  const pauses = new WeakMap();
  let disposed = false;
  let starting = false;
  const tracker = vscode.debug.registerDebugAdapterTrackerFactory('al', {
    createDebugAdapterTracker(session) {
      const clearPause = () => pauses.delete(session);
      return {
        onWillReceiveMessage(message) {
          if (message.type === 'request' && pauseInvalidatingRequests.has(message.command)) clearPause();
        },
        onDidSendMessage(message) {
          if (disposed || message.type !== 'event') return;
          if (message.event === 'stopped') {
            const threadId = message.body?.threadId;
            clearPause();
            if (Number.isSafeInteger(threadId) || message.body?.allThreadsStopped === true) {
              pauses.set(session, { id: randomUUID(), threadId, frameIds: new Set() });
            }
          }
          if (['continued', 'terminated', 'exited'].includes(message.event)) clearPause();
        },
        onWillStopSession: clearPause,
        onError: clearPause,
        onExit: clearPause
      };
    }
  });

  function getPause() {
    const session = vscode.debug.activeDebugSession;
    const pause = !disposed && session?.type === 'al' && pauses.get(session);
    const inWorkspace = session?.workspaceFolder && (vscode.workspace.workspaceFolders || [])
      .some(folder => folder.uri.toString() === session.workspaceFolder.uri.toString());
    if (!pause || !inWorkspace) {
      throw new DebugFailure('debugger_running',
        'AL debugger inspection requires a paused session in this workspace. Select the AL debug session in VS Code and stop at a breakpoint or error. Restart the debug session if it started before BC Dev Toolset loaded.');
    }
    return { session, pause };
  }

  function assertCurrentPause(session, pause) {
    if (disposed || pauses.get(session) !== pause || vscode.debug.activeDebugSession !== session) {
      throw new DebugFailure('stale_pause',
        'The active AL debug pause changed while reading debugger state. Stop at a breakpoint and request a new stack trace.');
    }
  }

  async function adapterRequest(session, pause, command, args) {
    assertCurrentPause(session, pause);
    let response;
    try {
      response = await session.customRequest(command, args);
    } catch {
      assertCurrentPause(session, pause);
      throw new DebugFailure('adapter_failed',
        `AL debug adapter could not complete the ${command} request. Check the paused VS Code session, then request the stack trace again.`);
    }
    assertCurrentPause(session, pause);
    return response;
  }

  async function setBreakpoint({ filePath, lineNumber, action }) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== '.al' ||
        !Number.isSafeInteger(lineNumber) || lineNumber < 1 || !['add', 'remove'].includes(action)) {
      throw new DebugFailure('invalid_input', 'Specify an absolute .al source path, a positive line number, and an add or remove action.');
    }
    const normalizedPath = path.resolve(filePath);
    const roots = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file')
      .map(folder => path.resolve(folder.uri.fsPath));
    const root = roots.find(candidate => isWithinRoot(candidate, normalizedPath));
    if (!root) throw new DebugFailure('invalid_input', 'Select an AL source file inside an open VS Code workspace folder.');

    let realRoot;
    let realPath;
    let document;
    try {
      // The VS Code workspace authorizes the root. The source passed lexical containment above.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- resolve an open workspace root
      realRoot = await fs.realpath(root); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- check canonical containment below before editor access
      realPath = await fs.realpath(normalizedPath); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
    } catch (error) {
      const status = ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code) ? ` (${error.code})` : '';
      throw new DebugFailure('source_unavailable', `Could not resolve the AL source file${status}. Check the path and permissions in VS Code.`);
    }
    if (!isWithinRoot(realRoot, realPath)) {
      throw new DebugFailure('invalid_input', 'The AL source link points outside the open workspace folder. Select a source file inside the workspace.');
    }
    if (path.extname(realPath).toLowerCase() !== '.al') {
      throw new DebugFailure('invalid_input', 'The selected AL source link does not resolve to an .al file. Select an AL source file inside the workspace.');
    }
    // Load and target the canonical file so a later change to the original link
    // cannot redirect the editor to an unchecked source.
    const uri = vscode.Uri.file(realPath);
    try {
      document = await vscode.workspace.openTextDocument(uri);
    } catch {
      throw new DebugFailure('source_unavailable', 'VS Code could not open the AL source file. Check that the source opens in the workspace editor.');
    }
    if (lineNumber > document.lineCount) {
      throw new DebugFailure('invalid_input', 'The breakpoint line is past the end of the AL source file. Check the line in the VS Code editor.');
    }
    const line = lineNumber - 1;
    const existing = vscode.debug.breakpoints.filter(breakpoint => breakpoint instanceof vscode.SourceBreakpoint &&
      breakpoint.location.uri.toString() === uri.toString() && breakpoint.location.range.start.line === line);
    const changed = action === 'add' ? existing.length === 0 : existing.length > 0;
    if (changed) {
      try {
        if (action === 'add') {
          const location = new vscode.Location(uri, new vscode.Position(line, 0));
          await vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(location)]);
        } else {
          await vscode.debug.removeBreakpoints(existing);
        }
      } catch {
        throw new DebugFailure('breakpoint_failed',
          'VS Code could not confirm the AL breakpoint change. Inspect the Breakpoints view before retrying.', 'unknown');
      }
    }
    return { action, changed, lineNumber };
  }

  async function startDebugging() {
    const extension = vscode.extensions.getExtension('ms-dynamics-smb.al');
    if (!extension) {
      throw new DebugFailure('al_unavailable', 'Install or enable the Microsoft AL Language extension in the bound VS Code workspace, then reload VS Code.');
    }
    if (starting || vscode.debug.activeDebugSession?.type === 'al') {
      throw new DebugFailure('start_failed', 'An AL debugging session is starting or already active. Check VS Code Run and Debug before starting another session.');
    }
    starting = true;
    let result;
    try {
      result = await vscode.commands.executeCommand('al.onlyDebug');
    } catch {
      // Command errors can contain environment details and are displayed by VS Code.
    } finally {
      starting = false;
    }
    if (result?.success === true) return { status: 'started' };
    if (result?.success === false && !Object.hasOwn(result, 'error')) {
      throw new DebugFailure('start_failed',
        'VS Code did not start an AL debug session. Review the intended folder and debug configuration in Run and Debug, then rerun Debug without publishing.');
    }
    throw new DebugFailure('start_failed',
      'VS Code did not confirm that Debug without publishing started. Check Run and Debug and the AL output. If VS Code prompts for a folder or configuration, select the intended target before retrying.',
      'unknown');
  }

  async function getStoppedThread(session, pause) {
    if (Number.isSafeInteger(pause.threadId)) return pause.threadId;
    const response = await adapterRequest(session, pause, 'threads', {});
    const threads = response?.threads;
    if (!Array.isArray(threads) || threads.length !== 1 || !Number.isSafeInteger(threads[0]?.id)) {
      throw new DebugFailure('adapter_failed',
        'The AL debug adapter did not identify one stopped thread. Stop at a breakpoint on the intended AL thread in VS Code, then request the stack trace again.');
    }
    return threads[0].id;
  }

  async function getStackTrace() {
    const { session, pause } = getPause();
    const threadId = await getStoppedThread(session, pause);
    const response = await adapterRequest(session, pause, 'stackTrace', { threadId, startFrame: 0, levels: stackLimit });
    if (!Array.isArray(response?.stackFrames)) {
      throw new DebugFailure('adapter_failed', 'The AL debug adapter did not return stack frames. Check the call stack in VS Code and stop at a breakpoint again.');
    }
    const stackFrames = response.stackFrames.slice(0, stackLimit).filter(frame => Number.isSafeInteger(frame?.id))
      .map(frame => ({ id: frame.id, name: shortText(frame.name), line: frame.line, column: frame.column, source: shortText(frame.source?.name) }));
    pause.frameIds = new Set(stackFrames.map(frame => frame.id));
    return { pauseId: pause.id, stackFrames };
  }

  async function getVariables({ pauseId, frameId }) {
    if (typeof pauseId !== 'string' || !pauseId || !Number.isSafeInteger(frameId) || frameId < 0) {
      throw new DebugFailure('invalid_input', 'Provide the pause ID and numeric frame ID returned by the AL stack trace tool.');
    }
    const { session, pause } = getPause();
    if (pause.id !== pauseId || !pause.frameIds.has(frameId)) {
      throw new DebugFailure('stale_pause', 'The AL frame is unavailable at the current pause. Request a new stack trace and use its pause ID and frame ID.');
    }
    const response = await adapterRequest(session, pause, 'scopes', { frameId });
    if (!Array.isArray(response?.scopes)) {
      throw new DebugFailure('adapter_failed', 'The AL debug adapter did not return the frame scopes. Check the frame in the VS Code call stack and request a new trace.');
    }
    const scopes = [];
    for (const scope of response.scopes.slice(0, scopeLimit)) {
      if (!Number.isSafeInteger(scope?.variablesReference) || scope.variablesReference <= 0) continue;
      const values = await adapterRequest(session, pause, 'variables', {
        variablesReference: scope.variablesReference, start: 0, count: variableLimit
      });
      if (!Array.isArray(values?.variables)) {
        throw new DebugFailure('adapter_failed', 'The AL debug adapter did not return frame variables. Check the frame in VS Code and request a new trace.');
      }
      scopes.push({ name: shortText(scope.name), variables: values.variables.slice(0, variableLimit).filter(Boolean).map(variable => ({
        name: shortText(variable.name), value: shortText(variable.value), type: shortText(variable.type),
        hasChildren: variable.variablesReference > 0
      })) });
    }
    return { scopes };
  }

  const operations = new Map([
    [toolNames.breakpoint, setBreakpoint],
    [toolNames.start, startDebugging],
    [toolNames.stack, getStackTrace],
    [toolNames.variables, getVariables]
  ]);
  return {
    async call(name, args) {
      const operation = operations.get(name);
      if (!operation || !args || typeof args !== 'object' || Array.isArray(args)) {
        return alDebugError('invalid_input', 'Choose an AL debugger tool and provide an arguments object that matches its schema.');
      }
      try {
        return alDebugResult(await operation(args));
      } catch (error) {
        if (error instanceof DebugFailure) return alDebugError(error.category, error.message, error.outcome);
        return alDebugError('debug_failed', 'The VS Code AL debugger could not complete the request. Check the debugger and Breakpoints view before retrying.', 'unknown');
      }
    },
    dispose() {
      disposed = true;
      tracker.dispose();
    }
  };
}

module.exports = { createAlDebugRuntime };
