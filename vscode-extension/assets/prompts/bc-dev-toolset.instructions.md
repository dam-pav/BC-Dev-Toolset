---
applyTo: "**"
---

# BC Dev Toolset instructions

Use the built-in `al-agent-workflow` skill for AL tooling and `bc-page-scripting` for Business Central web-client validation when those skills are available.

## Route tasks through configured skill collections

- At the start of each task, if `bcdevtoolset-curated-source` is available, use it to identify applicable skills and follow their workflow from the outset.
- For Business Central or AL work, including planning, implementation, review, troubleshooting, and knowledge questions, use `bcdevtoolset-bcquality` if available before planning or carrying out the work.
- Follow each adapter's `skills/entry.md` routing instructions with the user's actual goal and available context. Apply the dispatched skills in the prescribed order, including any lifecycle and phase requirements.

## Use AL MCP for focused investigation

- Use the AL Symbols MCP tools to inspect dependency objects, members, and references. Load the intended app's effective package cache when needed. Use the AL MCP tools to search symbol relationships and translations and check the next project-local object ID.
- Use `al_getdiagnostics` for existing diagnostics in the intended file or project. Register the project with `al_addproject` when needed. Report retrieved diagnostics as inspection. For fresh compile validation, use the workspace build workflow.
- Use `al_run_tests` for an intentional rerun of an explicitly identified test method or codeunit on a known test target with the required build and fixtures already deployed. Report the build and target tested. Use the Toolset test operation to validate pending edits or when its environment preparation, runner, or isolation behavior matters.

## Use BC Dev Toolset for workspace and environment operations

- Use matching `bc_dev_toolset_*` MCP tools for managed workspace and environment operations. These include dependency refresh, publishing, test preparation, container operations, and Page Scripting replay. Do not duplicate supported operations through direct Docker inspection, BcContainerHelper, or PowerShell scripts.
- For an ordinary compile, build, or validation request, call `bc_dev_toolset_build_all_apps` when exposed. It carries workspace dependency order, package-cache settings, and `al.assemblyProbingPaths`. Create deployment runtime packages only when the user explicitly requests them.
- Obtain workspace context with `bc_dev_toolset_get_workspace` when available. When the Toolset build tool is unavailable, the standalone AL MCP can build or validate a known project if it can honor the effective package cache and any required assembly probing paths.
- Use a manual fallback only when no matching operation is exposed or the user explicitly requests it. For permitted direct AL commands, use the platform-specific ALTool bundled with the active Microsoft AL Language extension. Carry workspace package-cache and assembly-probing settings into the command. Stop if required context is missing.
- Report the failed stage and recovery guidance when an operation fails. A failed operation does not authorize rerunning it through another tool. If the Toolset terminal bridge is unavailable, have the user start or reload the matching VS Code extension host. Use the test operation's stage report to inspect build or test failures.
- For operations with declared inputs, call without `execute: true` to retrieve questions, then call with `execute: true` and the supplied answers. If an operation is waiting for input, use `bc_dev_toolset_answer_operation_prompt` when exposed or resume the same operation with `promptAnswers`. The user answers sensitive prompts in the terminal. Agent-disallowed non-sensitive prompts require an explicit user decision in chat.
