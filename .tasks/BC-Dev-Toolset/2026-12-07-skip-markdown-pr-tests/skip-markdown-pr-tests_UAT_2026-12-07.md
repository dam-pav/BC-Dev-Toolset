# User acceptance tests for skipping pull request tests after Markdown-only pushes

Revision 1

## UAT-01 Open a Markdown-only pull request

- **Given** a new pull request changes only Markdown files
- **When** it is opened
- **Then** the AL compatibility, extension regression, and packaging jobs are skipped

## UAT-02 Push Markdown to a validated code pull request

- **Given** a pull request includes source changes and the previous revision passed its applicable checks
- **When** a new push changes only Markdown files, including task records
- **Then** the existing source changes do not cause compatibility, regression, or packaging jobs to rerun

## UAT-03 Validate a mixed push

- **Given** a pull request receives a push with Markdown changes and a source, test, or workflow change covered by its existing CI
- **When** GitHub processes the push
- **Then** the affected checks run

## UAT-04 Preserve validation after an unsuccessful or unknown result

- **Given** a pull request has code changes and its previous validation failed, is still running, or cannot be verified
- **When** a Markdown-only push arrives
- **Then** the current revision still receives the applicable validation

## UAT-05 Preserve requested and scheduled validation

- **Given** an existing compatibility or packaging workflow supports a scheduled or manual run
- **When** that run is triggered
- **Then** its normal validation runs
