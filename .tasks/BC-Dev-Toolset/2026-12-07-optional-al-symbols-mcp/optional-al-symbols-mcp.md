# AL MCP setup for Codex and GitHub Copilot

- **Objective** Add optional installation and registration for the AL Dependency MCP Server. Register and maintain the standalone Microsoft AL MCP Server bundled with AL Language when the Toolset's Codex integration is enabled.
- **Status** Phase 1 awaiting commit confirmation. Phase 2 is pending.
- **UAT** [AL MCP setup, revision 4](optional-al-symbols-mcp_UAT_2026-12-07.md)
- **UAT approval** The requester replied “proceed” on 2026-12-07 immediately after being asked to approve revision 4.
- **Plan approval** The requester replied “proceed” on 2026-12-07 immediately after being asked to confirm implementation plan revision 1.
- **Worktree** `C:/Projekti/DAM-PAV/BC-Dev-Toolset` on `dam-pav/al-mcp-registration`, based on `main` at `fd3466f`; intended destination `origin/dam-pav/al-mcp-registration`.
- **Phase and next action** Confirm the staged Phase 1 commit, then push it and begin Phase 2. No phase commit or push has occurred.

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
- **Commit confirmation** Pending. Proposed message is `feat: maintain Microsoft AL MCP registration for Codex`; intended push is `origin/dam-pav/al-mcp-registration`.
