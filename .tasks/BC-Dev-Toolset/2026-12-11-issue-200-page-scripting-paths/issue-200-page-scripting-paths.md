# Issue #200 Share page scripting paths and honor AL-Go recording selection

## Status

- Objective and acceptance criteria are defined in [issue #200](https://github.com/dam-pav/BC-Dev-Toolset/issues/200).
- The user approved plan revision 1 on 2026-12-11 by replying “proceed” to the request to confirm that plan.
- The implementation and first PR repair are pushed. The user approved the validated CI fixture repair for commit and push.
- The user approved the tested phase commit and push by replying “proceed” to the confirmation request. The user approved the delivery record commit and push by replying “commit and push”, then authorized the pull request by requesting “prepare PR”.
- The specified installed copy of the phased-development skill was absent. The skill and its UAT reference were read from `C:/Projekti/SICOM/_code/Skills/skills/phased-development`.

## User acceptance tests

- The user approved [UAT revision 1](issue-200-page-scripting-paths_UAT_2026-12-11.md) on 2026-12-11 by replying “proceed” to the request to approve that revision.
- Fixture validation covered all eight approved scenarios. Live replay was outside the approved local check scope.

## Plan revision 1

Use one phase for settings, replay integration, migration guidance, and regression coverage. The proposed branch is `dam-pav/issue200` from `main` at `ae6adb5` in the primary worktree. Push approved commits to `origin/dam-pav/issue200`. The current local and remote `main` agree and the proposed remote task branch was absent when checked.

1. Reuse the workspace and app folder context to find the AL-Go projects whose apps the workspace runs. Apply the locally available AL-Go settings layers for each owning project, respecting AL-Go's array merge and overwrite behavior. Resolve files, directories, and wildcards from each owner's project root, deduplicate overlapping matches, and exclude unrelated projects. Document how CI-only settings affect comparisons with a local run. Use the existing operation entry points and verify behavior against the [AL-Go settings reference](https://github.com/microsoft/AL-Go/blob/main/Scenarios/settings.md) and [settings reader](https://github.com/microsoft/AL-Go/blob/main/Actions/.Modules/ReadSettings.psm1).
2. Resolve `recordingsPath` and `pageScriptTestResultsPath` independently. Prefer the effective AL-Go recording selection when present and the shared workspace values for their applicable paths, with legacy local values as fallbacks. Resolve relative shared paths from the workspace and preserve existing local path behavior. Add both shared schema properties, mark the local properties deprecated, remove them from both local settings generators, and document migration.
3. Use a single preflight in the PowerShell operation reached by VS Code and MCP. Validate the selected recordings and results path before building, preparing containers, or launching replay. Validate path containment for project-relative specifications and validate configurable directories at the settings boundary. Report unmatched or invalid input as an expected failure with the source setting, project or workspace, corrective guidance, and failed status. Pass only the resolved recordings to the installed replay interface and keep separate output directories and outcomes for compatibility targets.
4. Delegate production and test changes separately, reproduce the new regressions before the fix where feasible, and run focused tests on each repair. Obtain independent production and test reviews. Run unfiltered `npm run validate` from `vscode-extension` on the reviewed candidate, validate changed JSON, and run standalone `node --check vscode-extension/mcp-server.js` if that file changes. Inspect the final diff for failure propagation and path containment, then follow the commit confirmation, push, and overall review workflow.

| UAT | Planned automated evidence |
| --- | --- |
| UAT-01 | Fixture with conflicting AL-Go, shared, and legacy settings, observed through both launch paths |
| UAT-02 | Multi-project fixture with repository and project settings, project-relative file, directory and wildcard inputs, and a recording folder inside a test app |
| UAT-03 | Shared-only workspace replay and output selection |
| UAT-04 | Existing legacy-only settings replay and output selection |
| UAT-05 | Independent shared overrides and local fallbacks for both keys |
| UAT-06 | Launcher and MCP failed status, red failure heading, project and setting diagnostic, correction, and no build, target preparation or replay |
| UAT-07 | Compatibility wrapper reaches two distinct results directories and preserves target outcomes using a shared results root |
| UAT-08 | Both new settings generators omit the keys, schemas retain legacy compatibility, and the settings reference includes migration guidance |

The local source-based regression uses Node.js 24.15.0, npm 11.12.1, and PowerShell 7.7.1, all available in the worktree environment. Replay 0.1.139 is installed. Exercise the launch paths with fixture workspaces and a replay stub that captures inputs, output directories, and failure status. A live Business Central web-client replay and the AL compiler matrix are outside local validation for this tooling-only change. The repository's PR workflows provide their own checks after delivery to the task branch.

## Repository and delivery

- Primary worktree is `C:/Projekti/DAM-PAV/BC-Dev-Toolset`. It was clean on `main` at `ae6adb5` when work started.
- Verified task branch `dam-pav/issue200` was created from `main` at `ae6adb5` in the primary worktree. The intended push destination is `origin/dam-pav/issue200`. The branch initially carried only the task records.
- Phase commit `850036e154f7506665091eaabc75d6e08cd48204` was pushed to `origin/dam-pav/issue200`. The branch was clean and the live remote ref matched local HEAD when verified.
- [PR #201](https://github.com/dam-pav/BC-Dev-Toolset/pull/201) is open into `main`. Merge is pending.

## Phase evidence

- Test design and implementation were delegated separately. The test agent owns `vscode-extension/test`. The production agent owns the shared PowerShell operation, settings defaults and schemas, and README.
- The production design uses one preflight before build and container preparation, preserves legacy path behavior, and passes exact recording selections to replay. The test agent will check the pre-change behavior before the source changes land where feasible.
- Before the fix, the focused Node run for legacy-only settings and unmatched selection exited 1. Both the VS Code command and MCP capture reproduced the invalid-selection regression, reaching target preparation and emitting a raw path exception. The legacy-only case exposed a replay stub problem under repair. A first broader run also failed the shared schema assertion as expected.
- After repairing the fixture replay stub, the same three-case run retained both intended failures and passed the legacy-only positive control. A separate pre-fix test reproduced the extension defaults discrepancy for `recordingsPath`.
- Nine focused checks passed for invalid selections, including failed status and diagnostic propagation from VS Code and MCP, no dependent steps, invalid AL-Go types, relative path escapes, and a junction. Successful replay and the full suite are pending.
- The first integrated focused run passed 73 of 76 checks. All new runtime acceptance cases passed. Two migration tests await the corresponding schema and defaults changes. The existing preparation regression caught a safely reportable platform mismatch that the new target error boundary masked. Production repair is in progress.
- After the migration changes and the platform diagnostic repair, the integrated seven-file focused run passed 126 tests with zero failures and zero skips. The run covered `page-script-settings.test.js`, `test-preparation.test.js`, `mcp-server.test.js`, `compatibility-operations.test.js`, `settings-schema.test.js`, `readme-onboarding.test.js`, and `workspace-mgt.test.js`. The test reviewer was assigned the actual diff.
- Independent test review requested coverage for Git root discovery from a nested workspace and for replay prerequisite failure, exit status, and cleanup. Independent production review reproduced Windows path normalization corrupting grouped UNC patterns and found the official replay wrapper can throw after a nonzero native exit. The respective agents are repairing the findings.
- Targeted repair checks passed for the nested Git project, missing replay prerequisite, replay wrapper exit status and cleanup, stopped later batches, UNC path preservation, conditional workflow matching, and legacy junction paths. Production re-review verified the main repairs and requested two smaller changes for AL-Go environment and user settings.
- The next focused run passed 130 tests and found two runtime sync assertions with stale revision constants. The test agent is updating the fixtures to exercise revision 81 to 82.
- Both AL-Go parity changes passed their new fixtures. The runtime sync fixtures passed after updating them to exercise revision 81 to 82. The final focused run exited 0 with 134 tests passed, zero failed, and zero skipped.
- Final independent production and test re-reviews passed with no unresolved findings. PowerShell parsed all changed scripts, changed JSON files parsed, and `node --check vscode-extension/mcp-server.js` passed.
- Unfiltered `npm run validate` from `vscode-extension` exited 0 after 126 seconds on staged tree `2ffc53be15a80b75be8532917d9143faafda10ba`, verified before and after execution. Of 1,032 tests, 1,030 passed, zero failed, and two unrelated file-symlink tests skipped because file symlinks are unavailable. All issue #200 cases ran. Only this record was updated after the passing run.
- The phased-development skill requires user confirmation of the concrete staged phase. No task-scoped commit autonomy was requested.
- Independent overall production and test reviews passed on the pushed SHA. They confirmed the eight approved UAT outcomes, all independent review repairs, and matching committed production and test inputs from the passing full regression tree. There are no unresolved findings.
- The approved delivery record commit is `docs: record issue 200 phase delivery`. Its only change is this record.

## Pull request follow-through

- Delivery record commit `5b1aa61c688647420b670c46e0ee77750ef930f1` was pushed and verified before opening the PR. GitHub then advanced the PR to `166043169e34e23b40e0bf318732a046635c5e8c` with its automatic extension version update to 1.11.28. The local branch was fast-forwarded to that SHA.
- GitHub held the PR workflows after the version bump. The explicit GitHub Actions approval started the compatibility, extension package, and version-check workflows on the new head.
- Codacy reported two PowerShell automatic variable assignments in recording traversal and one fixture test source read lacking the repository path-containment helper. Production and test repairs were delegated separately. Full validation and commit approval are pending.
- The automated code review identified lost recovery guidance for known Docker preparation failures and a repository-name parity issue in AL-Go conditional settings. Focused fixtures reproduced loss of the Docker diagnostic and fallback to shared recordings where a short repository name should match. Repairs also preserve the native code and stop dependent work when engine inspection fails.
- Both Windows compatibility runs and Ubuntu package validation failed the page script fixtures on PR head `1660431`. The PowerShell transcripts showed discovery trying to invoke several Git executable paths as one command. The resolver now selects the first matching Git application in PATH order, and a fixture with two executable paths reproduced the hosted failure before the fix.
- The repair also makes Docker identify the selected test container before treating it as missing. A status 17 inspection error reproduced the prior dependent cleanup and is now reported without exposing backend output or starting cleanup, creation, or replay.
- The focused Node 22.24.0 run passed 51 tests with zero failures or skips. Final independent production and test reviews passed. Full local regression on the reviewed repair is in progress.
- The first unfiltered repair regression exited 1 on staged tree `ba0a7b9bbbe7483a18605bf88fd7e5c664190963`. It recorded 1,032 passes, three failures, and two unrelated file-symlink skips. The backup readiness failure lost the backup-specific stage context. Two restore fixtures still mocked the old running-state interface. Focused repair and independent re-review are in progress.
- Backup now keeps the source-readiness stage and backup side-effect context along with the safe Docker cause. The restore fixtures exercise their original forwarding and failure assertions with the structured inspection interface. All 156 affected tests passed and independent re-reviews cleared both repairs.
- Final unfiltered `npm run validate` from `vscode-extension` exited 0 in 141.1 seconds on staged tree `ec137ae6a49773ebcbea6d3a1da01eb4633a63cd`, verified before and after the run. There were 1,035 passes, zero failures, and two unrelated file-symlink skips. All issue #200 and repair regressions ran. Only this record was updated after the passing run.
- The user approved the tested repair by replying “commit and push”. The approved commit message is `fix: address page scripting PR findings` for `origin/dam-pav/issue200`. After the fix is pushed, verify the PR head, resolve the two addressed review threads, and monitor the new checks.
- Repair commit `f0dd53bd0054fb19038c8ca28f737e16cd0a0d39` was pushed and matched the live PR head. Both addressed review threads were resolved and verified. Final overall production and test reviews passed. Codacy passed on this head.
- The next Windows compatibility run got past Git discovery but failed 20 result-path assertions. The fixture used Windows' short alias for the temporary directory and PowerShell reported its canonical path. A test-only repair will canonicalize the owned fixture root while retaining assertions for the exact result directories and replay location.
- Exact `f0dd53b` fixtures reproduced the Windows path comparison failures using a genuine 8.3 temporary directory alias. Ubuntu reproduced one failure with the hosted Node 22.23.5 and PowerShell 7.6.10 versions. PowerShell expanded a glob passed through the fixture's native Node arguments, whereas the real replay wrapper supplies that pattern through `bc_player_tests`. The repaired fixture mirrors that transport and restores the variable.
- On the repaired fixtures, all 36 page-script tests passed under Node 22.24.0 on Windows with a genuine short alias, and all 36 passed under the exact Ubuntu-hosted Node and PowerShell versions in WSL. The independent test review passed after the fixture's directory creation path was validated.
- Unfiltered `npm run validate` passed in 145.2 seconds on staged tree `69bd79f6a00943a29d23f03a4194fae473c6b0f7` with 1,036 passes, zero failures, and two unrelated file-symlink skips. Both targeted fixture repairs ran. Only this record was updated after the passing run.
- The user approved the staged, test-only commit `test: stabilize page scripting fixtures across CI platforms` and push to `origin/dam-pav/issue200` by replying “commit and push”. After pushing, verify the new PR head and monitor the rerun.
