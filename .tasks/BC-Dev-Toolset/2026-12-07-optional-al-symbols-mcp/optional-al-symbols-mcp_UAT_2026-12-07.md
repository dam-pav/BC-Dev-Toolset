# User acceptance tests for AL MCP setup

Revision 4

## UAT-01 Install the optional server

- **Given** the AL Dependency MCP Server is absent and npm is available
- **When** I choose to install the optional server through Install/Update Prerequisites
- **Then** the server is available after the operation ends, GitHub Copilot chat in VS Code can load symbols from an explicitly selected AL package folder without a manual MCP edit, and the operation tells me how to register the server with Codex

## UAT-02 Skip the optional server

- **Given** I do not need the AL Dependency MCP Server
- **When** I skip it in Install/Update Prerequisites and run Configure Codex MCP Integration
- **Then** standard Toolset setup succeeds without downloading the optional server or adding it to GitHub Copilot or Codex

## UAT-03 Configure Codex with the server installed

- **Given** the server is installed and Codex has no `al-symbols-mcp` entry
- **When** I run Configure Codex MCP Integration
- **Then** Codex registers `al-symbols-mcp` using the installed server, and a new Codex session can load symbols from an explicitly selected AL package folder

## UAT-04 Preserve an existing registration

- **Given** I already have my own `al-symbols-mcp` entry
- **When** I run Configure Codex MCP Integration again
- **Then** my existing entry is preserved and the configuration contains only one entry with that name

## UAT-05 Report a failed installation

- **Given** npm cannot install the optional server
- **When** I choose to install it
- **Then** the operation reports the installation failure and gives a recovery step, without reporting the server as installed or registering it

## UAT-06 Disable the Toolset's managed integration

- **Given** the Toolset added the optional Codex entry
- **When** I disable the Toolset's Codex integration
- **Then** its managed optional entry is removed, and the installed server remains available for other clients

## UAT-07 Connect an existing installation to GitHub Copilot

- **Given** the server is already installed and GitHub Copilot has no registration for it
- **When** I choose the optional server through Install/Update Prerequisites
- **Then** GitHub Copilot can use the installed server, and repeating setup adds no duplicate

## UAT-08 Preserve a manually configured GitHub Copilot server

- **Given** GitHub Copilot already has a user-managed `al-symbols-mcp` registration
- **When** I choose the optional server through Install/Update Prerequisites
- **Then** the existing registration remains intact and no duplicate is added

## UAT-09 Report a GitHub Copilot setup failure

- **Given** the optional server was installed successfully but the GitHub Copilot setup could not complete
- **When** Install/Update Prerequisites finishes
- **Then** it reports that installation succeeded, identifies the Copilot setup failure, and tells me how to retry the registration

## UAT-10 Register Microsoft's standalone AL server for Codex

- **Given** AL Language is installed with a supported standalone MCP launcher
- **When** I enable the Codex integration through Configure Codex MCP Integration
- **Then** Codex can discover the Microsoft server and use a read-only tool after loading an AL project, even when the optional AL Dependency MCP Server is absent

## UAT-11 Repair the stale stock Microsoft AL registration

- **Given** Codex has the standard `al` launch command pointing to an AL Language installation that is no longer present
- **When** I run Configure Codex MCP Integration
- **Then** the old launcher is replaced with the one from the installed extension without creating a duplicate, and an unrelated or customized registration is preserved

## UAT-12 Keep managed registrations current after an AL Language update

- **Given** the Toolset manages the Microsoft AL registration for Codex
- **When** AL Language is upgraded and the Toolset next activates
- **Then** a fresh Codex session can start the server from the new installation without a manual path edit

## UAT-13 Respect disabled Codex integration

- **Given** I disabled the Toolset's Codex integration
- **When** I reload VS Code or update AL Language
- **Then** the Toolset does not recreate its managed Microsoft AL MCP registration in Codex

## UAT-14 Handle an unavailable Microsoft launcher

- **Given** Codex integration is enabled and the Microsoft AL MCP launcher becomes unavailable
- **When** setup runs or the Toolset checks the managed registration
- **Then** it does not offer a broken managed launcher, tells me how to restore availability, and leaves the rest of the Toolset usable

## UAT-15 Preserve Copilot's Microsoft AL configuration

- **Given** Copilot uses the native AL Language tools or has its own standalone Microsoft AL MCP registration
- **When** the Toolset sets up prerequisites or maintains Codex integration
- **Then** the Toolset neither adds nor changes Microsoft's standalone AL MCP registration for Copilot
