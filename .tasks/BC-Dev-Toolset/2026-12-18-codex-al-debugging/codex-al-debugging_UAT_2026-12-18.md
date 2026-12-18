# User acceptance tests for AL debugging in Codex

Revision 1

## UAT-01 Enable debugging in Codex

- **Given** a supported AL Language extension and an open AL workspace in VS Code
- **When** I run Configure Codex MCP Integration and start a new Codex session
- **Then** Codex can discover callable AL debugger tools and my existing MCP servers remain available

## UAT-02 Set and remove a breakpoint

- **Given** Codex is connected to the workspace that contains my AL source
- **When** I ask Codex to add and then remove a breakpoint on a specific AL line
- **Then** each change appears in the VS Code debugger

## UAT-03 Start debugging an already published app

- **Given** I have selected an AL debug configuration for an already deployed app
- **When** I ask Codex to start debugging
- **Then** VS Code starts the selected debugging session without publishing the app

## UAT-04 Inspect paused AL execution

- **Given** the AL debugger has stopped at a breakpoint or runtime error
- **When** I ask Codex for the call stack and the variables in a selected frame
- **Then** Codex can read that information from the paused session

## UAT-05 Recover when the debugger is unavailable

- **Given** the VS Code extension host is unavailable, or execution is running when I request paused state
- **When** Codex calls the affected tool
- **Then** the call fails with guidance to reopen the workspace or stop at a breakpoint, as applicable

## UAT-06 Disable or refresh managed configuration

- **Given** Codex has Toolset-managed configuration and a hand-authored MCP entry
- **When** I rerun Configure Codex MCP Integration and later disable the integration
- **Then** configuration refresh creates no duplicate registrations, disabling removes the managed configuration, and the hand-authored entry is preserved
