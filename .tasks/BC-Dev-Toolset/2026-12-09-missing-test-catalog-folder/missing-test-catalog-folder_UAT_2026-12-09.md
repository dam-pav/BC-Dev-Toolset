# User acceptance tests for missing folders in the AL test catalog

Revision 1

## UAT-01 Identify the missing folder during MCP preflight

- **Given** a workspace contains readable AL apps and a folder entry whose target is missing
- **When** the user requests MCP AL test preflight
- **Then** preflight returns a failure that identifies the folder and tells the user to restore its target, update its path, or remove its workspace entry
- **And** the result confirms that test execution did not start

## UAT-02 Explain the problem in the VS Code test picker

- **Given** a workspace folder entry points to a missing location
- **When** the user opens the VS Code picker for AL test codeunits
- **Then** VS Code identifies the missing folder and explains how to correct the workspace entry
- **And** test execution and saved selection changes do not occur

## UAT-03 Stop a selected run when a folder becomes unavailable

- **Given** the user obtained codeunit IDs and a workspace folder then becomes unavailable because its target is missing
- **When** the user requests a run with those codeunit IDs
- **Then** selection validation reports the missing folder and stops before starting the test operation

## UAT-04 Read the catalog after correcting the workspace

- **Given** catalog discovery failed because a folder entry pointed to the wrong location
- **When** the user corrects the entry and retries preflight
- **Then** preflight returns the catalog for the open workspace and the test-run questions

## UAT-05 Read a workspace with a valid reference folder

- **Given** the workspace contains AL apps and an existing reference folder with no AL app manifest
- **When** the user requests the AL test catalog
- **Then** discovery succeeds and lists the test codeunits from the AL apps
