# User acceptance tests for dependent workspace app symbols

Revision 1

## UAT-01 Download symbols before publishing the local dependency

- **Given** `Base` satisfies the dependency declared by `Base Test`, the test symbol cache is empty, and `Base` has never been published to `XSL-Management-test`
- **When** the user runs Download Symbols for All Apps
- **Then** there is no remote request for XSL Management, Library Assert is downloaded from `XSL-Management-test`, and its package is written into the `Base Test` symbol cache

## UAT-02 Keep external dependencies when the app identity differs

- **Given** an AL project has the same name as a declared dependency and has a different app identity
- **When** the user downloads workspace symbols
- **Then** the operation requests the declared dependency from the dependent app's configured environment

## UAT-03 Keep external dependencies when the local version is too low

- **Given** a local project has the declared app identity and its version is below the version required by the dependent app
- **When** the user downloads workspace symbols
- **Then** the operation requests the declared dependency at the required minimum version from the dependent app's configured environment

## UAT-04 Use a compatible newer local version

- **Given** a workspace project has the declared app identity and a version above the required minimum
- **When** the user downloads workspace symbols
- **Then** the operation leaves that dependency to the workspace build and continues downloading external symbols

## UAT-05 Preserve development and test symbol sources

- **Given** `Base` and `Base Test` use separate symbol caches and their configured development and test containers
- **When** the user downloads workspace symbols
- **Then** each project's external symbols come from its configured container and are written to its own cache

## UAT-06 Build both apps together in the reproduction workspace

- **Given** the fixed operation has downloaded external symbols in the reproduction workspace and `Base` has never been published to the test container
- **When** the user builds the workspace
- **Then** both apps build successfully, the build uses the freshly built `Base` package for `Base Test`, and the declared dependency remains in `Base Test/app.json`
