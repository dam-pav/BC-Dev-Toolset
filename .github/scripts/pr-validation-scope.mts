import { execFileSync } from 'node:child_process';

type ValidationInput = {
  eventName: string;
  action: string;
  before: string;
  after: string;
  head: string;
  base: string;
  pullRequestNumber: number;
  runAttempt: number;
  workflowFile: string;
};

type ValidationDependencies = {
  git: (args: string[]) => string;
  api: (endpoint: string) => Promise<unknown>;
};

type ValidationDecision = {
  runValidation: boolean;
  evidenceName?: string;
  diagnostic: string;
};

const validationWorkflows = new Set(['al-compatibility.yml', 'extension-package.yml']);
const isCommitSha = (value: string) => /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ActionsRequestError extends Error {
  statusCode: number;

  constructor(statusCode: number) {
    super('GitHub Actions API request failed');
    this.statusCode = statusCode;
  }
}

function failedRequestDetail(error: unknown): string {
  return error instanceof ActionsRequestError ? ` (HTTP ${error.statusCode})` : '';
}

export async function determinePrValidation(
  input: ValidationInput,
  { git, api }: ValidationDependencies,
): Promise<ValidationDecision> {
  let evidenceName: string | undefined;
  const validate = (reason: string): ValidationDecision => ({
    runValidation: true,
    evidenceName,
    diagnostic: `Run validation: ${reason}`,
  });

  if (input.eventName !== 'pull_request') {
    return validate('This workflow run was requested outside a pull request.');
  }
  if (!validationWorkflows.has(input.workflowFile) || !isPositiveInteger(input.pullRequestNumber) ||
      !isPositiveInteger(input.runAttempt) || !isCommitSha(input.head) || !isCommitSha(input.base)) {
    return validate('Pull request or workflow metadata is incomplete. Check the workflow event metadata.');
  }

  try {
    if (git(['rev-parse', 'HEAD^1']).trim() !== input.base || git(['rev-parse', 'HEAD^2']).trim() !== input.head) {
      return validate('The checked-out merge commit differs from the event base or head. Check the pull request revision.');
    }
  } catch {
    return validate('The checked-out merge commit could not be verified. Ensure the pull request has a merge commit and its history is available.');
  }
  const evidencePrefix = `pr-validation-${input.pullRequestNumber}-${input.base}-`;
  evidenceName = `${evidencePrefix}${input.runAttempt}`;

  if (input.runAttempt > 1) {
    return validate('This workflow run was explicitly rerun.');
  }
  if (input.action !== 'synchronize') {
    return validate('This pull request event is not a branch update.');
  }
  if (!isCommitSha(input.before) || input.after !== input.head || input.before === input.after) {
    return validate('The branch update does not identify a verifiable before and after revision.');
  }
  let changedPaths: string;
  try {
    git(['merge-base', '--is-ancestor', input.before, input.after]);
    // Disabling rename detection includes the old and new names in the comparison.
    changedPaths = git(['diff', '--no-renames', '--name-only', '-z', input.before, input.after, '--']);
  } catch {
    return validate('Git could not verify a fast-forward update and its changed paths. Check the branch history.');
  }
  if (!changedPaths.endsWith('\0') || changedPaths.slice(0, -1).split('\0').some(file => !file.endsWith('.md'))) {
    return validate('The update is not limited to Markdown files.');
  }

  let runsResponse: unknown;
  try {
    runsResponse = await api(`actions/workflows/${input.workflowFile}/runs?event=pull_request&head_sha=${input.before}&per_page=100`);
  } catch (error) {
    return validate(`The prior workflow run lookup failed${failedRequestDetail(error)}. Check the Actions API and read permissions.`);
  }
  if (!isRecord(runsResponse) || !Array.isArray(runsResponse.workflow_runs) ||
      runsResponse.total_count !== runsResponse.workflow_runs.length || runsResponse.workflow_runs.length === 0) {
    return validate('A complete list of prior workflow runs is unavailable. Check the previous pull request revision in Actions.');
  }

  let latestRun: { id: number; runNumber: number; runAttempt: number; status: unknown; conclusion: unknown } | undefined;
  const runNumbers = new Set<number>();
  for (const run of runsResponse.workflow_runs) {
    if (!isRecord(run) || run.event !== 'pull_request' || run.head_sha !== input.before ||
        !isPositiveInteger(run.id) || !isPositiveInteger(run.run_number) || !isPositiveInteger(run.run_attempt) ||
        runNumbers.has(run.run_number)) {
      return validate('The prior workflow run records are inconsistent. Check the previous pull request revision in Actions.');
    }
    runNumbers.add(run.run_number);
    if (!latestRun || run.run_number > latestRun.runNumber) {
      latestRun = { id: run.id, runNumber: run.run_number, runAttempt: run.run_attempt, status: run.status, conclusion: run.conclusion };
    }
  }
  if (!latestRun || latestRun.status !== 'completed' || latestRun.conclusion !== 'success') {
    return validate('The latest prior workflow run has no completed success. Check that run in Actions.');
  }

  const priorEvidence = `${evidencePrefix}${latestRun.runAttempt}`;
  let artifactsResponse: unknown;
  try {
    artifactsResponse = await api(`actions/runs/${latestRun.id}/artifacts?name=${priorEvidence}`);
  } catch (error) {
    return validate(`The prior validation evidence lookup failed${failedRequestDetail(error)}. Check the Actions API and read permissions.`);
  }
  if (!isRecord(artifactsResponse) || artifactsResponse.total_count !== 1 || !Array.isArray(artifactsResponse.artifacts) ||
      artifactsResponse.artifacts.length !== 1 || !isRecord(artifactsResponse.artifacts[0]) ||
      artifactsResponse.artifacts[0].name !== priorEvidence || artifactsResponse.artifacts[0].expired !== false) {
    return validate('The prior workflow has no usable validation evidence for this pull request and base. Check that run and its artifacts.');
  }

  return {
    runValidation: false,
    evidenceName,
    diagnostic: 'Skip validation: This update changes only Markdown and the same workflow already passed for this pull request and base.',
  };
}

async function requestActionsJson(endpoint: string): Promise<unknown> {
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const token = process.env.GH_TOKEN;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some(part => part === '.' || part === '..') || !token) {
    throw new Error('GitHub Actions API configuration is missing or invalid');
  }
  const apiRoot = new URL(process.env.GITHUB_API_URL ?? '');
  if (apiRoot.protocol !== 'https:' || apiRoot.username || apiRoot.password || apiRoot.search || apiRoot.hash) {
    throw new Error('GitHub Actions API URL is invalid');
  }
  const target = `${apiRoot.href.replace(/\/$/, '')}/repos/${repository}/${endpoint}`;
  const response = await fetch(target, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new ActionsRequestError(response.status);
  return response.json();
}

if (import.meta.main) {
  const env = process.env;
  const decision = await determinePrValidation({
    eventName: env.GITHUB_EVENT_NAME ?? '',
    action: env.PR_ACTION ?? '',
    before: env.PR_BEFORE ?? '',
    after: env.PR_AFTER ?? '',
    head: env.PR_HEAD ?? '',
    base: env.PR_BASE ?? '',
    pullRequestNumber: Number(env.PR_NUMBER),
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    workflowFile: env.VALIDATION_WORKFLOW_FILE ?? '',
  }, {
    git: args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }),
    api: requestActionsJson,
  });
  console.error(decision.diagnostic);
  console.log(`run_validation=${decision.runValidation}`);
  console.log(`evidence_name=${decision.evidenceName ?? ''}`);
}
