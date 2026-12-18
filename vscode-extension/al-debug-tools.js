'use strict';

const toolNames = {
  breakpoint: 'bc_dev_toolset_al_debug_set_breakpoint',
  start: 'bc_dev_toolset_al_debug_start',
  stack: 'bc_dev_toolset_al_debug_stack_trace',
  variables: 'bc_dev_toolset_al_debug_variables'
};

function tool(name, description, properties = {}) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  };
}

const alDebugTools = [
  tool(toolNames.breakpoint, 'Add or remove a source breakpoint in the bound VS Code AL workspace.', {
    filePath: { type: 'string', description: 'Absolute path to an AL source file in the open workspace.' },
    lineNumber: { type: 'integer', minimum: 1, description: 'One-based source line.' },
    action: { type: 'string', enum: ['add', 'remove'] }
  }),
  tool(toolNames.start, 'Ask VS Code to run AL: Debug without publishing. If VS Code prompts for a workspace folder or debug configuration, select the intended target in VS Code.'),
  tool(toolNames.stack, 'Read up to 20 stack frames from the active paused AL session in VS Code.'),
  tool(toolNames.variables, 'Read the variables in a stack frame from the current pause. Use the pauseId and frame ID returned by the stack trace tool.', {
    pauseId: { type: 'string' },
    frameId: { type: 'integer', minimum: 0 }
  })
];

function alDebugResult(structuredContent, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError };
}

function alDebugError(category, message, outcome = 'not_applied') {
  return alDebugResult({ error: { category, message, outcome } }, true);
}

module.exports = { alDebugTools, alDebugResult, alDebugError, toolNames };
