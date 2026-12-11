# User acceptance tests for shared page scripting paths

Revision 1

## UAT-01 Use AL-Go recordings and the shared results directory

- **Given** the owning AL-Go project configures `pageScriptingTests`, and the shared workspace and legacy local settings each point to different recordings and results directories
- **When** a developer runs page script replay from either the VS Code command or the MCP operation
- **Then** the run uses the owning project's effective AL-Go recording selection and writes results to the shared workspace results directory

## UAT-02 Resolve recordings from each AL-Go project's root

- **Given** a repository contains two AL-Go projects with distinct recordings, and one project selects recordings using several entries that include a file, a directory and a wildcard under a test app's folder
- **When** a developer replays that project's page scripts
- **Then** replay selects the same recordings as AL-Go CI for that project, resolving every entry from that project's root

## UAT-03 Use shared workspace settings alone

- **Given** the owning project has no applicable AL-Go recording selection, the shared workspace defines both paths under `settings.bcDevToolset`, and no legacy paths are set
- **When** a developer runs page script replay
- **Then** replay uses the shared recording path and writes results to the shared results path

## UAT-04 Keep existing legacy settings working

- **Given** an existing checkout defines both paths only in its local `.bcdevtoolset/settings.json` and the owning project has no applicable AL-Go recording selection
- **When** a developer runs page script replay
- **Then** replay uses those recordings and writes results to the existing results directory

## UAT-05 Fall back for each path independently

- **Given** the owning project has no applicable AL-Go recording selection, both legacy paths are set, and the shared workspace overrides only one path
- **When** a developer runs page script replay
- **Then** replay uses the shared value for the configured path and the legacy value for the other path

## UAT-06 Fail before replay if a configured selection matches nothing

- **Given** an owning AL-Go project's configured recording selection matches no files and the shared workspace has recordings available
- **When** a developer invokes page script replay from VS Code or MCP
- **Then** the operation fails before starting replay and identifies the affected project and setting, with guidance for correcting the selection

## UAT-07 Retain separate compatibility results

- **Given** a workspace runs page script compatibility tests against multiple targets and configures a shared results directory
- **When** a developer runs the compatibility tests
- **Then** each target's results are retained separately under the shared results directory

## UAT-08 Use shared settings in new setups

- **Given** a developer initializes a new local BC Dev Toolset settings file or looks up how to migrate an existing checkout
- **When** the developer checks the generated settings and migration instructions
- **Then** the generated local file omits both page scripting paths, and the instructions explain how to move existing values to `settings.bcDevToolset` in the shared workspace
