# Skip pull request tests after Markdown-only pushes

## Status

[UAT revision 1](skip-markdown-pr-tests_UAT_2026-12-07.md) was approved on 2026-12-07 by the requester's reply “UAT confirmed.” Plan revision 1 was approved in the reply “proceed.” Implementation, independent reviews, and full local regression passed. The approved phase commit is pushed. Pull request and hosted verification are pending.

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
- Independent overall production and test reviews passed on that commit. There is no pull request for the branch. Hosted follow-up should verify that the evidence artifact is uploaded and found after a successful run and that the expensive jobs are skipped on the next Markdown-only push.
- The requester approved committing and pushing this status update in the reply “commit and push.”
