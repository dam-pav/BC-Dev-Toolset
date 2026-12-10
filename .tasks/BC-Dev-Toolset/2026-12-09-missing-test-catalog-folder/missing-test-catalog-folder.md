# Report missing workspace folders during AL test discovery

- Objective. Report a stale workspace folder as an actionable configuration error when reading the AL test catalog.
- Evidence. OTP listed a missing BCQuality checkout. Catalog discovery returned `ENOENT`, which MCP displayed as HTTP 500. Correcting the folder entry restored discovery of 13 Payroll NKBM test codeunits.
- Acceptance criteria. The user approved [UAT revision 1](missing-test-catalog-folder_UAT_2026-12-09.md) on 2026-12-09 by replying “proceed” to the request to approve that revision.
- Status. Implementation and review are complete on the task branch. Merge into `main` is pending in [PR #199](https://github.com/dam-pav/BC-Dev-Toolset/pull/199). The user approved plan revision 1 on 2026-12-09 by replying “proceed” and approved the staged phase commit and push by replying “commit and push.”
- Repository. `C:/Projekti/DAM-PAV/BC-Dev-Toolset` is on `fix/missing-test-catalog-folder`, created from `main` at `52576a6`, with only the task records changed at branch creation. The intended push destination is `origin/fix/missing-test-catalog-folder`. Node.js 24.15.0 and npm 11.12.1 are available.

## Plan revision 1

Use one phase on `fix/missing-test-catalog-folder`, based on `main` in the current worktree. Push approved commits to `origin` under that task branch.

1. Detect `ENOENT` while resolving each authorized local workspace folder. Produce a Toolset-authored diagnostic with the folder identity and recovery instructions. Preserve failed discovery and avoid returning a partial catalog.
2. Carry the known configuration failure through the authenticated bridge to MCP preflight and selected-run validation, and surface it in the VS Code picker. Use a structured reason with validated display data and render trusted recovery text. Preserve generic handling for unexpected preflight failures. A catalog-dependent request must stop before terminal launch and a failed picker must preserve saved selections.
3. Add a filesystem-backed regression for a workspace that mixes valid AL apps with a stale folder and succeeds after repair. Add entry-point coverage for picker and bridge failure, blocked test launch, and MCP failed status and diagnostics. Verify a valid non-AL reference folder permits successful discovery. Exercise the focused tests before and after the fix, then complete independent production and test reviews.
4. Run `node --check vscode-extension/mcp-server.js` from the repository root and `npm run validate` from `vscode-extension` after review. The latter runs all extension Node tests. Catalog discovery and the guarded failure occur before terminal launch and require no compiling, Business Central container, or runtime deployment. The existing VS Code and bridge test harnesses exercise the affected entry points without a production installation.

| UAT | Planned evidence |
| --- | --- |
| UAT-01 | Catalog fixture, authenticated route response, and MCP preflight diagnostic and failed status |
| UAT-02 | VS Code picker path with missing folder, visible recovery instructions, and preserved saved selection |
| UAT-03 | Selected-run route stops before launch when catalog resolution fails |
| UAT-04 | Catalog fixture succeeds after restoring the folder, and MCP preflight exposes the catalog and run questions |
| UAT-05 | Catalog discovery succeeds with an existing folder that contains no AL manifest |

## Phase evidence

- Before implementation, the test agent ran `node --test --test-reporter=dot test/mcp-server.test.js test/test-codeunit-entry-points.test.js test/test-codeunit-selection.test.js` from `vscode-extension`. It exited with status 1. All five new regressions failed at their intended assertions, and the existing focused tests passed.
- After implementation, the test agent ran the same three files with `--test-reporter=spec`. All 75 tests passed without skips, including six new regressions for missing folders, safe diagnostics, blocked launches, unchanged selections, and successful recovery. The sixth regression verifies that a malformed folder label from the bridge is not exposed.
- Independent test review passed. Independent production review found two gaps. Duplicate or unusable folder labels could leave recovery instructions ambiguous, so the repair includes the workspace entry position. In a single-folder VS Code window, the picker could report a selection-storage error before detecting the missing folder, so the repair resolves the catalog before reading the saved selection.
- The test agent reproduced both review findings before repair. The final focused run of the same three files passed all 76 tests without skips, including seven new regressions. Independent production and test re-reviews cleared both repairs.
- The test agent verified that the working tree matched the staged extension sources before and after the full checks. `node --check vscode-extension/mcp-server.js` passed. Unfiltered `npm run validate` from `vscode-extension` exited 0 with 997 passed, 2 skipped, and 0 failed out of 999. The unrelated assembly extraction and BCQuality tests skipped because file symlinks are unavailable. All catalog regressions ran.
- The approved commit covers the missing-folder diagnostic and execution guard, the seven regressions, and the task records.

## Delivery status

- The approved phase commit `dce9d23934e7bf493b171ef1f4cde456c0fc0c8b` was pushed to `origin/fix/missing-test-catalog-folder` on 2026-12-09. The remote branch was verified against the local commit.
- Independent overall production and test reviews cleared the committed diff against all five approved scenarios. The production reviewer reran all 76 focused tests successfully and checked MCP syntax and committed whitespace.
- The follow-up status record was pushed as `aaa19da90e1077125b06488d225f11820d717292`. The automated code review of that revision completed with no findings.
- [PR #199](https://github.com/dam-pav/BC-Dev-Toolset/pull/199) targets `main`. GitHub Actions bumped the extension version to `1.11.27` at `fad98a4c083cbaa0fb8bfe9963cfb3b43addac7d`. All seven checks passed on that revision, covering the version workflow, the stable and prerelease AL compatibility jobs, the companion build, and Ubuntu extension validation and packaging. No review conversations were open.
- The completed task record and removal of its unfinished-task entry form the finalization commit. The final PR head needs a fresh check and review observation before readiness. Merge remains pending.
