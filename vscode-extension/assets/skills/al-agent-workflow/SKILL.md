---
name: al-agent-workflow
description: Use during Business Central AL development for symbol lookup, diagnostics, workspace builds, publishing, and validation with BC Dev Toolset and AL MCP.
---

# AL Agent Workflow

Use the AL MCP servers for focused source and symbol work. Use BC Dev Toolset for workspace-wide operations and configured environments.

## Choose the operation

1. For dependency definitions or members, load the intended app's effective package cache with `al_packages` and use the AL Symbols MCP lookup tools. Use the cache for the intended Business Central version.
2. For scoped project diagnostics, use `al_getdiagnostics` after loading the project with `al_addproject` if needed. Use these results for inspection and run a build when fresh compiler validation is required.
3. For an ordinary compile, build, or validation request, use `bc_dev_toolset_build_all_apps` when exposed. It carries workspace dependency order, package caches, and .NET assembly probing paths.
4. For symbol refresh or publishing, use the matching `bc_dev_toolset_*` operation when exposed. Confirm the target and required operation inputs before a publish. Create deployment runtime packages only when explicitly requested.

## Workspace context discovery

Preferred source:

1. If `bc_dev_toolset_get_workspace` is available, call it first.
2. Use the returned workspace folders and effective AL settings. Use `activeAlProjectPath` and `appJsonPath` to identify the intended app when the operation targets a specific project.
3. In a folder-only VS Code session, `workspaceFilePath` can be empty. Proceed when the requested operation has the context it needs. For a Toolset workspace build, use the authoritative workspace folders and let the operation validate its inputs.
4. Do not scan for `app.json` or a `.code-workspace` file when the workspace tool has supplied the context needed for the operation.

After workspace context is discovered:

1. Use effective AL settings returned by the workspace tool. Read the identified `.code-workspace` file as JSONC only when it exists and is needed to establish required settings.
2. For standalone compilation, establish the app's effective package cache and any required `al.assemblyProbingPaths`. Resolve relative paths using the base directory for the setting that defines them. For paths defined in a saved workspace file, use that file's directory.
3. Pass verified assembly probing paths to AL CLI compile/package commands with `--assemblyprobingpaths` or `/assemblyprobingpaths` as appropriate.

If `bc_dev_toolset_get_workspace` is not available:

1. Search the current workspace for `app.json` files.
2. If no `app.json` file is found, stop and report that the AL app root cannot be identified.
3. If more than one `app.json` file is found, stop and ask the user which project root to use.
4. If exactly one `app.json` file is found, use its folder as the app root.
5. If a `.code-workspace` file exists in that same root, use it; otherwise use the nearest parent `.code-workspace` file.

Do not assume `al compile` or an AL MCP build tool automatically reads VS Code workspace settings. Explicitly carry workspace-derived settings, including `al.assemblyProbingPaths`, into the compile workflow when using CLI fallback.

## When to stop

- For a project-specific operation, stop if the intended app cannot be identified from `activeAlProjectPath`, `appJsonPath`, or other authoritative project context.
- For standalone compilation, stop if the effective package cache or required .NET assembly probing paths cannot be established.
- Do not attempt bridge or CLI executions when a required workspace value is missing or clearly invalid; instead request the missing information or ask the user to confirm which project root to use.
- If the user explicitly requests a pure-CLI run despite bridge availability, treat that as an explicit override (see CLI fallback).

## Execute and verify

For operations with declared inputs, use the MCP preflight to retrieve the questions, resolve the necessary inputs, then execute with the supplied answers. Report the returned diagnostics and the actual build or publish status.

If a matching Toolset operation fails, report its stage, returned reason, and recovery guidance. If the Toolset terminal bridge is unavailable, ask the user to start or reload the BC Dev Toolset extension host. Use a manual fallback only when no matching operation is exposed or the user explicitly requests it.

If the Toolset build operation is unavailable, the standalone AL MCP can validate or build a known project when its package cache and any required .NET assembly probing settings can be honored. Load the app with `al_addproject`, use `al_compile` for diagnostics or `al_build` for an app artifact, and verify the returned result. If required workspace settings cannot be carried into that tool, report the missing context.

## Microsoft AL tooling notes

`app.json` is the AL project manifest.

`al compile /project:"."` can read `app.json` when run from the app root, but it may still miss:

- package cache path
- assembly probing paths for DotNet components
- `.code-workspace` settings
- VS Code AL extension context

Missing context often appears as errors such as:

- `AL1021: The package cache path has not been specified`
- `AL0185` missing base application objects
- `AL0451` missing DotNet assemblies with empty assembly probing paths

`al workspace compile <workspaceFile>` can compile a workspace, but may try each workspace folder as an AL project. A non-AL folder without `app.json` can produce a manifest warning while actual AL projects still compile successfully. Judge by the compilation summary.

## CLI fallback

Use direct CLI fallback only when the matching Toolset build operation is unavailable or the user explicitly requests it. Resolve workspace context first. Use the platform-specific ALTool bundled with the active Microsoft AL Language extension. The commands below assume `al` refers to that launcher.

For a single app:

```powershell
al compile /project:"<app-folder>" /packagecachepath:"<package-cache-path>" /assemblyprobingpaths:"<paths-from-workspace-settings>"
```

For a workspace:

```powershell
al workspace compile "<workspace-file>" --packagecachepath "<package-cache-path>" --assemblyprobingpaths "<paths-from-workspace-settings>" --generatereportlayout
```

If the CLI command is not found, fails to start, or returns package-cache or assembly-probing errors, report the exact CLI failure and stop.

Use the actual `al.assemblyProbingPaths` from workspace context when available.

## Reporting

Always distinguish between:

- compile validation succeeded
- package build succeeded
- publish succeeded
- tool failed without diagnostics
- context was missing
- bridge tools were unavailable

If a tool returns a failure envelope without diagnostics, say exactly that and do not invent diagnostics.
