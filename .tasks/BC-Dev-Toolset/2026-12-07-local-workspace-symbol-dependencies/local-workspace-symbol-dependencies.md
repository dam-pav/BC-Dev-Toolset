# Download external symbols for dependent workspace apps

## Status

[UAT revision 1](local-workspace-symbol-dependencies_UAT_2026-12-07.md) was approved on 2026-12-07 by the requester's reply “UAT accepted.” No open business decisions. The requester approved plan revision 1 in the reply “proceed.” The phase passed focused testing, independent review, full regression, and live validation. The approved phase commit is pushed. Pull request, required checks, and delivery to `main` are pending.

## Objective

Enable the workspace symbol download operation to fetch external dependencies when AL apps under development depend on each other. Preserve dependency declarations, development and test target selection, and separate caches. The acceptance criteria are UAT-01 through UAT-06.

## Starting evidence

- The reported workspace file exists at `C:/Projekti/DAM-PAV/XSL in BC/XSL-Management/XSL-Management.code-workspace`.
- Before the fix, `operations/DownloadWorkspaceSymbols.ps1` processed the per-app plans and `common/WorkspaceSymbols.ps1` added every declared dependency to the download queue.
- The source checkout starts on `main`, one commit behind the locally recorded `origin/main`, with a clean working tree before creating this record.
- The direct BC Dev Toolset MCP tools were absent from initial session discovery. For live validation, the fixed MCP server was connected to the verified workspace instance in the Extension Development Host.

## Plan revision 1

One phase. Verified repository and worktree `C:/Projekti/DAM-PAV/BC-Dev-Toolset`, base `origin/main` at `7840f96`, and checked-out task branch `fix/local-workspace-symbol-dependencies`. Push to `origin/fix/local-workspace-symbol-dependencies` after the phase gates. PowerShell 7, Node.js, npm, and VS Code are available.

1. Delegate test formulation and source implementation separately. Use the existing operation launcher regression fixture to exercise UAT-01 through UAT-05. Make the test container withhold the local app and observe the actual remote request trace, cache contents, completion status, and staging cleanup. Verify external requests for different app identity and too-low local version and verify that a newer compatible local version is skipped. Update existing test expectations that currently require a compatible local app to be downloaded, retaining their target-selection assertions. Run the new focused regression against the original operation before running it against the fix.
2. Plan symbol downloads with all discovered workspace manifests available regardless of folder order. Skip a declared dependency only when another workspace project has the matching app ID, publisher and name and meets the minimum version. Preserve target selection from the original manifest, external package validation, transitive download behavior, cache isolation, and workspace build behavior. Keep the VS Code command and MCP tool entry points and schema unchanged.
3. Run `node --test test/download-workspace-symbols.test.js` from `vscode-extension`. Obtain independent source and regression reviews and repair any findings. Run the full repository extension regression suite with `npm run validate` from `vscode-extension`, without filters, and check the staged diff and repository failure-handling and path-safety requirements. The extension suite uses local fixtures and does not run live AL/container validation. Seek per-commit confirmation before the phase commit and push. Complete the overall independent review.
4. Verify UAT-06 after the fixed toolset is available in the reproduction workspace. For development validation, use the checked-in Extension Development Host launch configuration and a workspace-local MCP binding. Confirm the direct workspace tool identifies the reproduction workspace, then run `bc_dev_toolset_download_workspace_symbols` followed by `bc_dev_toolset_build_all_apps`. Check the external symbol cache and both build results. The fixed runtime must be active, the direct MCP tools exposed, the bridge running, and the dev and test targets available. Record unavailable checks as pending. Do not publish either app or replace the regular VS Code installation with a development VSIX.

## Validation and delivery

- The test agent formulated and implemented UAT-01 through UAT-05 coverage through the operation launcher. The production agent implemented the planner change separately.
- The focused pre-fix selection `node --test --test-name-pattern 'unpublished local dependency|local candidate' test/download-workspace-symbols.test.js` collected six cases. Four passed and two failed because the exact and newer local candidates made unwanted Test-container requests before Library Assert.
- Independent production review found that skipping an app could lose its propagated external symbols. The test agent added a launcher regression that failed at the missing Test transport request. The source agent repaired traversal across local manifests. Re-review found an API unavailable in PowerShell 7.0. The source agent replaced the traversal's cycle guard with normalized GUIDs and confirmed cycle termination.
- The final focused run, `node --test test/download-workspace-symbols.test.js` from `vscode-extension`, passed all 24 cases with zero skips. The independent reviewers passed the production and test diffs after repairs. PowerShell parsing and `git diff --check` passed.
- UAT-06 passed against the fixed runtime in the isolated Extension Development Host. The direct workspace tool confirmed the reproduction workspace and the active Base manifest. `bc_dev_toolset_download_workspace_symbols` returned completed with exit 0. It downloaded five packages from `XSL-Management` for Base and six from `XSL-Management-test` for Base Test. No remote lookup for XSL Management occurred. `Microsoft_Library Assert_26.5.38752.59041.app` was verified in `Base Test/.alpackages`.
- `bc_dev_toolset_build_all_apps` returned completed with exit 0 and produced both version `1.0.0.0` packages in dependency order, XSL Management followed by XSL Management Tests. The test manifest was verified byte-for-byte unchanged. No publish operation ran against the reproduction workspace. Both projects contain zero AL source files in the tested workspace, so the live check exercised package resolution and ordering using the current manifests.
- The build MCP tool was enabled in the isolated VS Code development profile to run UAT-06. The normal VS Code installation and shared MCP binding were left alone.
- The test agent ran the full unfiltered `npm run validate` from `vscode-extension` on the checked-out task branch with staged source and test inputs. Exit 0, 928 tests, 926 passed, zero failed or cancelled, and two existing cases skipped because Windows file symlinks were unavailable. All seven new dependency cases executed and passed. The staged and executed source and test contents matched.
- The requester approved the staged commit `Fix symbol downloads for local workspace dependencies` on `fix/local-workspace-symbol-dependencies` and push to `origin/fix/local-workspace-symbol-dependencies` by replying “proceed” to the specific commit and push request. Git confirmed that local HEAD and the remote task branch both point to `40290d91539468bc2ada8c4959ac7456479f5b35`.
- Independent overall production and test reviews passed on the pushed commit. The existing build fixture also verifies staging fresh workspace packages and an external library in the dependent compiler's isolated cache. GitHub lists no pull request for the branch.
- The requester approved committing and pushing this status update in the reply “commit and push.”
