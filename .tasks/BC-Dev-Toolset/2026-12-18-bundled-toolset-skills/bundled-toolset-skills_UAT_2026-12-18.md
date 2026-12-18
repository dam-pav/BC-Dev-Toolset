# User acceptance tests for extension-managed BC Dev Toolset skills

Revision 2

## UAT-01 Discover Toolset guidance on a fresh install

- **Given** a fresh BC Dev Toolset extension installation and no configured external skill sources
- **When** a developer starts VS Code and opens a supported agent session with the applicable Toolset integration enabled
- **Then** the agent can discover and use the extension's Toolset skills and instructions without cloning or contacting an external skill repository.

## UAT-02 Select tools during ordinary AL development

- **Given** an AL workspace with the Toolset and AL MCP tools available
- **When** a developer asks for a dependency object lookup, scoped diagnostics, or workspace build validation
- **Then** the shipped guidance directs symbol lookup and scoped diagnostics to the applicable AL MCP tools and workspace build validation to the Toolset build operation when available.

## UAT-03 Use Toolset workflows without the team checkout

- **Given** an AL workspace with a configured Toolset environment and the team skill checkout is absent or unavailable
- **When** a developer asks the agent to build the workspace or replay a Business Central Page Scripting recording
- **Then** the agent can find the Toolset-owned workflow, including its workspace prerequisites, result interpretation, and recovery guidance.

## UAT-04 Receive updated guidance with an extension upgrade

- **Given** an earlier extension version has installed Toolset-managed guidance
- **When** the extension is upgraded and activated
- **Then** the extension refreshes its managed guidance to the shipped version, and a new agent session can discover it.

## UAT-05 Preserve other agent guidance

- **Given** the developer uses personal instructions, BCQuality, or the team-curated skill source
- **When** the extension installs, updates, or retires its own guidance
- **Then** personal and external content is preserved, and Toolset-specific tasks have a clear route to the extension-owned guidance.

## UAT-06 Recover from a failed managed update

- **Given** the extension encounters a local conflict or cannot write a managed guidance file
- **When** it attempts installation or refresh
- **Then** it reports the affected guidance and a concrete recovery action, preserves existing usable content where possible, and does not report a successful update for the failed item.

## UAT-07 Transfer ownership from the team-curated repository

- **Given** both repositories are maintained together and the updated extension is available to users
- **When** the team skill source is refreshed after the migration
- **Then** the curated repository no longer ships or dispatches the migrated skills as its own. Its general workflows can still direct agents to the installed Toolset guidance when a phase needs it.

## Migration scope

Move `al-agent-workflow` with its agent metadata and `bc-page-scripting` with its authoring, replay, and AL-Go reuse guidance. Put Toolset-specific operation rules in the Toolset-owned guidance and update the curated repository's catalog, router, and dependent workflows to refer to the installed guidance where needed. Keep general phased development, AL-Go PR readiness, and external skill routing in the team repository.

Make the migrated guidance available through the extension before retiring its copies in the curated repository. Preserve the existing Toolset build precedence.
