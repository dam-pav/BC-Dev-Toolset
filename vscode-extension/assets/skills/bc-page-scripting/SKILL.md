---
name: bc-page-scripting
description: Verify Microsoft Dynamics 365 Business Central web-client behavior and visual rendering during AL development. Define or extend Page Scripting recordings, replay them with BC Dev Toolset, and reuse the YAML in AL-Go validation.
---

# Business Central Page Scripting

Use Page Scripting whenever the task requires checking Business Central web-client behavior or rendering. During phased development, map the affected UAT cases to recordings in the phase plan, then author and replay them in that phase. Reuse an existing recording when it covers the affected UI entry point and expected outcome. For a reported discrepancy, add or extend a test that directly exercises it wherever the discrepancy applies.

## Define replayable cases

1. Identify the affected page, role, entry point, fixture data and observable outcome. Run against an authorized disposable test environment with the intended app build, permissions, company and locale. The Business Central Page Scripting recorder and player require `PAGESCRIPTING - REC` and `PAGESCRIPTING - PLAY` or equivalent permissions.
2. Record the flow in the Business Central web client or edit an existing exported recording using steps supported by the target version. Include explicit validation for the relevant control values, resulting pages, dialog text, or row counts. Exercise the exact trigger and observable result of a regression. Reopen edited YAML in the Page Scripting player to check it before relying on unattended replay.
3. Keep the `.yml` files in the repository's existing recording location or a dedicated suite under the owning AL-Go project. Use repeatable fixtures, stable lookups and supported parameters or expressions when values vary. Keep each case runnable independently, including after a retry. Keep credentials, private data, machine-specific paths and local result files out of the committed recordings.

## Replay and inspect

1. Discover the workspace with `bc_dev_toolset_get_workspace` when exposed. Resolve `recordingsPath` and `pageScriptTestResultsPath` from the effective BC Dev Toolset settings and verify the intended recordings and baseline-matching Test container. Use the installed Toolset's documented prerequisites, including Node.js and `@microsoft/bc-replay` with its matching Playwright browsers. Honor the operation's confirmation prompts.
2. Use `bc_dev_toolset_invoke_page_script_tests` when exposed. Follow the tool's schema and inspect the effective selection. In an AL-Go workspace, a nonempty effective `pageScriptingTests` selection takes precedence over `recordingsPath`. Otherwise the Toolset uses the configured recordings folder. Verify which recordings the operation selected before reporting a focused run. When no matching MCP tool is exposed, use the VS Code command **BC Dev Toolset: Run page script tests** if available. If a matching MCP call fails, times out or returns incomplete context, record the error and corrective action. For an unavailable terminal bridge, start or reload the BC Dev Toolset VS Code extension host before retrying.
3. Verify that every required recording ran against the intended build and inspect its assertion results. For visual acceptance criteria, replay the same scenario headed using `pageScriptTestHeaded` where supported, or inspect a screenshot, trace or video if the run produced one that shows the relevant state. Compare the rendered page with the criterion at the relevant UI step, role and viewport. Record what you observed and where. A replay pass establishes its scripted assertions. Pixel layout, clipping and styling require visual evidence. If a control add-in or other unsupported content needs inspection, inspect that part in the browser or record the rendering check as unverified when evidence is unavailable.

## Reuse the recordings in AL-Go

Use the same checked-in `.yml` files in local replay and CI. For an AL-Go project, inspect the pinned release and effective validation-workflow settings. Where supported and in scope, select the intended files with the project's `pageScriptingTests` array, using paths or file specifications relative to the owning AL-Go project root. For example, `"pageScriptingTests": ["recordings/customer-card.yml"]` selects one recording. Check effective `doNotRunPageScriptingTests` overrides and ensure the CI build installs the required apps, has usable fixtures, and can replay on its configured target. Apply supported database restore settings only when the suite requires them. For a project without AL-Go, keep the recordings portable for future use.

For CI evidence, check the intended project and validation run for executed cases in its Page Scripting results, such as the `PageScriptingTestResults` JUnit artifact. Use available failure details to investigate. Report local replay, visual observations and CI execution separately, including missing cases and unavailable evidence.

- [Business Central Page Scripting](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/developer/devenv-page-scripting)
- [BC Dev Toolset testing](https://github.com/dam-pav/BC-Dev-Toolset#testing)
- [AL-Go project settings](https://github.com/microsoft/AL-Go/blob/main/Scenarios/settings.md)
