# Ship BC Dev Toolset skills with the VS Code extension

Move the skills and guidance for using BC Dev Toolset operations out of the team-curated repository and into the extension. Users should receive updates with the extension even when the team-curated repository is unavailable.

## Status

- Implementation and review are complete. [PR #203](https://github.com/dam-pav/BC-Dev-Toolset/pull/203) merged into `main` on 2026-12-18 at `76d9ae5`. The curated repository cutover remains local and will follow extension availability under the requester's control.
- The requester accepted revision 1 as an outline, clarified the two-repository transfer, then expressly authorized the immediate local move and removal described in [UAT revision 2](bundled-toolset-skills_UAT_2026-12-18.md). The requester will control when the curated changes are pushed. The requester subsequently said “proceed” after the revised deployment plan and AL MCP routing proposal.
- The local content move is complete. The Toolset checkout holds both skills under `vscode-extension/assets/skills`, including AL agent metadata. The curated checkout has uncommitted edits that remove the old copies and update its catalog, router, lifecycle and Toolset references.
- The task branch is `feat/bundled-toolset-skills`, created from the verified `origin/main` at `c8bb6df` in the primary BC Dev Toolset worktree. The intended push destination after approval is `origin/feat/bundled-toolset-skills`.
- Before the migration, the extension already shipped VS Code chat instructions, generated global Codex instructions, and provided MCP server instructions. The curated repository was clean on `main` and contained the two Toolset-dependent skills as well as references to them in its catalog, entry protocol, and related workflows.
- The installed phased-development path specified in the user instructions is absent. The skill and its UAT reference were found in the configured team checkout.
- Verified the destination frontmatter and agent metadata, the absence of the old curated skill entry files, and the absence of tracked curated links to the old skill paths. Both working diffs passed `git diff --check`.
- Phase 1 implementation, independent reviews, and final regression verification are complete. The requester approved the staged `feat: ship built-in BC Dev Toolset skills` commit and push to `origin/feat/bundled-toolset-skills` with “commit and push.” No curated repository commit or push was approved.

## Extension deployment plan, revision 2

Status is approved by the requester's “proceed.” Use **Built-in Skills** in user-facing labels. The requester prioritized GitHub Copilot and Codex, with portable skills and instructions for other agents and one maintained source per item.

Use the latest fetched `origin/main` as the base for a dedicated `feat/bundled-toolset-skills` branch. Carry the local migration edits into the task branch without changing the curated checkout's publication state. Recheck the base and worktree before switching.

Use one implementation phase for UAT-01 through UAT-07. Keep one packaged directory per skill and one shared Markdown source for Toolset policy. Register the packaged skills through VS Code's `chatSkills` contribution for Copilot. For standalone Codex, use its native user-level skill discovery with managed links to the packaged directories where supported. Verify Windows link behavior, upgrades and recovery. If linking is unavailable, use a small managed reference or generated files only where the client requires them. Use native extension discovery before adding per-client filesystem registrations and verify any duplicates surfaced within VS Code.

Use the shared Markdown policy for the VS Code `chatInstructions` contribution. Keep Codex's existing managed global instruction mechanism and generate its content or reference from the shared policy. Offer other MCP clients access to that policy through the Toolset server. Keep server-specific runtime instructions close to the server and avoid hand-maintained copies of shared policy.

Reuse the extension's existing ownership and path-safety conventions to install and refresh skills on activation or update, independently of external source settings. Preserve user-owned content, report conflicts and update failures with recovery guidance, and keep the development host isolated from the regular agent configuration. Align deployment docs and first-party guidance with scoped AL MCP lookups and Toolset workspace builds. Document discovery and host filesystem limitations for third-party agents.

Cover Copilot and standalone Codex discovery, fresh install, refresh, absent external sources, ownership conflicts, update failure, and curated cutover with focused tests or structural checks. Run `npm run validate` in `vscode-extension`, validate modified JSON if applicable, and run `node --check vscode-extension/mcp-server.js` if that file changes. Verify packaging and representative discovery in the checked-in Extension Development Host with isolated destinations. Obtain independent test and implementation review before requesting any commit approval. Leave the curated repository push to the requester.

## Proposed AL MCP routing

Use the AL and AL Symbols MCP tools proactively for project diagnostics, symbol and reference lookup, translation search, and project-local object ID checks. Load the requested project or its effective dependency cache when required. Report diagnostic lookup separately from fresh compilation.

Retain Toolset precedence for requested compilation and workspace validation when its build operation is exposed, and for managed symbol refresh, publishing, and test environment preparation. When the Toolset build tool is unavailable, the standalone AL MCP can be used if the selected project and its effective cache and assembly settings are established and supported.

Consider a narrow exception for an intentional rerun of an explicitly identified test method or codeunit on a known test target with the required build and fixtures already deployed. Report the build and target tested. Use the Toolset test operation when validating pending edits or when its preparation, runner, or isolation behavior matters. A failed operation does not authorize rerunning it through another tool.

## Phase 1 verification

- Independent production review identified recovery after interrupted link publication and serialization of Disable with startup reconciliation. Repairs were independently re-reviewed. Test review added coverage for both sides of the pending ownership journal, exact preservation of a retargeted personal link, and the actual Configure/Disable command queue with isolated homes.
- The VSIX file list includes both skill manifests, the AL agent metadata, the shared policy, and both helper modules. The checked-in Extension Development Host exposed both skill contributions from the development checkout on VS Code 1.151.0. An activation smoke run passed after making the installed Microsoft AL Language and VS Code Git dependencies available in the isolated host. Live model selection of a skill was outside the smoke check.
- The first full validation found a README order regression. Moved the Built-in Skills section to preserve BC Data and BCQuality chapter adjacency. The final focused run passed 26 tests. The final `npm run validate` ran against the staged extension source and tests with 1,048 passed, zero failures, and two existing Windows file-symlink checks skipped. The new Windows junction tests ran and passed. MCP syntax, package JSON parsing, and staged whitespace checks also passed.

## PR follow-through

- Phase 1 commit `d8432a3` was pushed to `origin/feat/bundled-toolset-skills`. GitHub's version workflow advanced the branch to `4c5e875` with extension version 1.12.2. The local branch was fast-forwarded and the held validation runs were approved for that head.
- Overall review and automated PR review identified two in-scope repairs. Folder-only VS Code sessions can use known project and settings context without a saved workspace file. Automatic Settings opt-out reports failed skill cleanup to the user and preserves failure status and partial-change information. Both regressions were observed failing before the repair.
- Codacy also raised five analyzer findings on the first PR head. The repair validates the shared policy path at the filesystem boundary, explicitly handles temporary record cleanup failures, and simplifies the test fixtures' resource reads, assertions, and module loading.
- Independent production and test reviews found no blockers. The corrective staged revision passed all 21 focused tests and `npm run validate` with 1,050 passed, zero failures, and two existing Windows file-symlink skips. MCP syntax and staged diff checks passed.
- The requester approved the staged `fix: address built-in skills PR feedback` commit and push. The repair was pushed as `e238b53`, and both addressed GitHub review threads were verified resolved.
- Codacy cleared four findings on `e238b53`. The remaining ESLint rule flagged the fixed packaged policy read. Independent review confirmed that the narrow ESLint suppression covers one rule on one read contained by the authorized extension root. `npm run validate` passed again with 1,050 passed, zero failures, and two existing Windows file-symlink skips. The requester approved committing and pushing the suppression, which is published as `1d2c750`.
- On `1d2c750`, all eight GitHub checks passed, including Codacy, the companion build, stable and prerelease AL compatibility, and Ubuntu validation and packaging. Both review threads were resolved and no new actionable findings were open. Independent overall review covered the implementation and tests. Extension Development Host activation and contribution discovery were verified. Live agent selection and publishing the curated cutover remain outside the completed verification.
- PR #203 merged before the task closeout was committed. The documentation follow-up carries the verified merge record and removes the unfinished-task entry.
