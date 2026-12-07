# Skip pull request tests after Markdown-only pushes

## Status

[UAT revision 1](skip-markdown-pr-tests_UAT_2026-12-07.md) was approved on 2026-12-07 by the requester's reply “UAT confirmed.” Plan revision 1 was approved in the reply “proceed.” The initial implementation and API-origin repair are pushed. [Pull request #196](https://github.com/dam-pav/BC-Dev-Toolset/pull/196) is open and the commit and push of the annotation for the remaining Codacy finding are approved.

## Objective

Avoid redundant AL compatibility, extension regression, and packaging jobs when a pull request is opened with only Markdown changes or receives a Markdown-only push after its code was validated. Preserve CI coverage for testable changes and existing explicit reruns.

## Starting evidence

- The clean starting branch is `main` at `ba2f3b7`. Pull request #195 is merged.
- The final commit in PR #195 modified only Markdown task records. Its existing source changes still matched the `pull_request.paths` filters in `.github/workflows/al-compatibility.yml` and `.github/workflows/extension-package.yml`, so compatibility and packaging workflows reran their regression jobs.
- GitHub uses the cumulative PR diff for these path filters. A filter that excludes Markdown can help for a Markdown-only PR, while a Markdown-only push to a mixed PR needs an additional decision.
- GitHub's Actions API returns the prior workflow status, event, and head SHA. The verified PR #195 workflow records returned an empty `pull_requests` array, so it cannot establish arbitrary runs' PR and base identities by itself.

## Plan revision 1

One phase. Use worktree `C:/Projekti/DAM-PAV/BC-Dev-Toolset`, base `origin/main` at `ba2f3b7`, and task branch `fix/skip-markdown-pr-tests`. After the test and review gates and commit confirmation, push to `origin/fix/skip-markdown-pr-tests`.

1. Cover the two PR workflows responsible for AL compatibility and extension packaging, including the Windows and Ubuntu extension regressions and companion build. Retain the existing source triggers, excluding Markdown from the cumulative PR path filters for UAT-01. Use a lightweight shared decision for mixed PRs, and run expensive jobs when the decision does not establish a safe skip. The standalone build-version workflow and external review integrations are outside this change.
2. For UAT-02 through UAT-04, classify the full before-to-after push, including multiple commits and both sides of renames. Require evidence that the same workflow successfully validated equivalent non-Markdown contents for this PR and base. Use verifiable prior run metadata or a small workflow-produced validation record when the API does not provide sufficient linkage. Treat missing data, changed test inputs, unexpected responses, and pending or failed prior runs as reasons to run the applicable suite. Keep manual and scheduled invocation on the normal validation path for UAT-05.
3. Use separate agents for regression tests and workflow implementation. Exercise the decision with Git fixtures and response fixtures covering the approved scenarios plus repeated docs-only pushes, changed base, unavailable metadata and mixed commit ranges. Verify the decision is wired to both affected workflows and their expensive jobs, preserving dependency ordering. Run focused tests, independent source and test reviews, workflow linting or structural validation, then the full unfiltered `npm run validate` from `vscode-extension`. Where hosted PR evidence is available, check the Markdown-only follow-up on the same PR and confirm the expensive jobs are skipped. The exact branch and check results will be recorded before requesting commit confirmation.

## Validation and delivery

- Verified task worktree `C:/Projekti/DAM-PAV/BC-Dev-Toolset` is on `fix/skip-markdown-pr-tests` at base `ba2f3b7e92ee91e5f8b33036e855db08e05ee568`. Production implementation and regression testing were assigned separately.
- The focused baseline run `node --test vscode-extension/test/pr-validation-scope.test.js` collected two workflow tests and both failed at the missing Markdown exclusion. The integrated focused suite passed all 29 tests on Node 24.15.0 and Node 22.23.5 without skips. The suite uses real Git fixture histories and mocked Actions responses. Independent test review prompted sanitizing inherited Git variables and checking the specific recovery text and API calls on each fallback.
- `actionlint` 1.7.12 passed on all three changed workflows. A repository-wide baseline lint flagged existing expression warnings in the version-bump and stable-release workflows. The Node 22 validation decision script parsed and its command-line entry point returned normal validation for a manual dispatch.
- Independent production review and test re-review passed. The full unfiltered `npm run validate` from `vscode-extension` on the staged branch exited 0 with 957 tests, 955 passing, none failing or cancelled, and two existing fixture skips because Windows file symlinks are unavailable. All 29 new regressions passed.
- Hosted PR verification remains pending. The local rename case verifies the validation decision once the workflow is running. A hosted run would also verify GitHub's trigger behavior for a PR consisting solely of a source-to-Markdown rename.
- The requester approved the staged commit `Skip PR validation for Markdown-only updates` on `fix/skip-markdown-pr-tests` and push to `origin/fix/skip-markdown-pr-tests` by replying “approved” to the specific request. Local HEAD and the remote branch both point to `e08df9672dc43173227e566f59396188a27c6714`.
- Independent overall production and test reviews passed on that commit. Hosted follow-up should verify that the evidence artifact is uploaded and found after a successful run and that the expensive jobs are skipped on the next Markdown-only push.
- The requester approved committing and pushing this status update in the reply “commit and push.”
- On PR #196, both workflows uploaded the expected unexpired PR/base/attempt validation artifact on version-bump head `578ec4e`. Local full validation on that head passed with 955 tests and two existing Windows file-symlink skips.
- Codacy flagged the authenticated API destination and three test fixture file reads. The production repair pins the API origin to GitHub.com and falls back to running validation on mismatches before any request. The test repair consolidates the fixture reads at one contained sink and adds a CLI regression for rejecting unexpected API origins without exposing credentials. The new regression reproduced the issue on `578ec4e` with a network stub and passed after the repair. Independent reviews passed.
- All 30 focused repair tests passed on Node 22 and 24. Full unfiltered `npm run validate` passed on the staged repair with 958 tests, 956 passing, none failing or cancelled, and two existing Windows file-symlink skips.
- The requester approved committing `Restrict CI validation lookups to GitHub` and pushing to `origin/fix/skip-markdown-pr-tests` in the reply “commit and push.” The pushed revision is `bb506b22aa5818d1beecb8eae0e8c9454320debd`. Both workflow scope jobs succeeded and uploaded the expected PR/base/attempt evidence.
- Codacy reanalysis cleared the three file-access findings and continued to flag the authenticated fetch with its generic SSRF rule. The follow-up annotates that call with the single rule ID. The fixed GitHub HTTPS origin, validated request path and redirect rejection remain in place. Independent review passed and all 30 focused tests passed. The exact Codacy rule recognized the annotation in a local Opengrep fixture. Full unfiltered `npm run validate` passed again with 958 tests, 956 passing, none failing or cancelled, and two existing Windows file-symlink skips.
- The requester approved committing `Annotate validated GitHub API request` and pushing to `origin/fix/skip-markdown-pr-tests` in the reply “commit and push.” Hosted Codacy reanalysis and the Markdown-only follow-up remain pending.
