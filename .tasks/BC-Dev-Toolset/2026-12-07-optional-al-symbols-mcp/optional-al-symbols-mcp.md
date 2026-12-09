# AL MCP setup for Codex and GitHub Copilot

- **Objective** Add optional installation and registration for the AL Dependency MCP Server. Register and maintain the standalone Microsoft AL MCP Server bundled with AL Language when the Toolset's Codex integration is enabled.
- **Status** Complete. Pull request [#197](https://github.com/dam-pav/BC-Dev-Toolset/pull/197) was merged into `main` as `f4d4c7b` on 2026-12-09.
- **UAT** [AL MCP setup, revision 4](optional-al-symbols-mcp_UAT_2026-12-07.md)
- **UAT approval** The requester replied “proceed” on 2026-12-07 immediately after being asked to approve revision 4.
- **Plan approval** The requester replied “proceed” on 2026-12-07 immediately after being asked to confirm implementation plan revision 1.
- **Worktree** `C:/Projekti/DAM-PAV/BC-Dev-Toolset` on `dam-pav/al-mcp-registration`, based on `main` at `fd3466f`; intended destination `origin/dam-pav/al-mcp-registration`.

The current Codex command maintains the `bc-dev-toolset` entry. The existing `al-symbols-mcp` registration on this machine launches an npm package through `npx`. The proposed prerequisite provides a durable installation users can discover without relying on npm's transient execution cache.

Revision 2 includes GitHub Copilot in VS Code. Choosing the optional server during prerequisite setup also makes it available in Copilot without requiring a manual MCP edit. Codex setup remains under Configure Codex MCP Integration.

Revision 3 adds the standalone Microsoft server. The old Codex entry was removed and the remaining Copilot entry references the missing AL Language 17.0 executable. The installed AL Language 18.1 extension supplies the executable at a different location. Live discovery verified 16 tools. The proposed setup recognizes the specific stale stock launcher, preserves custom registrations, and keeps managed definitions current as AL Language changes.

Revision 4 limits management of the Microsoft standalone server to Codex. GitHub Copilot in VS Code can use the AL Language extension's built-in tools. The existing Copilot entry for Microsoft's standalone server may be cleaned up separately. The optional third-party server retains its proposed Copilot setup.

## Implementation plan revision 1

Base the task on `main`, observed at `fd3466f` and tracking `origin/main`. Use branch `dam-pav/al-mcp-registration` in the current repository and push the verified phases to the matching branch on `origin` after their commit gates. Node, npm, PowerShell, VS Code, and the Microsoft AL server are available. Confirm that the checked-in Extension Development Host uses isolated client settings before running integration checks.

### Phase 1. Microsoft AL MCP registration for Codex

- **Scope** UAT-10 through UAT-15. Reuse the Toolset's ALTool discovery and Codex reconciliation. Locate the launcher from the installed Microsoft AL extension, register it through Configure Codex MCP Integration, and refresh managed entries on extension activation. Recognize the stale stock launcher, preserve customized entries, respect disablement, and report an unavailable launcher without interrupting core setup.
- **Entry points** Configure and Disable Codex MCP Integration, plus the activation reconciliation. Existing Toolset entries, adjacent Codex settings, and Copilot configuration are preserved.
- **Verification** Focused launcher and Codex configuration tests cover absent and changed paths, stale versus customized entries, repeated activation, disabled integration, and failed or skipped setup. Use isolated configuration to verify actual Microsoft server discovery and a read-only project query. Run `npm run validate` from `vscode-extension` before the phase commit.

### Phase 2. Optional AL Dependency MCP installation and client setup

- **Dependency** Phase 1 registration and ownership rules.
- **Scope** UAT-01 through UAT-09. Offer a durable, opt-in npm installation through Install/Update Prerequisites. Verify installation before making it available to Copilot in VS Code. Configure Codex MCP Integration detects the installed server without downloading it. Both setup paths preserve existing user definitions and report installation and client registration outcomes accurately.
- **Entry points** Install/Update Prerequisites, the VS Code MCP provider or supported Copilot registration path, and the Codex configure and disable commands. Sync the runtime copy and update the applicable setup documentation.
- **Verification** Focused prerequisite and registration tests cover acceptance, skip, a preexisting installation, failed npm launch or install, retry after Copilot registration failure, and duplicate or customized configurations. Validate PowerShell syntax, parse any changed JSON, and run `npm run validate` from `vscode-extension` before the phase commit. Smoke-test package listing and symbol lookup through the isolated development configuration.

Use the full extension validation suite each phase. Exercise install and failure cases with controlled fixtures and an isolated client profile. AL product builds, container provisioning, Marketplace installation, and live publishing are outside this registration change. Review both phases independently and verify the combined behavior against the approved UAT before delivery.

## Phase 1 progress

- Independent test and production assignments started on the approved branch. Full regression and phase commits are pending.
- The installed AL Language 18.1 launcher was discovered with MCP capability. The generated stock registration started the server and exposed 16 tools. A read-only dependency query on a temporary copy of the test app with its package cache returned the expected dependencies. An initial manifest-only fixture produced an empty dependency list, so the repeat used the app's package cache. Neither check edited Codex or Copilot settings.
- Before implementation, the Configure and activation tests failed at the missing Microsoft AL registration. Review and targeted regressions then covered neighboring TOML comments, escaped server keys, manually changed launchers, concurrent configuration edits, safe failure diagnostics, and retry. The production re-review found no open defects. The focused command tests passed six of six after the final setting and instructions-preservation assertions.
- The package manifest parsed successfully. The live Codex and Copilot configuration file hashes matched before and after the integration checks.
- Independent production and test reviews passed. The test re-review verified failure results, preservation of configuration and global instructions, cleanup, and retry. Both unfiltered `npm run validate` runs from `vscode-extension`, including the independent test agent's run, passed on the staged candidate with 969 passing, two skipped, and zero failing tests. The two existing file-symlink tests skipped because this Windows environment does not provide file symlinks. No phase acceptance test skipped.
- **Commit confirmation and push** The requester replied “proceed” after the staged Phase 1 commit and push were presented. Commit `6892e65` (`feat: maintain Microsoft AL MCP registration for Codex`) was pushed to `origin/dam-pav/al-mcp-registration`.

## Phase 2 progress

- Production and test work were assigned separately on the approved branch. Full regression and reviews are pending.
- Installed `al-mcp-server@2.5.0` into an isolated npm prefix with lifecycle scripts disabled and verified the version. An initial offline install failed with `ENOTCACHED` because a dependency was absent from the npm cache. The normal install from the registry succeeded.
- The isolated package started without VS Code or a persistent server process. With the Microsoft extension's bundled ALTool specified, it exposed six tools, loaded seven packages from the test application's symbol cache, and found the Customer table. No live MCP client config was edited.
- Generated Codex and Copilot registrations agreed on the installed Node command, package entry point, and ALTool path. The generated Copilot definition was exercised via MCP stdio against the isolated npm installation, returning the same seven loaded packages and Customer symbol.
- Independent review identified that the initial optional step inherited the elevated prerequisites token. The repair keeps npm, package verification, and Copilot registration in the initiating non-elevated terminal after successful core setup. Regression tests will cover that boundary and unsuccessful post-install verification.
- Review also found that the upstream package can fall back to a global AL executable after an AL Language update invalidates a recorded path. Managed definitions will check the bundled launcher before starting the upstream server and report setup guidance if the launcher is unavailable.
- The final production review and independent test source review passed. The managed launcher verifies the bundled ALTool at launch and checks it before forwarding MCP input. Copilot saves preserve existing file permissions and reject concurrent updates. The final focused run passed 21 Node tests and all six other prerequisite assertions, including the batch boundary. The PowerShell sidecar harness timed out before its assertions at both bounded attempts while the Windows command host was unusually slow and repeatedly disconnected. The final guarded-server smoke test also timed out in that interval.
- Phase 2 has not been staged, committed, or pushed. Complete the sidecar check and guarded MCP smoke test, then run full regression before requesting Phase 2 commit confirmation.
- A minimal noninteractive PowerShell command unrelated to the repository also stalled without output. The isolated Phase 2 tests and package smoke checks did not change live Codex or Copilot settings.
- On resumption on 2026-12-09, the independent test agent passed all 62 focused tests, including the actual PowerShell sidecar harness covering nine scenarios. The final guarded launcher from generated client settings also passed: six tools discovered, seven packages loaded, and the Customer table found. Both client definitions were checked in an isolated configuration. No live client settings were edited.
- The first full run on 2026-12-09 reported 984 passed, two failed, and two skipped. The failures were stale runtime-sync fixtures that still expected revision 80. The fixtures now verify an upgrade from revision 80 to 81 and assert exactly one synchronization. Both repaired tests passed independently of full regression, the test-only change passed independent review, and full regression is running on the restaged candidate.
- The second full run after the fixture repair reported 937 passed, two expected file-symlink skips, and one failure starting the MCP test file. The focused run of that file passed all 49 tests. The unfiltered retry with two workers stalled for more than seven minutes after 33 passing tests and one expected skip. The test agent stopped the owned validation run. No Phase 2 commit or push occurred.
- The requester asked to retry on 2026-12-09. The test agent ran unfiltered `npm run validate` from `vscode-extension` on the unchanged staged implementation with default workers. It exited 0 with 986 passing, zero failing, and two existing tests skipped because file symlinks are unavailable on this Windows host. No phase acceptance test skipped. The diff check also passed.
- Both READMEs now credit Stefan Maron and link to the original AL Dependency MCP Server repository. No production or test source changed after the passing validation.
- The final independent review of both phases found no blocking issues. It verified that the two registrations are managed independently, existing custom settings are preserved, and runtime synchronization uses revision 81.
- The final unfiltered `npm run validate` run with both attribution edits exited 0 with 986 passing, zero failing, and two existing Windows file-symlink skips.
- **Commit confirmation and push** The requester said “commit and push” after the verified Phase 2 changes and README attribution were staged. Commit `66fcbd4` (`feat: add optional AL symbol MCP setup`) was pushed to `origin/dam-pav/al-mcp-registration`. The updated tracking ref matched local HEAD.

## Pull request follow-up

- Opened [PR #197](https://github.com/dam-pav/BC-Dev-Toolset/pull/197) against `main` after the requester asked to prepare it.
- The version workflow set the extension version to 1.11.25 in commit `408ac04`. The local branch fast-forwarded to the same commit, and the approval-required validation runs for that commit were approved.
- Codacy reported filesystem, regular-expression, and object-key findings in the new setup code and tests. Production and test follow-up are assigned separately. GitHub reported no review threads when checked.
- The [guarded launcher review](https://github.com/dam-pav/BC-Dev-Toolset/pull/197#discussion_r4853516040) found that a generic startup diagnostic hid safely reportable package and ALTool failure stages. The repair will preserve safe causes, recovery guidance, and nonzero status, with a direct regression test.
- Fixed the guarded launch diagnostics, used static TOML matching and fixed configuration keys, and documented containment at individual validated filesystem sinks. Regression coverage verifies package removal, missing or inaccessible ALTool, timeouts, and distinct Windows privilege failures. Forty-six focused tests passed. Independent production and test re-reviews found no remaining local blockers.
- The full unfiltered `npm run validate` run from `vscode-extension` passed on the staged follow-up with 990 passing, zero failing, and two existing Windows file-symlink skips.
- **Commit confirmation** The requester replied “commit and push” after the staged review fixes and their validation were presented. Approved message is `fix: address AL MCP review findings`; intended destination is `origin/dam-pav/al-mcp-registration`.
- Review fixes were pushed in `ce7f613`. GitHub verified the launcher review thread as resolved. At that head, all eight checks passed, including Codacy with zero new findings, both AL compatibility jobs, the companion build, and the Ubuntu package job.
- The task-record closeout removes this task from the unfinished-task list and retains this record on `main`.
