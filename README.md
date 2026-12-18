# Business Central Developer's Toolset

## Why?

If you are a BC developer, you might have to spend an inordinate amount of time manually executing operations such as preparing your development tools and setup, preparing and deploying packages and so on. I'm sure you'd rather spend that time doing something less dull and repetitive.

Also, many developers still find using local containers cumbersome and find all kinds of excuses to avoid this. However, using isolated development environments is essential. It almost feels redundant having to stress this fact but here I am, saying this.

The things that the toolset will enable you to do once it is set up:

* Creating exactly the containers your development needs based on what the apps are.
* Backup and restore of container-compatible SQL backup sets.
* Managing the BC service parameters.
* Handling of multi-app workspaces in Visual Studio Code.
* Management of environment references.
* Batch setup for *launch.json*.
* Batch downloading of symbols
* Executing tests, both "classic" and Page Scripting. Local CI, embedded into your development cycle.
* Batch creation of runtime packages.
* Batch deployment of dependency apps into containers.
* Deployment to environments both local and remote.

## Introduction

The purpose of this toolset is the management of local Windows or Windows Server development environments for Business Central projects. The goal is to make quick work of preparation of local Docker environments, as well as other routinely executed management procedures, such as editing of *launch.json*.

Do not let yourself be discouraged by the impression of complexity at first glance - for your first and basic use you won't need any of the specifics - they are there only should you need them. I always focus on usability and the power of defaults.

BC Dev's Toolset relies on information about your project/app that is already available from *app.json* or *repo.code-workspace*. Only the information that is not already there needs to be added to the toolset's own settings. Part of the toolset's settings are developers' own preferences, while others, such as the locations of test environments, can be made available from within the repository, so that developers don't have to manage those manually.

> The required container artifact version is retrieved from the apps' app.json files. Every app in the workspace must have the same "application" value; container creation stops and reports each discrepancy when the values differ. If you manage this value manually, make sure you don't fiddle with the "platform" element as well. The "platform" element informs your environment about which symbols to download and the app versions are not always aligned with the container (platform) version. In fact, more usually than not they contain older versions that had no reason to be updated. The chief example is the System app which is not released as often as other apps.

This toolset is a work in continuous progress. Any usage is subject to a MIT license as specified in the repository.

If you want to reach out to the developer, please open an issue at *[BC-Dev-Toolset](https://github.com/dam-pav/BC-Dev-Toolset/issues)*.

You are also welcome to apply as a contributor. As a contributor you will implicitly agree to a [Contributor License Agreement](documentation/CLA.md). By accepting the agreement you will declare that you have the right to grant this project the rights to use your contribution and that you in fact do grant this right of use.

## Quick Start

You already have your VS Code running? It's as simple as 1,2,3.

1. Open the Extension Marketplace, search for *BC Dev Toolset* and install.
2. Open Command Palette, select *BC Dev Toolset: Install Prerequisites* and run the operation.
3. Open Command Palette, select BC Dev Toolset: Initialize Workspace and run.

Initialization prepares two local Container configurations in `.bcdevtoolset/settings.json`: `Local` (`targetType: Dev`, `includeTestToolkit: "false"`) for manual testing and debugging, and `Local Test` (`targetType: Test`, `includeTestToolkit: "true"`) for automated testing. Their container names are the workspace name with spaces replaced by hyphens, and that name with `-test` appended, respectively. New Local Test configurations set `autoRestoreBackup: false` so manual creation starts fresh; `autoRestoreBeforeTest` defaults to `true` so subsequent test runs restore the saved baseline. Re-running initialization adds only missing defaults and preserves existing configuration values, including any existing toolkit setting. Defaults already named in local or shared workspace configurations are retained there without adding local duplicates. If a default container name is already assigned to another local or shared configuration, initialization reports the conflict and leaves that default unadded; review the local and workspace settings, resolve the conflict, and rerun initialization.

Installing BC Dev Toolset also installs the official **Microsoft AL Language** extension automatically. It is a required VS Code extension dependency and supplies the platform-specific, signed ALTool used by the build and AL test operations.

Your development environment for your current workspace is ready and you can start with creating your container, managing your workspace etc.

## Prerequisites

1. A **Windows Pro**, **Windows Enterprise**, or supported **Windows Server** edition capable of running Windows containers.
   Docker requires Hyper-V and a feature named Containers to work on Windows. Windows Home does not provide these features. On Windows Server, the prerequisites operation manages the `Hyper-V` server role and `Containers` feature through Server Manager; on Windows clients it manages the corresponding optional features. Make sure BIOS or nested virtualization support is enabled. Hyper-V can appear available but still fail without the required hardware support.

   If you don't have access to any of the above, you won't be able to develop for BC using Docker. You might still find scripts that are not related to Docker useful, for instance, if you only use "regular" environments without containers.

   If your OS is suitable, you can proceed with the rest of the prerequisites.
2. **Visual Studio Code** (or any of the forks that support .vsix extensions).

   ```
   winget install -e --id Microsoft.VisualStudioCode
   ```

   **At this point you install the BC-Dev-Toolset extension.**

   The extension includes an operation named Install Prerequisites that can take care of the steps below. Simply type into the Command Palette: ***BC Dev Toolset: Install prerequisites***.

   - installs the latest version of Docker Engine
   - configures the required Windows features
   - installs git
   - installs BcContainerHelper
   - installs Node.js, @microsoft/bc-replay, and its matching Playwright browsers for page script tests
   - offers the AL Dependency MCP Server as an optional npm package and connects it to GitHub Copilot in VS Code when selected
   - installs .NET SDK 10 when SDK 9/10 is missing, then installs or updates MSDyn365BC.AL.Runner
   - stops before installing later components if the required Windows container features cannot be enabled, and offers an optional guarded cleanup flow

   The companion ***BC Dev Toolset: Uninstall prerequisites*** operation detects each prerequisite and asks separately before removing it. Pressing Enter keeps the component installed.

   If Docker Desktop is already present, the operation reports it and skips the Docker Engine installation, PATH, and service setup steps.

   If you later change your mind and you would rather like to use Docker Engine after all, simply uninstall Docker Desktop and run the Install prerequisites operation again.

   The prerequisites can also be installed manually. Just follow the steps below.
3. Try the container solution that works for you

   If you are not running Docker Desktop (or even if you are) I advise using the VS Code plugin named *Container Tools*, released by Microsoft.

   1. **Docker Desktop**.

      ```
      winget install -e --id Docker.DockerDesktop
      ```

      You will need to switch to Windows containers. In order to do that, running this in a PowerShell prompt might help:

      ```
      & $Env:ProgramFiles\Docker\Docker\DockerCli.exe -SwitchDaemon
      ```
   2. **Docker Engine** (no Docker Desktop license required)
      Select and download the appropriate binary package, probably the latest, from
      [Index of win/static/stable/x86_64/](https://download.docker.com/win/static/stable/x86_64/)

      Unpack the content. A good location might be c:\docker.

      Now, to set up permissions. Check user groups under "Edit local users and group". The usual group name would be  docker-users and if it was created by some installation such as Docker Desktop it will contain the admin user.  Add anyone who needs to run docker to this group.

      The alternative is to use a group that already contains your user account, such as Users. Update the JSON file below accordingly.

      Create a new config file daemon.json, containing this:

      ```
      {
                      "group": "docker-users"
      }
      ```

      You need to set up the docker-users user group yourself of course.

      Or, if you don't want or have no right to manage local groups, this should work just as fine:

      ```
      {
                      "group": "Users"
      }
      ```

      Open PowerShell as administrator. Run:

      ```
        Enable-WindowsOptionalFeature -Online -FeatureName Containers -All
        Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All

        [System.Environment]::SetEnvironmentVariable('path',"$($env:path);c:\docker",'Machine')

        New-Service -Name Docker -BinaryPathName "C:\docker\dockerd.exe  --run-service --config-file C:\docker\daemon.json" -DisplayName "Docker Engine" -StartupType "Automatic"
      ```

      Make sure your installation folder was added to the PATH environment variable successfully. If the variable is longer than 1024 characters it might misbehave despite the official limit of 32,767 characters, depending how it is used. SET and SETX truncate the var to 1024 characters, I do not recommend this method. Other methods might allow up to 2048 characters. If you can open your terminal and run 'docker' from any path other than where you installed it, then you are good to go. Restart your PC.
4. **GIT**.
   You will need CLI for git. A good way to install it on a Windows PC is using WinGet. If you don't have WinGet yet, check [these GitHub repository releases](https://github.com/microsoft/winget-cli/releases/). Install using msixbundle.

   ```
   winget install -e --id Git.Git
   ```

   After the installation is done, close your PS terminal sessions and start a new one to get access to git.
5. **BcContainerHelper**.

   None of this would be possible without the BcContainerHelper. Hats off to Freddy.

   Run PowerShell as admin, then:

   ```
   Install-Module BcContainerHelper -force
   ```

   This might not always work, reporting that module 'BcContainerHelper' cannot be found. Could be because powershellgallery.com is down, apparently this happens. In this case there is an alternative: FreddyDK provided this script: [Install-BcContainerHelper.ps1]([https://github.com/BusinessCentralApps/HelloWorld/blob/master/scripts/Install-BcContainerHelper.ps1]()). Download and run.

   You can learn more at the [GitHub BcContainerHelper repository](https://github.com/microsoft/navcontainerhelper).

   > Note: the module is being updated from time to time. For your convenience, you can use the Install/Update prerequisites operation to keep your setup up to date.
   >

   > Note: Microsoft is announcing the [deprecation of BcContainerHelper](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/al-go/algo-deprecating-bccontainerhelper). At the time of this writing, it said: *"For local development on Docker, equivalent functionality will likely become available in a new PowerShell module released as part of AL-Go for GitHub."* Until this new module is actually revealed, BcContainerHelper continues to be the basis of our local process. Naturally, we will implement the new module and functionality as soon as it becomes available.
   >
6. **AL Runner** (for the standalone *AL Runner Test* operation).

   This BC Dev Toolset feature is based on Stefan Maron's [BusinessCentral.AL.Runner](https://github.com/StefanMaron/BusinessCentral.AL.Runner) tool. Refer to the upstream GitHub repository for AL Runner's capabilities, limitations, and CLI documentation.

   Install .NET SDK 9 or 10, then install AL Runner as a global .NET tool:

   ```
   winget install -e --id Microsoft.DotNet.SDK.10
   dotnet tool install --global MSDyn365BC.AL.Runner
   ```

   The *Install Prerequisites* operation performs these steps automatically and uses `dotnet tool update` when AL Runner is already installed.

## Running the Toolset operations

### Command Palette

All the operations are available through the VS Code Command Palette. You can type them out directly or you can use the ***BC Dev Toolset: Show Operations List*** that will let you select any of the operations from a drop-down menu.

Run ***BC Dev Toolset: Show Help*** to open this README in VS Code's rendered Markdown preview.

### MCP server

The extension contributes an MCP server named `BC Dev Toolset Operations` in VS Code. MCP-aware agents can use it to run BC Dev Toolset operations for the current AL workspace, such as creating containers, publishing apps, invoking tests, or showing active licenses. Agents can call `bc_dev_toolset_show_help` or read `bcdevtoolset://help/readme` to use this README when helping you explore, configure, or troubleshoot the toolset.

PowerShell-backed operations still run in the visible `BC Dev Toolset: <PowerShell executable>` terminal. This lets you follow long-running work, such as creating a container or downloading artifacts, while the agent waits for the operation result.

The AL test MCP operation returns a compiled report instead of replaying every successful prerequisite step. It includes build, container-preparation, and test stage status; successful prerequisite stages are reduced to their status. A failed build reports the first 20 recognized AL compiler errors while omitting compiler warnings and informational entries; if compiler errors cannot be recognized safely, the complete captured build diagnostics are returned. Other failed stages include their captured diagnostics. Successful test runs return totals, while failed runs return up to 20 individual test failure details. The full operation remains visible in the terminal.

Some operations require confirmation before they start. If an operation asks a supported question while running, the visible terminal shows the question and the operation pauses. The agent may answer low-risk operational questions when it has enough context, but sensitive prompts and destructive user decisions still require you to choose. Operations started from the Command Palette keep the normal terminal behavior and can always be answered directly in the terminal.

For a non-sensitive MCP prompt marked `agentAllowed: false`, give your explicit decision in chat; the agent relays it with `bc_dev_toolset_answer_operation_prompt`. While the terminal displays “Waiting for MCP agent/user answer...”, it is waiting for that tool response, not keyboard input. Sensitive prompts continue to use the terminal.

MCP operations with declared inputs use a non-mutating preflight call first: omit `execute: true` to receive all relevant questions, including conditional questions, then call the same tool with `execute: true` and the named answers. Test targets resolve from the workspace baseline and configured platform, identically for humans and agents. MCP operation tools also accept a `promptAnswers` object keyed by prompt ID for conditional prompts. Calling the same operation with answers while it is waiting resumes the existing session and retains all supplied answers for later prompts; it does not restart the operation. Sensitive decisions remain in the visible terminal.

You do not need to know the MCP tool names for normal use. Ask the agent for the BC Dev Toolset action you want, and the MCP server exposes focused operation tools for the agent to choose from.

#### MCP tool switches

All extension settings use the `bcDevToolset` prefix. On startup, the extension automatically renames `dam-pav.bcdevtoolset` and `dam-pav.bcDevToolset` entries in the current user profile, open workspace, and workspace-folder settings. Entire values, including unknown properties and arrays, are preserved. A notification reports completed migration; no confirmation is requested. Entries whose destination already exists are left intact and reported for review. Unsaved or invalid settings files are left unchanged and retried on a later startup.

Workspace and User MCP tool selections are stored inside the `bcDevToolset` object under `mcpTools`. Run **BC Dev Toolset: Configure MCP Tools**, choose **Local**, **Workspace**, or **User**, and select the tools to expose. Saving writes an explicit boolean for every known tool at that scope, even when it matches the inherited value, and preserves unrelated settings. JSON settings also provide completion for all tool names.

Local selections are stored in the top-level `mcpTools` object in `.bcdevtoolset/settings.json` (or the workspace-relative `bcDevToolset.localSettingsPath`). Local values override workspace values, then user values, per tool. In manually edited settings, omitted switches inherit the next level; the picker writes a complete selection so each scope retains its own decision. Restart the MCP server/client after editing local selections.

Get Workspace, Get Operation Status, Answer Operation Prompt, Invoke AL Tests, and Check and start configured containers default to on for a fresh installation. All other MCP tools default to off. Each explicitly configured true or false value overrides less granular scopes per tool: Local, then Workspace, then User. Unset values inherit from the next scope. In a multi-root workspace, save Workspace settings in the `.code-workspace` file. Native per-setting Preferences checkboxes are no longer contributed, because they write separate dotted keys.

**Check and start configured containers** (`ensureContainers`, MCP tool `bc_dev_toolset_ensure_containers`) checks the distinct container names in effective settings, including `.bcdevtoolset/settings.json`, for configurations whose `serverType` is `Container`. Its MCP switch is enabled by default on deployment so agents can recover workspace containers; an explicit `false` in Local, Workspace, or User settings remains respected. The operation starts created or stopped containers, restarts running unhealthy containers once, and leaves healthy containers running. Containers already starting or restarting are allowed to finish. It waits up to 120 seconds per container for a running state and, when a Docker health check exists, healthy status. Running containers without a health check are reported ready based on their running state. Each result includes the action and final status; failures do not prevent checks of the remaining configured containers, but make the operation fail overall. Missing containers are reported and must be created separately. Paused, dead, or removing containers require manual recovery. Docker must already be available in Windows-container mode. This operation never creates or replaces containers and does not require BC credentials. Container-dependent operations run the same readiness check automatically before using existing configured containers; they continue to skip missing containers where they did before. AL test tool and page script tests run it for the selected container after creating that container if needed, before restore, deployment, or test execution.

Changes apply after restarting the MCP server/client. Running servers retain their startup selection; there are no live tool-list updates. Disabled tools are omitted from discovery and their calls are rejected. The generic operation runner and legacy alias also require the underlying operation's tool switch to be on. These switches replace the old generic/legacy exposure environment flags. MCP resources and Command Palette operations remain available independently.

Enable **Get Operation Status** and **Answer Operation Prompt** if you want the AI client to check progress or answer operation follow-up prompts. An enabled operation can also resume its own pending session when called again with answers. Apply settings between operations to avoid interrupting the client connection.

For example, to additionally expose AL builds:

```json
"bcDevToolset": {
  "selectArtifact": "Latest",
  "mcpTools": {
    "bc_dev_toolset_build_all_apps": true
  }
}
```

The managed Codex MCP configuration requests the effective tool selection from the authenticated bridge for its startup workspace. Each MCP process captures that selection once, so different workspaces can declare different tools without overwriting a global selection. Keep the matching VS Code extension host running and restart the MCP client after changes. If the bridge is missing or cannot provide the settings, discovery fails with recovery instructions. Development Hosts skip automatic Codex configuration maintenance; run **Configure Codex MCP Integration** there explicitly when testing this integration.

Manually configured clients can use `BCDEVTOOLSET_MCP_TOOL_SETTINGS_SOURCE=bridge` for workspace selection, or pass a fixed boolean map as JSON in `BCDEVTOOLSET_MCP_TOOL_SETTINGS`. Without either, the five startup tools are declared by default.

#### Codex

Codex does not automatically discover MCP servers contributed through the VS Code extension API. Run `BC Dev Toolset: Configure Codex MCP Integration` to add or update the `bc-dev-toolset` MCP server entry in your Codex configuration. The operation enables automatic configuration maintenance and adds managed global Codex instructions so Codex knows to use BC Dev Toolset MCP operations in your AL workspaces. After an extension upgrade, the extension updates the versioned MCP server path on its first activation; restart Codex afterward to load the new server. Run `BC Dev Toolset: Disable Codex MCP Integration` to opt out and remove the managed configuration. You do not need to add these instructions to each AL repository.

The Codex MCP server uses the VS Code terminal bridge belonging to the current workspace for PowerShell-backed operations. Multiple VS Code windows are supported concurrently: each extension host publishes an isolated, authenticated instance, and a Codex MCP process binds once to the live instance that owns its startup working directory. Keep the extension active in each workspace where Codex should run operations in that window's visible terminal. Cross-workspace bridge requests fail closed.

When Codex integration is enabled, the Toolset also registers the standalone Microsoft AL MCP server as `al` if the installed AL Language extension provides a compatible ALTool launcher. The Toolset refreshes its unchanged registration after AL Language updates. Configure Codex MCP Integration can also repair the standard launcher entry from a missing version of AL Language. Custom entries are preserved. Run Disable Codex MCP Integration to remove the managed entries and stop maintenance. The Microsoft AL tools available to GitHub Copilot inside VS Code are supplied by the AL Language extension.

The standalone server starts without a project. In a new Codex session, use `al_addproject` with the path to the folder containing the AL project's `app.json` before using its project tools.

#### Optional AL Dependency MCP Server

Stefan Maron created the AL Dependency MCP Server (`al-symbols-mcp`). [Original GitHub repository](https://github.com/StefanMaron/AL-Dependency-MCP-Server)

Run **BC Dev Toolset: Install prerequisites** and choose the optional AL Dependency MCP Server. The operation reuses a compatible global `al-mcp-server` npm installation or installs version 2.5.0. It connects the installed server to GitHub Copilot for your user account. Open VS Code normally and let the operation request elevation for the core prerequisites. The optional npm and Copilot setup runs under your regular account. Run the optional step again after an AL Language update to refresh the managed Copilot launcher.

For Codex, run **Configure Codex MCP Integration**. It discovers the durable npm installation and registers it as `al-symbols-mcp`. An existing manual entry is preserved. Start a new client session, then ask it to call `al_packages` with `action: "load"` and the absolute path to the app's package cache. Use `autoDiscover: false` to load a known cache folder directly. The server indexes compiled `.app` symbols.

PowerShell-backed operations clear the interactive terminal and display their operation title in an exclamation-mark banner before execution. Non-interactive runs retain earlier output and print the same banner.

## Built-in Skills

The VS Code extension ships `al-agent-workflow` and `bc-page-scripting` and updates them with the extension. Copilot discovers the packaged skills in VS Code 1.109 or later. **Configure Codex MCP Integration** registers links under `~/.agents/skills` for Codex on the same host. **Disable Codex MCP Integration** removes the Toolset-owned links. The Built-in Skills are available without configuring BCQuality or the curated skill source. [Agent setup](vscode-extension/README.md#built-in-skills)

Use the AL and AL Symbols MCP tools for symbol lookup and scoped diagnostics. When available, use the Toolset build operation for fresh workspace validation and its test workflow when preparation or isolation matters. The AL MCP server can rerun a specified test against a known test target with the required build and fixtures already deployed.

## BC Data access

BC Data access provides seven individually opt-in `bc_dev_toolset_data_*` tools: six for discovery/readiness/schema/record reads and one for explicit native insert, modify, delete or rename. They default to disabled; data calls never install apps or launch a PowerShell operation. Use **Initialize BC Data Access** to deploy/verify the bundled companion on one Container, Cloud or OnPrem configuration (Dev, Test or Production) selected from the configured options. Cloud uses tenant/environment OAuth; OnPrem uses an explicit OData endpoint and Windows or HTTPS UserPassword authentication. Optional per-container `bcData.provisioningEnabled` maintains it during container preparation, independently of tool exposure. Stored credentials reuse Windows Credential Manager without plaintext fallback or a new process per call. The single `bc_dev_toolset_data_mutate_records` tool requires an explicit operation permitted by that connection's `bcData.allowedMutationOperations` (empty by default) or `bcData.allowedAllMutationOperations: true` (overrides the list to permit all four operations), plus the separate `BCDDataWrite` service/`BCD DATA WRITE` permission and native business-table rights; read-only users receive no write grant. One call owns a bounded receipt scope; unknown outcomes must be reconciled rather than blindly repeated. See the [BC Data setup and limits](vscode-extension/README.md#bc-data-access) and [runtime verification](documentation/BCDataCompatibilityExperiments.md).

## BCQuality integration

In **BC Dev Toolset: Show Operations List**, choose **Curated Skills** for **Update BCQuality** and **Show BCQuality Status**. Both commands are also available directly from the Command Palette; they are not exposed as MCP tools.

The VS Code extension can maintain one shared [BCQuality](https://github.com/microsoft/BCQuality) checkout and register personal skills for Copilot, Codex, and Claude Code across development projects. Set the machine-specific User setting `bcDevToolset.bcQualityPath` to an absolute path such as `C:\Knowledge\BCQuality`. On activation/reload, the extension clones an absent or empty directory, or fast-forward updates an existing clean checkout on `main`. Local edits, pinned revisions, and usable offline content are preserved. BCQuality does not need to be a workspace folder.

Run **BC Dev Toolset: Update BCQuality** to retry maintenance or **BC Dev Toolset: Show BCQuality Status** to inspect the current commit, agent adapters, and maintenance results. Clearing the setting removes unchanged extension-owned adapters and retains the checkout. Agent discovery and filesystem permissions are separate: a restricted agent may still need access to the content directory. See the [extension&#39;s BCQuality setup guide](vscode-extension/README.md#bcquality-across-agents) for skill locations, supported capabilities, and remote-session limitations.

## Curated skill source

The extension also supports a configurable trusted GitHub skill source alongside BCQuality. Once the repository exists, set the machine-specific User settings `bcDevToolset.curatedSkillsRepositoryUrl` and `bcDevToolset.curatedSkillsPath`. Both default to empty; leave them empty until setup is ready. Provide the source's routing instructions at `skills/entry.md`. On activation/reload, the extension maintains its dedicated checkout and registers one `bcdevtoolset-curated-source` adapter in `~/.agents/skills`, preserving existing BCQuality and personal skills. Both repositories use the same approach: one broadly discoverable source adapter delegates skill selection to its own Entry instructions. BCQuality uses `bcdevtoolset-bcquality` for Copilot, Codex, and Claude Code. New upstream skills require no new redirects; unchanged toolset-owned per-skill redirects are retired after successful source registration.

Choose **Curated Skills** in **Show Operations List** for **Update Curated Skills** and **Show Curated Skills Status**, also available from the Command Palette. These commands are not MCP tools. Clearing both settings removes only unchanged managed adapters and retains the clone. See the [curated skill source setup guide](vscode-extension/README.md#curated-skill-source) for repository layout, update behavior, authentication, safeguards and activation details.

Private HTTPS skill repositories can use **Configure Curated Skills Access Token** to store a repository-specific token in VS Code's encrypted SecretStorage. **Remove Curated Skills Access Token** deletes that entry, and **Check Curated Skills Access** verifies access without cloning or updating. Tokens stay outside settings, URLs and skill files. Existing Git credentials or SSH keys remain available when no toolset token applies. These commands are in **Curated Skills** and the Command Palette; credential setup is human-only.

## Workspaces

There are two scenarios for workspaces, in relation to repositories they handle.

The *Build all apps in the workspace* operation compiles with the platform-specific ALTool bundled and signed with the required Microsoft AL Language extension. BC Dev Toolset does not discover or invoke the unsigned global `al` .NET tool. This keeps the compiler version aligned with the active AL extension and compatible with Windows Smart App Control.

Run **Download Symbols for All Apps** to refresh AL dependency packages from the local container assigned to each app. The operation uses the Test Toolkit dependencies in `app.json` to select Test containers, including for apps without AL source files. Other apps use Dev containers. Each app uses its effective `al.packageCachePath` or its `.alpackages` folder by default. Apps that use different containers need separate caches. The selected containers must be running. Use **Check and start configured containers** if needed. If a required symbol is unavailable from the selected container, the operation fails and reports the affected app and dependency. The operation is available in the Workspace menu after deployment. Its MCP tool, `bc_dev_toolset_download_workspace_symbols`, is enabled by default and respects an explicit `false` setting.

If a dependency was renamed, update its `publisher` or `name` in `app.json` to match the package published to the container. BcContainerHelper requests symbols by publisher and name.

---

1. A workspace can contain one or more separate repositories, some of them containing apps of their own. The workspace definition is not included in any of them. It can include other otherwise independent folders, not necessarily containing apps. This is perfect for the developer that wants to use the toolset casually without involving it in any workflows.
2. The workspace can be part of a main repository. The main repository contains an arbitrary number of folders, some of them might contain apps. This is great for the developer that wants to predefine resources and setup for all team members.

---

Either way there are two workspace-path requirements: the workspace root and each separate app base folder need to be specified in the *folders* array. The root folder's display name is the workspace name. To keep an app from appearing both beneath the workspace root and as its own workspace folder, add its workspace-relative path to `files.exclude`. The *Initialize Workspace* operation coordinates these folders and exclusions automatically. For example, for a workspace named `My Workspace`:

```
{
  "folders": [
    {
      "name": "My Workspace",
      "path": "."
    },
    {
      "name": "A more descriptive name for App 1",
      "path": "App 1"
    },
    {
      "name": "A more descriptive name for App 2",
      "path": "App 2"
    }
  ],
  "settings": {
    "files.exclude": {
      "App 1": true,
      "App 2": true
    }
  }
}
```

It is best that the paths are relative to the workspace root, the location of the *.code-workspace* file, but full paths should work as well.

> There is a difference on how you write paths values and you can use this to your advantage. If a path is using  backslashes, such as:
>
> c:\\\projects\\\project\\\app
>
> then the toolkit will understand this is a full path and not treat it as relative to the workspace location. If you want to write a relative path, use slashes. For instance:
>
> project/app
>
> or
>
> ../../otherproject/app
>
> Don't mix the two kinds of slashes.

Starting a new workspace should be easy.

1. Define a *project.code-workspace* file and replace *project* with a proper name. **Choose the name carefully. If you work on multiple workspaces it can save you a lot of guesswork** The name of the project will become the default name for your Docker container. Your repository might already include such a file.
   You can create the workspace from VS Code, but creating it manually works just as well. You can also skip this step; toolset initialization will ask for a workspace name (suggesting the base folder name) and create the file automatically.
2. I do recommend to add **`launch.json`** to *.gitignore*. These files are personalized per developer and managed by the toolset.
3. You can now create your first Docker container.

## Backup & Restore

See the [backup and restore tool reference](vscode-extension/README.md#backup) for available operations and diagnostic tools.

Be aware that backup and restore work only within the context of the same BC release. The database defines the version which is limited to running on a specific platform (service). You cannot use this to "upgrade" your data in a meaningful way, say use a configuration from BC22 in BC27. Major version upgrades are off the table. So are any kind of downgrades. On the other hand, minor version upgrades are viable and this toolset tries its best to keep your development environment up to the "Latest" date.

You can maintain data persistence in a couple of ways. One is to use the backup and restore functionality of *BcContainerHelper*. You can backup the current state of your container and restore it later, or share it with other developers. You can retrieve the state of a central test database and use it with your development to find test scenarios more easily or skip tedious configuration.

SQL backup operations create and consume a compatible backup set in each Container configuration's *sqlBackupPath*. Initialize Workspace fills missing or blank paths in local and workspace Container configurations with `.bcdevtoolset/.backups/<configuration name>`, relative to the workspace root, and creates the folders. Existing non-empty paths are preserved. The `.bcdevtoolset/` Git ignore rule covers the backups and their contents. Folder names are normalized by replacing invalid characters and trailing periods or spaces with underscores; reserved Windows device names receive an underscore prefix, and empty names use `_`. Configuration names in settings are preserved. Generated paths are unique across workspace and local Container configurations, using numeric suffixes such as `_2` when normalized names collide (case-insensitively). Existing configured destinations are reserved before assigning new defaults; explicit shared paths remain unchanged. Different container configurations can use different folders; set the same folder on multiple Container configurations only when sharing the backup set is intentional. The **Create and export SQL backup set** operation selects one Container or OnPrem source and one Container destination. Human runs select the source when multiple eligible configurations exist and always select the destination; the source is the default destination when it has a sqlBackupPath. Only after both selections and destination-path validation does the operation check Docker and start or recover the selected Container source. Unrelated containers and destination-only containers are not checked or started; the destination supplies a folder only. An unavailable source fails the operation without starting a backup. There is no all-containers backup option. Restore selects a Container configuration with a non-empty sqlBackupPath, validates the backup set and asks for confirmation before checking or starting only the selected target. It requires a running container without requiring BC health or provisioning apps, so database recovery can repair an unhealthy service. An unavailable or missing selected target fails before backup staging or SQL restoration; unrelated containers are not checked or started.

Use a local drive-absolute backup path or a relative path that stays inside the workspace. UNC shares, device/provider paths, drive-relative paths, and reserved device names are rejected before probing the configured location. Building the container selection menu does not check backup folder existence; the selected operation checks or creates its folder.

Backup files are classified by suffix: *\<name\>.app.bak* for the application database, *\<tenant-id\>.tenant.bak* for multitenant tenant databases, or *\<name\>.database.bak* for a single-tenant database. Container backups add the container name to the exported file name to avoid collisions when multiple containers share the same names. Tenant backup filenames use tenant IDs because *BcContainerHelper* uses those IDs when restoring the databases; the original SQL database names are needed only to select the source databases during backup.

To retrieve bak files from a SQL Server host you will require credentials with the ability to create remote Powershell sessions to the SQL Server host.

You can follow the naming convention manually and prepare a bak file set manually, if you find yourself unable to use the toolset backup scripts. A regular Microsoft artifact-based container is multitenant and contains an application database plus tenant databases.

When preparing backups manually, create a full backup of each database in a separate, new `.bak` file. Do not append backups to an existing file: each file must contain only one backup set. *BcContainerHelper* cannot restore files that accumulate multiple backup sets and reports: `This tool does not support backup files that contain more than one backup set.` If you encounter this error, create a new full backup in a separate file, apply the naming convention above, and retry the restore.

### Stored credentials on Windows

Use **Configure stored credentials** in the Workspace operations to select a configuration and credential purpose, enter credentials in a masked prompt, and save them to Windows Credential Manager. Setup enables the matching boolean flag and removes that purpose's plaintext username and password from the original settings or `.code-workspace` file. Other credential pairs and configurations stay as configured. The JSON document is reserialized when saved, so formatting and comments may change. There is no automatic migration; secure and plaintext credentials can be mixed, for example:

```json
{
  "name": "Remote BC",
  "serverType": "OnPrem",
  "server": "https://bc-host",
  "serverInstance": "BC230",
  "remoteCredential": true,
  "databaseUser": "backup-user",
  "databasePassword": "your-sql-password"
}
```

Credential targets use `BCDevToolset/v1/<identity-hash>/<bc|remote|database>`. For Container configurations, the identity uses only the container name and the Container type; configuration names and project locations do not affect storage. For non-container configurations, it uses a persistent project UUID plus server type, server, management server, and service instance (`databaseServerHost` supplies the server identity when both BC host fields are absent). The UUID is generated automatically on first save in `.bcdevtoolset/credential-scope.json`; no project path is included in the key. Separate projects get separate UUIDs even when they target the same remote resources. Keep this file to retain access to stored credentials after moving the project; copying it to another project deliberately shares its credential scope. Values are trimmed and case-insensitive. It never uses passwords, filesystem locations, or file metadata. Identical container identities share credentials across projects on the same workstation; non-container identities share only within the same project scope; changing an identity field requires setting up credentials again. Entries use Windows generic credentials persisted for the current Windows user on this computer. They can be inspected or removed in Windows Credential Manager.

Users are responsible for reviewing and removing stale credential records in Windows Credential Manager. Removing or modifying a configuration does not automatically delete orphaned credential paths. Before deleting an entry, check whether another configuration or project still uses it, especially for shared containers.

During human backup recovery, successfully entered remoting credentials are reused in memory for subsequent connections in the same backup, including the SQL host. Storage is offered only after the backup files have been successfully exported locally, once per credential purpose (remoting and SQL). Failed backups do not offer storage. Temporary remoting credentials are cleared when the backup ends. Saving updates the source configuration, so later connections use stored credentials. Declining keeps them temporary. BC credential setup is separate: existing container creation, publishing, restore, and test workflows retrieve stored BC credentials through their normal credential resolver without adding password prompts.

Agents use existing stored credentials internally; passwords are never requested through MCP. Missing entries return setup instructions. **Configure stored credentials** itself is human-only and an agent invocation stops without prompting. Credential Manager protects storage at rest, not against other programs executing as the same Windows user.

### Backup

Container backups created by the toolset use *<container\>.<database\>.app.bak* for the application database, *<container\>.<tenant-id\>.tenant.bak* for tenant databases, and *<container\>.<database\>.database.bak* for a single-tenant database. The container name in the exported file name identifies the backup's origin. Existing *.bak* files in the selected *sqlBackupPath* are replaced when a new backup set is exported, so file name collisions are not preserved across backup runs.

New exports also write `bcdevtoolset-backup-source.json`. Keep this file with the backup set when copying it: it records whether the source is a container or service and, for a container, its exact name. Restore uses it to distinguish the source-container prefix from dotted SQL database names, including single-file sets restored to a different target. An invalid, mismatched or incomplete source manifest blocks restore. Exports mark the source manifest incomplete before replacing files and complete it only after successful export. Without a manifest, legacy filename inference remains available; a single container-prefixed file is ambiguous and its preview must not be assumed correct.

Manual container SQL restore requires the container to be running, but allows an unhealthy BC application: restoration may be repairing a missing database or stopped service. Its container preflight does not restart an already running unhealthy container or provision BC Data apps. Database access is checked by the restore itself; service startup, version evaluation and administrator repair follow restoration. Other container operations retain their normal health requirements. The selected backup set still requires explicit user confirmation before replacement.

BC service SQL Server backups use the same role suffixes without adding a container name: *<database\>.app.bak*, *<tenant-id\>.tenant.bak*, or *<database\>.database.bak*. The unified backup operation uses this sequence when the selected source is OnPrem. The operation creates one backup set and exports it only to the selected destination's *sqlBackupPath*. Human runs always ask for the destination and ask for the source when multiple eligible source configurations exist. There is no automatic export to every configuration. Configurations sharing the selected physical folder also see its replacement contents.

Set `databaseServerHost` on the OnPrem source to bypass BC service discovery entirely. Supply `databaseName` and, for a named SQL instance, `databaseInstance`. For multitenant sources, `databaseName` is the application database and `databaseTenants` is a non-empty array of `{ "id": "tenant-id", "databaseName": "SQL tenant database" }` entries with unique IDs. Omit `databaseTenants` for a single-tenant database. An incomplete direct mapping aborts without contacting the BC host or guessing database names.

```json
{
  "name": "Remote BC",
  "serverType": "OnPrem",
  "serverInstance": "BC230",
  "databaseServerHost": "DB-SERVER",
  "databaseInstance": "SQLSERVER2019",
  "databaseName": "TEST_DARS_DEV_230",
  "remoteCredential": true,
  "databaseCredential": true
}
```

When `databaseServerHost` is absent or empty, the first backup discovers the database mapping through BC. Only after successful export, it writes the host, SQL instance, database name and any tenant mapping into the selected source's original configuration file. Failed backups do not populate the mapping; an existing explicit host is never overwritten. Update these fields if the service databases change, or remove `databaseServerHost` to rediscover and refresh the mapping on the next successful backup. Saving reformats the original JSON document, as credential setup does.

Remote BC database discovery locates the selected Windows service and imports `NavAdminTool.ps1` from that service's installation directory when management cmdlets are absent from the session. It uses the selected instance's tools even when multiple BC versions are installed. Missing services, missing administration tools, and module import failures stop discovery with a specific explanation. Set `managementServer` to the BC service host when it differs from the SQL host.

Agents supply `sourceConfiguration` and `destinationConfiguration` as exact unique configuration names to `bc_dev_toolset_backup_bc_databases`. Call first to review the required inputs, then execute with both names and `execute: true`. Missing, ambiguous, or ineligible selections abort before discovery or filesystem changes; agents are never prompted mid-backup for these selections.

BC service backup stops on SQL backup or copy errors and reports export success only after the selected export completes. Remote SQL failures include nested connection diagnostics and the authentication mode. Existing local backup files are retained if creating the remote backup fails; replacing local files begins only after the remote backup files have been created.

If PowerShell remoting fails during service discovery or remote SQL backup, human runs offer an interactive recovery menu using the shared **Configure WinRM and TrustedHosts** workflow. MCP/agent and non-interactive runs abort without prompting and suggest `bc_dev_toolset_configure_win_rm`, followed by retrying backup. Configure `remoteUser`/`remotePassword` beforehand when explicit Windows credentials are needed.

**Configure WinRM and TrustedHosts** is also a separate Prerequisites operation. It starts local WinRM with Automatic startup and optionally appends one specific host to TrustedHosts, preserving existing entries. For agents, first call `bc_dev_toolset_configure_win_rm` to review inputs; then pass `computerName`, boolean `addTrustedHost`, `execute: true`, and `confirm: true`. All inputs are supplied before execution. Agents require an already elevated extension host; otherwise setup aborts with instructions to use the human operation for Windows elevation. Human runs ask for confirmation and can request elevation. This configures the local client only; enabling remoting on an unreachable remote server requires its administrator.

> Warning: ALL pre-existing *.bak* files in the target folder will be removed during backup.

### Restore

Restore is based on the selected folder's content. It looks for \*.app.bak, \*.tenant.bak, and \*.database.bak files and does not require file names to start with the target container name. For a container-exported multitenant set, the shared source-container prefix is removed when the files are staged under the names expected by *BcContainerHelper*. You can copy a compatible backup set into the target configuration's *sqlBackupPath* and restore it from there.

After a manual restore or a restore performed while creating a container, the tool reports the container platform, database application version, and the installed/package versions of System Application, Base Application, and Application. If the restored database is behind the same-major container platform and all three matching Microsoft packages are available in the container, it automatically publishes, synchronizes with `Mode Add`, and data-upgrades those applications in dependency order. Publication and database-level tenant operations suppress interactive confirmations so the noninteractive operation can run and a retry can replace an app/version left in the catalog by an interrupted attempt; application schema synchronization remains additive and never uses `ForceSync`. The matching package version is the upgrade target because a Business Central service-platform binary build can differ from its application artifact build within the same major release. Before upgrading, the tool forcibly closes active BC sessions. The upgrade stops on the first error, refuses downgrade and cross-major scenarios, and verifies every resulting version. Multitenant restores assess and upgrade the actual restored, mounted tenant IDs, without requiring a tenant named `default`; shared Microsoft packages are published once while synchronization, data upgrade, and verification run for each tenant.

#### Automatic administrator setup

After a manual restore, a restore during container creation, or a restore during test preparation, the tool ensures administrative access in every restored tenant:

- **Password authentication:** For `UserPassword`/`NavUserPassword`, it creates the configured user if missing and reapplies `bcUser`/`bcPassword` (or legacy `admin`/`password`). Existing users receive the configured target password without a required password change at next login.
- **Windows authentication:** It uses the current process's outbound network identity, including credentials supplied by `runas /netonly`. This can differ from the local identity shown by `whoami`.
- **Administrative rights:** It enables the administrator, clears account expiry, and assigns `SUPER` for all companies when missing. Other users are preserved.

Authentication mismatches and user-management errors stop the operation with a diagnostic. The database restore is not rolled back.

#### Troubleshooting administrator setup

**If the reported authentication mode does not match the configuration:** Check the selected container configuration's `authentication` value and the target container's authentication setup. Correct the mismatch before retrying. For Windows authentication, also ensure the target container can resolve the outbound Windows account.

**If an extension blocks user creation:** Extensions that subscribe to User table validation or events can fail when creating users through the CLI, for example because they require company information while no company is selected. Follow these steps when the error identifies such an extension:

1. At the **source environment**, temporarily disable the offending app. If disabling is unavailable or ineffective, uninstall it.
2. Create a **new backup** after disabling or uninstalling the app.
3. Restore the new backup to the **target container** and allow administrator setup to complete.
4. Enable or reinstall the app in the **restored target environment**.

## Testing

The Tests group contains three operations:

- *Run AL test tool tests* builds all workspace apps in dependency order before preparing the test container, so a failed build stops the operation before backup restore or deployment. Its MCP tool sends progress after each completed build, preparation, and test stage, with periodic updates during long stages, then returns the final report. Business Central discovers every codeunit in each workspace extension whose `SubType` is `Test`; test suite registration from an `OnInstall` procedure is not required. Discovered codeunits are partitioned into codeunit-isolated tests (runner `130450`) and explicitly selected non-isolated tests (runner `130451`). Both groups contribute to one MCP report, and an assertion failure in one group does not prevent the other from running. Empty groups are neutral; missing or malformed results and unavailable runner/filter capabilities fail the operation.
- *Select AL test codeunits* is a standalone VS Code command that groups workspace test codeunits by app and saves the selection in `test-codeunit-selection.json` beside the configured `bcDevToolset.localSettingsPath`. Before a manual run, choose Yes to open the picker or No to run all tests and keep the saved selection. Cancelling the picker uses the previous selection when one exists. With no previous selection, cancelling stops the run before launch.
- Agents call `bc_dev_toolset_invoke_tests` with `execute: false` to get the app-grouped source catalog and all run questions. Then call with `execute: true` and answer every named question, including the conditional questions. Include `codeunitIds` for a focused run or omit it to run all workspace tests. MCP runs use the scope from the call. The catalog and picker flag source codeunits that may depend on AL preprocessor symbols. The operation checks the full selection against the deployed apps before running any tests and reports the effective scope.
- Selective isolation is not restricted to any Business Central platform version. Compatibility is determined by the available test-tool and BcContainerHelper capabilities. Because a test-tool page can replace its extension selection when a range is applied, the Toolset discovers by extension first and sends only that app's discovered IDs in each pass's explicit range, including default isolated runs. After a non-isolated pass (also on failure), a no-test reset selects runner `130450` and range `0`, clearing the persistent DEFAULT suite selection without executing tests. BcContainerHelper must support extension discovery, `testCodeunitRange`, and `testRunnerCodeunitId`; no weaker-isolation fallback is used.
- *Run page script tests* replays the owning AL-Go project's recordings or the configured recordings directory and writes results to *pageScriptTestResultsPath*. The VS Code command and MCP operation use the same [page scripting settings](#page-scripting-settings).
- *AL Runner Test* is a BC Dev Toolset feature based on Stefan Maron's [BusinessCentral.AL.Runner](https://github.com/StefanMaron/BusinessCentral.AL.Runner) tool. It invokes the standalone tool once and passes every workspace folder containing an *app.json* file as a bundle directory. The operation resolves the configured Container platform matching the workspace `app.json` application baseline, then passes that exact release's major and minor through `--bc-version`; mixed baselines or missing targets stop before execution. Unlike the other test operations, it does not build or prepare a Docker container.

The AL test tool and page script operations run only in a Docker container selected from configurations whose *serverType* is `Container`, *targetType* is `Test`, *includeTestToolkit* is `true`, and *container* is not empty. Dev, Production, and unspecified target roles are never eligible for automated tests. The AL Runner also resolves only Test-role Container configurations, but does not require a test toolkit because it does not use the BC container. Both container test operations build workspace apps before accessing containers, then prepare the baseline-matching container and deploy dependencies and workspace apps before executing tests.

The operation asks for explicit confirmation before running tests in the resolved container. A missing or ambiguous baseline target is reported as a configuration error.

When a selected Test-role container does not exist, the operation creates it fresh from the selected configuration without restoring an existing backup. Test operations ignore *autoRestoreBackup*, including during container creation. If *includeTestToolkit* is `true` and *sqlBackupPath* is non-empty, creation triggered by a Test operation immediately exports an initial SQL backup set. Manual Create/Overwrite Docker container does the same only when *targetType* is `Test`. Restore is skipped for that test run because the container was just created.

When preparation is required for an existing selected container, the operation restores the SQL backup set from *sqlBackupPath* if compatible backup files exist and *autoRestoreBeforeTest* is `true` (the default when omitted), publishes dependency apps, publishes all workspace apps including test apps, and then discovers and executes tests separately for each installed workspace extension. Apps without test codeunits are allowed; a workspace app that is not installed causes the operation to stop instead of silently omitting its tests.

Page script tests additionally require Node.js 24 or newer and the *@microsoft/bc-replay* command-line tool. The *Install prerequisites* operation installs the Playwright browsers using the version bundled with *@microsoft/bc-replay*. Tests run from that package directory so replay uses the same Playwright version instead of downloading a separate version on first use.

AL Runner tests require .NET SDK 9 or 10 and the global *MSDyn365BC.AL.Runner* tool. The prerequisite operations install or update AL Runner and can remove the tool again; the shared .NET SDK is retained during prerequisite removal.

The published AL Runner package ships a finite set of Business Central engine variants. Before execution, BC Dev Toolset compares the apps' required major with the installed variants and stops without downloading artifacts when that BC major is unavailable. This and other failures of AL Runner itself are reported as tool failures, explicitly stating that AL tests were not executed. Agents using `bc_dev_toolset_al_runner_test` are instructed to suggest the container-based `bc_dev_toolset_invoke_tests` operation as a fallback, without running it automatically. Genuine AL compilation and test failures remain test-operation failures and do not trigger that fallback guidance. A compatible upstream package or source build is required to use AL Runner for an unsupported major.

> **Windows Smart App Control:** AL Runner is published by the upstream project, and some releases may contain unsigned executable assemblies. Windows Smart App Control or an organizational App Control policy can block such a release with Code Integrity events 3033/3077, even when it was installed successfully through `dotnet tool`. BC Dev Toolset detects and reports this condition but does not disable or bypass application-control protection. The durable resolution is an upstream release whose binaries are signed with a trusted certificate, or an allow policy approved by your device administrator. See Stefan Maron's [BusinessCentral.AL.Runner repository](https://github.com/StefanMaron/BusinessCentral.AL.Runner) and Microsoft's [Smart App Control signing guidance](https://learn.microsoft.com/windows/apps/develop/smart-app-control/code-signing-for-smart-app-control).

## Publishing

Use `publishApps`, `publishDependencies`, `unpublishApps`, or `publishRuntimeApps` to select one eligible named configuration across Dev, Test, and Production. These replace the former target-specific publishing operations. Workspace apps and dependencies support Container, Cloud, and OnPrem configurations. Unpublishing and stored runtime packages support Container and OnPrem configurations; Cloud is excluded. Configurations need a unique name and a container, environmentName, or serverInstance matching their server type.

Workspace app and runtime publishing exclude test apps identified by Microsoft Test Toolkit dependencies, using the same rule as launch configuration generation. Test execution workflows explicitly include test apps when preparing their test targets.

Only the selected configuration is prepared and changed. Production workspace apps and all runtime packages use normal publishing. Dev/Test workspace app publishing offers the normal/Dev endpoint choice. Unpublishing still asks explicitly before removing extension data and schema.

Normal Container workspace publishing installs absent apps and uses the platform data-upgrade path for older installed versions, without uninstalling them. Already installed equal or newer versions are skipped. Development-endpoint publishing retains its existing behavior. If publishing fails, inspect the installed version and container deployment diagnostics before retrying: publishing or synchronization may already have completed.

The corresponding MCP tools are `bc_dev_toolset_publish_apps`, `bc_dev_toolset_publish_dependencies`, `bc_dev_toolset_unpublish_apps`, and `bc_dev_toolset_publish_runtime_apps`. Supply the exact `configurationName`; `publishAsNormalApps` is conditional on non-Production workspace app publishing. Enable the replacement tools in MCP settings as needed; retired per-target tool settings no longer expose operations.

OnPrem Dev publishing uses the HTTP(S) scheme and host from `server`, the developer-services `port`, and `serverInstance`, with an optional `tenant`. Publishing, app inspection and service discovery select credentials with configuration-level `useManagementCredentials` (`remote` by default); OData readiness and data operations use `useDataCredentials` (`bc` by default). Both accept `bc`, `remote` or `currentWindows`. The bc/remote source uses its Windows Credential Manager entry when the matching credential flag is true, otherwise its username/password fields. The selected bc/remote set must be configured. Select `currentWindows` explicitly for integrated Windows authentication. Missing stored entries, incomplete configured credentials and authentication rejection stop without trying another identity. UserPassword Dev publishing requires HTTPS and an explicit selected credential set. Remote management operations use the selected management identity through WinRM. Normal remote workspace publishing reuses the dependency staging and additive install/upgrade path; local operations using the current identity retain their administration-shell path. SQL backup/restore retains its existing credential rules.

Remote OnPrem dependency publishing uses PowerShell remoting to `managementServer` (or the host from `server`), uses the identity selected by `useManagementCredentials` without switching identities after failure, and automatically loads the selected BC service's administration tools. It copies configured `.app` files and ZIP archives into a temporary server folder, publishes prerequisites first using the newest supplied version per app ID, skips already installed versions, and synchronizes or upgrades without uninstalling apps or deleting extension data. It uses the configured tenant (default `default`) and cleans up staging and sessions on success or failure. Local dependency publishing continues to use locally loaded administration tools or `loadOnPremMgtModule`.

## Setup

### *.gitignore*

Add this line to the `.gitignore` file in the root of your repository:

```
launch.json
```

You might have already initialized git with these files. In that case mere modification of `.gitignore` will not suffice. You might also need to run

```
git rm */launch.json --cached
```

to remove the files from git. You will need to commit these changes. Beware, this might actually delete the files from the current folder, not just the tracking.

### *project.code-workspace*

*.code-workspace is a configuration file for VSCode. For instance:

```
{
  "folders": [
    {
      "name": "project",
      "path": "."
    },
    {
      "path": "Project/App"
    },
	{
      "path": "Project/Test-App"
    }
  ],
  "settings": {
    "files.exclude": {
      "Project/App": true,
      "Project/Test-App": true
    },
    "al.symbolsCountryRegion": "w1",
    "al.assemblyProbingPaths": ["./.netpackages"],
    "bcDevToolset": {
      "selectArtifact": "Latest",
      "configurations":  [
        {
          "name": "Local",
          "serverType": "Container",
          "targetType": "Test",
          "container": "TEST",
          "includeTestToolkit": "true",
          "authentication": "UserPassword",
          "bcUser": "admin",
          "bcPassword": "P@ssw0rd",
          "network": "transparent",
          "macAddress": "02:42:ac:11:00:02",
          "IP": "",
          "dns": "HostDNS",
          "memoryLimit": "16G",
          "sqlMemoryLimit": "2G",
          "serverConfiguration": [
            {
              "KeyName": "NavHttpClientMaxTimeout",
              "KeyValue": "00:30:00"
            },
            {
              "KeyName": "EnableTaskScheduler",
              "KeyValue": true
            }
          ]
        },
        {
          "name": "Test environment",
          "serverType": "Cloud",
          "environmentName": "TEST",
          "tenant": "tenants-guid-comes-here"
        }
      ]
    }
  }
}
```

#### Folders

The most obvious role of a workspace is to define the folders included. The path element can specify both absolute and relative paths. It makes sense to use relative paths, of course. A relative path is relative to the location of the .code-workspace file. You can set a structure of folders underneath so that paths such as "Project/App" is perfectly valid.

#### Settings

BC Dev Toolset uses three settings layers:

| Settings layer | Location                                         |
| -------------- | ------------------------------------------------ |
| Extension      | `bcDevToolset.*` in VS Code settings           |
| Workspace      | `bcDevToolset` in the `.code-workspace` file |
| Local          | `.bcdevtoolset/settings.json`                  |

### Extension settings

These are VS Code extension settings. They belong to the developer's VS Code setup rather than to the repository.

| Setting                               | Description                                                                                                                                                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bcDevToolset.toolsetPath`          | Overrides the central BC-Dev-Toolset runtime location.                                                                                                                                                                 |
| `bcDevToolset.powershellExecutable` | PowerShell executable used to run operations.                                                                                                                                                                          |
| `bcDevToolset.localSettingsPath`    | Workspace-relative path to the local settings file.                                                                                                                                                                    |
| `bcDevToolset.shortcuts`            | Controls where BcContainerHelper places shortcuts for newly created containers. Can be *None*, *Desktop* or *StartMenu*. While BcContainerHelper's default is *Desktop*, BC Dev Toolset's default is *None*. |
| `bcDevToolset.hostHelperFolder`     | Overrides default BcContainerHelper host helper folder used by runtime operations.                                                                                                                                     |
| `bcDevToolset.curatedSkillsRepositoryUrl` | Machine-specific User URL of the trusted GitHub skill source; empty by default. Set together with curatedSkillsPath after the repository exists. |
| `bcDevToolset.curatedSkillsPath` | Machine-specific User path to its dedicated checkout; empty by default. Registers managed skills under ~/.agents/skills. |

### Workspace settings

These are stored in the `.code-workspace` file. AL settings are stored directly under `settings`; the remaining toolset settings are under `bcDevToolset`. Use them for shared project settings that should travel with the workspace.

| Setting                            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `al.symbolsCountryRegion`        | Business Central artifact region. The default is `w1`; this is the same setting used by the AL extension.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `al.assemblyProbingPaths`        | Workspace initialization and assembly extraction add `"./.netpackages"` if that exact path is absent, preserving other entries. Extraction writes to the selected workspace file, or to root `.vscode/settings.json` for a folder-only workspace. The path resolves from each app folder, so OnPrem apps can find the assemblies extracted into their own `.netpackages` folders. If an app has an older app-level `al.assemblyProbingPaths` setting in `.vscode/settings.json`, remove that override to use the workspace setting. After **Extract assembly probing paths from Docker container** succeeds, reload VS Code using **Developer: Reload Window** so the new `.netpackages` folders are loaded into the workspace. The operation prints this reminder before `DONE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `selectArtifact`                 | Artifact selection strategy. The default is `Latest`; another common value is `Closest`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `testIsolationDisabledCodeunits` | Array of integer AL codeunit IDs from `1` to `2147483647`, default `[]`. For example, set `"testIsolationDisabledCodeunits": [60990, 60992]` inside shared workspace `settings.bcDevToolset` (legacy `settings."dam-pav.bcdevtoolset"` is also supported), or at the root of local `.bcdevtoolset/settings.json`. An explicit local array replaces the shared list; local `[]` clears it. Duplicates are removed, and invalid values are rejected before build or container preparation. IDs absent from all discovered workspace tests are reported and fail the operation. Only explicitly selected codeunits use disabled isolation; failures are never retried with weaker isolation. This supports tests that call `Session.StartSession` across Business Central versions without requiring the `RequiredTestIsolation` property or a platform version check. **Committed data can persist: these integration tests own their setup, cleanup, and recovery after failed runs.** The setting affects **Run AL test tool tests** and `bc_dev_toolset_invoke_tests`; it does not affect page-script or AL Runner tests. The combined report includes the effective list and each group's runner, filter, counts, duration, and status, while counting each application/target once. |
| `testBuildWarningsAsErrors`      | Boolean, `false` by default. Set to `true` in shared workspace `bcDevToolset` settings or local `.bcdevtoolset/settings.json` to block **Run AL test tool tests** when its build emits compiler warnings. An explicit local value (including `false`) overrides the workspace setting. The operation stops before container preparation and test execution; the MCP report includes the warnings and instructs the agent to resolve them before rerunning. Standalone builds, page script tests, and AL Runner tests are unaffected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `configurations`                 | Shared list of deployment targets for the workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

#### Configurations

> Note: The same configuration schema applies to both workspaces and local settings.

Each `configurations` entry can contain:

| Setting                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                                       | Distinctive name of the configuration. Mandatory. Entries with an empty name or the name `sample` are ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `serverType`                                                 | Accepted values are `Container`, `Cloud`, or `OnPrem`. Mandatory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `multitenant`                                                | Explicit container mode passed to `New-BcContainer` by the Create container operation. When omitted, creation infers the mode from a compatible backup set. If neither the setting nor the backup determines the mode, the parameter is omitted and BcContainerHelper decides. An explicit value has priority; creation aborts with an explanation if it conflicts with the detected `*.app.bak` or `*.database.bak` backup type. Valid only for `Container`.                                                                                                                                                                                                                                                 |
| `targetType`                                                 | Accepted values are `Dev`, `Test`, `Production`. Automated test operations require `Test`; Dev, Production, and unspecified roles are excluded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `autoUpdateLaunchJson`                                       | Optional override controlling whether this entry is included when launch.json files are updated, both manually and after container creation. It applies to all `serverType` values but does not change target-role routing: `Dev` entries go to apps without Microsoft Test Toolkit dependencies, and `Test` entries go to apps with those dependencies. When omitted, the effective value is `true` for entries matching the app's role.                                                                                                                                                                                                                                                                     |
| `server`                                                     | Valid for `OnPrem`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `serverInstance`                                             | Valid for `OnPrem`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `container`                                                  | Docker container name. The default value is the name of the workspace. Valid for `Container`. Create-container processing only includes Container configurations with a non-empty `container` value, and duplicate `container` values abort the operation.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `platform`                                                   | Optional Business Central application release version used to provision a Container, such as `27.1`. If omitted, the workspace apps' `app.json` `application` version is used. This lets a workspace keep one test container configuration per release while retaining its minimum supported application version. Valid only for `Container`.                                                                                                                                                                                                                                                                                                                                                                 |
| `port`                                                       | Valid for `OnPrem`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `environmentName`                                            | Valid for `Cloud`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `includeTestToolkit`                                         | Valid for `Container`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tenant`                                                     | Valid for `Cloud` or `OnPrem`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `authentication`                                             | Valid for `Container` or `OnPrem`. The default value is `UserPassword`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `bcUser`                                                     | Default user for the BC instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `bcPassword`                                                 | Default password for the BC instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `admin`                                                      | Obsolete fallback for `bcUser`. Use `bcUser` instead; this field will be removed in the next major release.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `password`                                                   | Obsolete fallback for `bcPassword`. Use `bcPassword` instead; this field will be removed in the next major release.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `network`                                                    | Optional Docker network passed to `New-BcContainer`. Valid for `Container`. Suggested Windows container network values include `NAT`, `transparent`, `l2bridge`, `l2tunnel`, `overlay`, and `none`; custom Docker network names are also allowed. For suggested network names, the toolset verifies that the Docker network exists with the expected driver and creates missing creatable networks, for example `docker network create -d transparent transparent`. Custom network setup is left to the user. Use a transparent network when the container should appear on the LAN with a real address.                                                                                            |
| `hostIP`                                                     | Optional `host.containerhelper.internal` IP address passed to `New-BcContainer`. Valid for `Container`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `updateHosts`                                                | Optional switch controlling whether `New-BcContainer` updates the host machine's hosts file. Defaults to `true` when omitted. Valid for `Container`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `autoExtractAssemblies`                                      | Boolean controlling whether assembly extraction runs automatically after this container is built. Defaults to `false` when omitted. Valid only for a `Container` when at least one workspace app's `app.json` target is `OnPrem`; manual extraction ignores it.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `autoRestoreBackup`                                          | Boolean controlling whether Create/Overwrite Docker container restores a compatible backup set from `sqlBackupPath`. Defaults to `true` when omitted. Newly initialized Local Test configurations set it to `false`. Test and manual restore operations ignore it. Valid only for `Container`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `autoRestoreBeforeTest` | Boolean controlling whether container Test operations restore a compatible backup set from `sqlBackupPath` before deployment and test execution. Defaults to `true` when omitted; set it to `false` to retain the current database state. Independent of `autoRestoreBackup`. Valid only for `Container`; container creation and manual restore ignore it. |
| `macAddress`                                                 | Optional container MAC address passed to `New-BcContainer`. Valid when `serverType` is `Container` and `network` is `transparent`. Use Docker's colon-delimited MAC address format, for example `02:42:ac:11:00:02`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `IP`                                                         | Optional static container IP address passed to `New-BcContainer`. Valid when `serverType` is `Container` and `network` is `transparent`. Leave empty to let the selected network assign the address, for example through DHCP.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `dns`                                                        | Optional DNS value passed to `New-BcContainer`. Valid when `serverType` is `Container` and `network` is `transparent`. `HostDNS` adds the host DNS servers; explicit DNS server values are also allowed. Use a comma-delimited string for multiple DNS servers, for example `8.8.8.8,1.1.1.1`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `memoryLimit`                                                | Optional container memory limit passed directly to `New-BcContainer`. Valid only for `Container`. Use a positive whole-number size ending in `M` or `G`, for example `16G`. When omitted or empty, BcContainerHelper chooses its default (currently `8G` for Hyper-V isolation).                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `sqlMemoryLimit`                                             | Optional SQL Server memory limit passed directly to `New-BcContainer`. Valid only for `Container`. Use a positive whole-number size ending in `M` or `G`, or a percentage from `1%` through `100%`, for example `2G` or `25%`. When omitted or empty, BcContainerHelper chooses its default.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `databaseServerHost`                                         | Optional direct SQL host for OnPrem backups. A non-empty value bypasses BC discovery and requires `databaseName`. Saved with the discovered mapping after a successful backup when missing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `databaseInstance`                                           | Optional named SQL instance for direct backups; empty means the default instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `databaseName`                                               | Single-tenant database name, or application database name when `databaseTenants` is supplied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `databaseTenants`                                            | Optional non-empty array of `{id, databaseName}` mappings for a multitenant source. Omit for single-tenant backups.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `databaseUser`                                               | Optional SQL authentication user for regular SQL Server backup operations. If empty, Windows authentication is used.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `databasePassword`                                           | Optional SQL authentication password for regular SQL Server backup operations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sqlBackupPath`                                              | Local folder used by SQL backup operations for this configuration. Valid only for `Container`. Relative paths are resolved from the workspace root and may resolve outside the workspace; absolute local drive paths are also supported. Backup uses the selected destination Container configuration path; manual restore uses the selected Container configuration path; Create/Overwrite Docker container restores from it only when `autoRestoreBackup` is `true`; existing test containers restore from it when `autoRestoreBeforeTest` is `true`. With `includeTestToolkit` set to `true`, Test-operation creation always exports an initial backup here; manual creation exports one only when `targetType` is also `Test`. BC service SQL Server backups export only into the selected Container configuration's backup folder. |
| `useManagementCredentials` | OnPrem service discovery, app inspection and publishing identity: `bc`, `remote` (default), or `currentWindows`. Uses the selected set's stored entry or username/password fields. Configured failures never switch identities. |
| `useDataCredentials` | OnPrem OData readiness, company/schema discovery, reads and mutations: `bc` (default), `remote`, or `currentWindows`. The selected bc/remote set must be configured. Select `currentWindows` explicitly for integrated Windows authentication. SQL backup/restore is unaffected. |
| `bcCredential`, `remoteCredential`, `databaseCredential` | Independent boolean flags enabling Windows Credential Manager for that purpose. `true` makes the corresponding plaintext username and password invalid in the schema and ignored at runtime, including legacy `admin`/`password` for BC. `false` or omission retains existing plaintext behavior. Missing secure credentials do not fall back to plaintext or another identity. OnPrem publishing/discovery uses useManagementCredentials (default remote); OnPrem OData uses useDataCredentials (default bc). Each selects bc, remote or currentWindows. The selected bc/remote set must be configured. Select `currentWindows` explicitly for integrated Windows authentication. SQL backup/restore retains its existing behavior. Stored entries contain both username and password; the stored username is authoritative in secure mode.                                                                                                                                                                                                                    |
| `remoteUser`                                                 | Optional PowerShell remoting user for remote SQL Server backup operations. If empty, the current Windows identity is used.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `remotePassword`                                             | Optional PowerShell remoting password for remote SQL Server backup operations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `serverConfiguration`                                        | List of `KeyName` and `KeyValue` pairs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Container artifact type comes from workspace apps' `app.json` targets: if any app targets `OnPrem`, the container uses OnPrem artifacts; otherwise it uses Sandbox artifacts. Container launch entries use that same type. Cloud launch entries use Sandbox and are skipped for apps targeting `OnPrem`. An omitted app target defaults to `Cloud`. Existing configuration `environmentType` entries are ignored and can be removed.

#### Page scripting settings

| Setting | Description |
| --- | --- |
| `recordingsPath` | Existing directory containing `.yml` recordings. Used when no owning AL-Go project supplies an effective recording selection. |
| `pageScriptTestResultsPath` | Existing directory for local replay reports. Compatibility runs write each target's reports under a separate `BC-<platform>` subdirectory. |

Set these paths under `settings.bcDevToolset` in the shared `.code-workspace` file. Relative values are based on the directory that contains the workspace file.

```json
{
  "settings": {
    "bcDevToolset": {
      "recordingsPath": "Sales.Tests/recordings",
      "pageScriptTestResultsPath": "test-results/page-scripts"
    }
  }
}
```

In an AL-Go workspace, replay finds the projects that own the workspace apps. A non-empty effective `pageScriptingTests` selection takes priority over `recordingsPath`. Put specifications such as `Sales.Tests/recordings/*.yml` in AL-Go settings. Each specification is resolved relative to its owning project, including entries inherited from repository settings. A directory selects its immediate `.yml` files. Explicit files and wildcards can also select `.yaml` recordings. Replay reports an invalid or unmatched specification before building or testing. [AL-Go settings reference](https://github.com/microsoft/AL-Go/blob/main/Scenarios/settings.md#basic-project-settings)

The local run uses the AL-Go settings files available in the checkout, including the `localDevEnv` workflow and current user's layers. When present, it uses supplied AL-Go environment variables and GitHub workflow context. CI values available only on GitHub can change the selection there. Compare runs using the same effective settings. Local report output comes from `pageScriptTestResultsPath`.

To migrate, move `recordingsPath` and `pageScriptTestResultsPath` from `.bcdevtoolset/settings.json` into `settings.bcDevToolset`. Rebase any relative paths to the shared workspace file and create the results directory before running replay. For each path with no applicable shared setting, an existing local value still works as a deprecated fallback.

### Local settings

VS Code settings have user, workspace, and folder scopes, but BC Dev Toolset operates at a project-local developer-specific scope. That is why the toolset keeps a separate `.bcdevtoolset/settings.json` file for values that should stay local to the workstation.

> **Note:** If you place more than one `.code-workspace` file in the same folder, these workspaces will all share the same `.bcdevtoolset/settings.json` setup. This only makes sense if you keep separate workspace definitions for what is essentially the same project.

If not found, a `settings.json` file will be created for you when any of the scripts is first run, with default values. Workspace initialization creates one `Local` Container configuration suitable for development and test app folders. Re-running initialization adds either default configuration when it is missing without replacing existing configurations or an explicit test target; conflicting container names are reported and left unchanged.

These settings are stored in `.bcdevtoolset/settings.json`:

| Setting                 | Description                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `licenseFile`         | Specify if you have one. Mandatory for runtime packages.                                                                                                                                                                                                                                                    |
| `certificateFile`     | Specify if you have one. Mandatory for runtime packages.                                                                                                                                                                                                                                                    |
| `packageOutputPath`   | Folder path for runtime packages. If empty, a `runtime` subfolder is created and used in the project.                                                                                                                                                                                                     |
| `dependenciesPaths`   | Folder paths containing the required `.app` packages, or direct `.zip` file paths. Use this setting for dependency publishing.                                                                                                                                                                          |
| `dependenciesPath`    | Deprecated legacy single folder path containing the required app packages. It is still read for compatibility, but users should migrate to `dependenciesPaths`.                                                                                                                                           |
| `loadOnPremMgtModule` | Absolute path to `NavAdminTool.ps1` for normal OnPrem publishing, dependency publishing, runtime publishing, and unpublishing on the BC service host. Optional when the required management cmdlets are already loaded. OnPrem Dev publishing uses the developer endpoint and does not need this setting. |
| `configurations`      | Developer-local additional list of deployment targets. It uses the same structure as workspace `configurations`, and both lists are used together.                                                                                                                                                        |

> Note: BC 21.1 (BC 2022 release wave 2) introduced global and workspace launch configuration. This is interesting but not in the same scope and purpose as the ***configurations*** in BC Dev Toolset which can also be set in the workspace. Launch setup is used directly by VS Code to deploy and start apps. Configurations is used by BC Dev Toolset to initialize launch setup at app level, where a workspace can contain tens of apps. After that, you are free to use and modify the initialized setup. Sure, instead of using launch setup at app level you can use a single setup at the workspace level and if that fits your requirements, by all means do that. However, if you need any kind of granularity, for instance, having different pages loading when running different apps, you may want to stick with app level setup.
>
> Point is, using ***configurations*** in BC Dev Toolset supplements and does not collide with standard launch setup.
>
> BC Dev Toolset doesn't initialize launch setup at workspace level at this time.
