const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { authorizeRoot, resolveWithinRoot } = require('../path-security');

const repositoryRoot = authorizeRoot(path.resolve(__dirname, '../..'));
const workflows = {
  'al-compatibility.yml': fs.readFileSync(
    resolveWithinRoot(repositoryRoot, '.github/workflows/al-compatibility.yml'), 'utf8'
  ),
  'extension-package.yml': fs.readFileSync(
    resolveWithinRoot(repositoryRoot, '.github/workflows/extension-package.yml'), 'utf8'
  )
};
const helperUrl = pathToFileURL(resolveWithinRoot(repositoryRoot, '.github/scripts/pr-validation-scope.mts'));
const reusableScope = fs.readFileSync(
  resolveWithinRoot(repositoryRoot, '.github/workflows/pr-validation-scope.yml'), 'utf8'
);

for (const [filename, document] of Object.entries(workflows)) {
  test(`${filename} excludes Markdown from cumulative pull request triggers`, () => {
    const pathFilter = /^    paths:\s*\r?\n((?:^      - [^\r\n]+\r?\n)+)/m.exec(document);
    assert.ok(pathFilter, 'Expected a pull_request.paths filter');
    const patterns = pathFilter[1].trim().split(/\r?\n/);
    assert.match(patterns.at(-1), /- ['"]!\*\*\/\*\.md['"]$/,
      'Markdown under an included source directory should not start this workflow');
    assert.ok(patterns.some(pattern => /vscode-extension\/\*\*/.test(pattern)),
      'Extension source and tests must still trigger the workflow');
    assert.ok(patterns.some(pattern => pattern.includes('.github/workflows/pr-validation-scope.yml')),
      'Changes to the shared gate must trigger the workflow');
    assert.ok(patterns.some(pattern => pattern.includes('.github/scripts/pr-validation-scope.mts')),
      'Changes to the decision helper must trigger the workflow');
  });
}

function job(document, name) {
  const jobs = document.split(/^jobs:\s*\r?\n/m)[1].split(/^ {2}(?=\S+:)/m);
  const entry = jobs.find(block => block.startsWith(`${name}:`));
  assert.ok(entry, `Missing ${name} job`);
  return entry;
}

for (const [filename, document] of Object.entries(workflows)) {
  test(`${filename} gates its expensive jobs and retains its explicit triggers`, () => {
    const scope = job(document, 'scope');
    assert.match(scope, /uses: \.\/\.github\/workflows\/pr-validation-scope\.yml/);
    assert.ok(scope.includes(filename), 'The gate must check this workflow’s prior run');
    assert.match(scope, /^      actions: read\s*$/m);
    assert.match(document, /^  workflow_dispatch:/m);

    if (filename === 'al-compatibility.yml') {
      assert.match(document, /^  schedule:/m);
      const compatibility = job(document, 'compatibility');
      assert.match(compatibility, /^    needs: scope\s*$/m);
      assert.match(compatibility, /^    if: needs\.scope\.outputs\.run_validation != 'false'\s*$/m);
      assert.match(compatibility, /channel: \[stable, prerelease\]/);
    } else {
      const companion = job(document, 'companion');
      const packageJob = job(document, 'package');
      assert.match(companion, /^    needs: scope\s*$/m);
      assert.match(companion, /^    if: needs\.scope\.outputs\.run_validation != 'false'\s*$/m);
      assert.match(packageJob, /^    needs: companion\s*$/m);
      assert.doesNotMatch(packageJob, /^    if:/m,
        'Ubuntu packaging must use the default condition requiring its companion job to succeed');
      assert.match(packageJob, /run: npm run validate/);
    }
  });
}

test('the reusable workflow publishes the decision and stores evidence for later pushes', () => {
  assert.match(reusableScope, /^  workflow_call:/m);
  assert.match(reusableScope, /^        value: \$\{\{ jobs\.scope\.outputs\.run_validation \}\}/m);
  const scope = job(reusableScope, 'scope');
  assert.match(scope, /^      run_validation: \$\{\{ steps\.decision\.outputs\.run_validation \}\}/m);
  assert.match(scope, /^          fetch-depth: 0\s*$/m, 'The decision needs the full pushed range');
  assert.match(scope, /^          PR_BEFORE: \$\{\{ github\.event\.before \}\}/m);
  assert.match(scope, /^          PR_AFTER: \$\{\{ github\.event\.after \}\}/m);
  assert.match(scope, /run: node \.github\/scripts\/pr-validation-scope\.mts >> "\$GITHUB_OUTPUT"/);
  assert.match(scope, /uses: actions\/upload-artifact@v4/);
  assert.match(scope, /^          name: \$\{\{ steps\.decision\.outputs\.evidence_name \}\}/m);
});

function gitFixture(t) {
  const root = authorizeRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bcdevtoolset-pr-validation-')));
  // The test created this exact directory inside the system temp root.
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); // nosemgrep
  const nonGitEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))
  );
  const env = {
    ...nonGitEnvironment,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: resolveWithinRoot(root, '.absent-gitconfig'),
    GIT_TERMINAL_PROMPT: '0'
  };
  const git = args => execFileSync('git', [
    '-c', 'user.name=CI fixture', '-c', 'user.email=ci-fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args
  ], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  function write(relativeFile, contents) {
    const checkedPath = resolveWithinRoot(root, relativeFile);
    // Both destinations are contained by the test-owned fixture root.
    fs.mkdirSync(path.dirname(checkedPath), { recursive: true }); // nosemgrep
    fs.writeFileSync(checkedPath, contents); // nosemgrep
  }

  function commit(message) {
    git(['add', '--all']);
    git(['commit', '-m', message]);
    return git(['rev-parse', 'HEAD']).trim();
  }

  git(['init', '--initial-branch=main']);
  write('README.md', 'Baseline\n');
  const base = commit('Main');
  git(['switch', '-c', 'pr']);
  write('vscode-extension/example.js', 'module.exports = 1;\n');
  const before = commit('PR code');

  function merge(head, currentBase = base) {
    git(['switch', '--detach', currentBase]);
    git(['merge', '--no-ff', '--no-edit', head]);
  }

  return { git, write, commit, merge, before, base };
}

function eventFor(fixture, head, overrides = {}) {
  return {
    eventName: 'pull_request', action: 'synchronize',
    before: fixture.before, after: head, head, base: fixture.base,
    pullRequestNumber: 195, runAttempt: 1, workflowFile: 'al-compatibility.yml',
    ...overrides
  };
}

function mockActions(input, {
  runChanges = {}, artifactChanges = {}, otherRuns = [], runResponse, artifactResponse, runError, artifactError
} = {}) {
  const calls = [];
  const run = {
    id: 123, run_number: 10, run_attempt: 1, head_sha: input.before, event: 'pull_request',
    status: 'completed', conclusion: 'success', ...runChanges
  };
  const expectedEvidence = `pr-validation-${input.pullRequestNumber}-${input.base}-${run.run_attempt}`;
  const evidence = {
    name: expectedEvidence,
    expired: false, ...artifactChanges
  };
  async function api(endpoint) {
    const url = new URL(endpoint, 'https://receiver.example.invalid/');
    calls.push(url);
    if (url.pathname === `/actions/workflows/${input.workflowFile}/runs`) {
      if (runError) throw runError;
      return runResponse ?? { total_count: 1 + otherRuns.length, workflow_runs: [run, ...otherRuns] };
    }
    if (url.pathname === '/actions/runs/123/artifacts') {
      if (artifactError) throw artifactError;
      return artifactResponse ?? { total_count: 1, artifacts: [evidence] };
    }
  }
  // Assert outside the decision helper, which deliberately catches rejected API requests.
  function assertCalls(checkEvidence) {
    assert.deepEqual(calls.map(url => url.pathname), [
      `/actions/workflows/${input.workflowFile}/runs`,
      ...(checkEvidence ? ['/actions/runs/123/artifacts'] : [])
    ]);
    assert.equal(calls[0].searchParams.get('head_sha'), input.before);
    assert.equal(calls[0].searchParams.get('event'), 'pull_request');
    assert.equal(calls[0].searchParams.has('status'), false, 'A filter must not hide a newer failed or unfinished run');
    if (checkEvidence) assert.equal(calls[1].searchParams.get('name'), expectedEvidence);
  }
  return { api, calls, assertCalls };
}

test('a Markdown-only push to a mixed PR reuses proven results for both workflows', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.write('vscode-extension/README.md', 'First documentation commit\n');
  fixture.commit('Extension documentation');
  fixture.write('.tasks/task.md', 'Second documentation commit\n');
  const head = fixture.commit('Task record');
  fixture.merge(head);
  // The cumulative PR diff includes source, exactly as it did in PR #195.
  assert.match(fixture.git(['diff', '--name-only', fixture.base, head]), /vscode-extension\/example\.js/);

  for (const workflowFile of Object.keys(workflows)) {
    const input = eventFor(fixture, head, { workflowFile });
    const { api, assertCalls } = mockActions(input);
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, false, result.diagnostic);
    assert.equal(result.evidenceName, `pr-validation-${input.pullRequestNumber}-${input.base}-1`);
    assertCalls(true);
    assert.match(result.diagnostic, /changes only Markdown and the same workflow already passed/i);
  }
});

for (const [description, editCode] of [
  ['source change in an earlier commit of the same push', fixture => {
    fixture.write('vscode-extension/example.js', 'module.exports = 2;\n');
    fixture.commit('Code change before the final Markdown commit');
  }],
  ['rename from source into a Markdown filename', fixture => {
    fixture.git(['mv', 'vscode-extension/example.js', 'vscode-extension/example.md']);
    fixture.commit('Rename extension source');
  }]
]) {
  test(`CI runs for a push containing a ${description}`, async t => {
    const { determinePrValidation } = await import(helperUrl);
    const fixture = gitFixture(t);
    editCode(fixture);
    fixture.write('README.md', 'Markdown is the final commit\n');
    const head = fixture.commit('Update documentation');
    fixture.merge(head);
    const input = eventFor(fixture, head);
    const { api, calls } = mockActions(input);
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.deepEqual(calls, [], 'A mixed push keeps validation even when prior results passed');
    assert.match(result.diagnostic, /update is not limited to Markdown files/i);
  });
}

test('a Markdown-only push runs CI if prior workflow success or linkage is unverified', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.write('README.md', 'Markdown-only change\n');
  const head = fixture.commit('Update documentation');
  fixture.merge(head);
  const input = eventFor(fixture, head);

  const noSuccess = /latest prior workflow run has no completed success.*check that run in Actions/i;
  const inconsistent = /prior workflow run records are inconsistent.*check the previous pull request revision/i;
  const noEvidence = /no usable validation evidence for this pull request and base.*check that run and its artifacts/i;
  const noCompleteList = /complete list of prior workflow runs is unavailable.*check the previous pull request revision/i;
  for (const [description, diagnostic, options, checkEvidence] of [
    ['failed validation', noSuccess, { runChanges: { conclusion: 'failure' } }, false],
    ['pending validation', noSuccess, { runChanges: { status: 'in_progress', conclusion: null } }, false],
    ['validation for another commit', inconsistent, { runChanges: { head_sha: head } }, false],
    ['successful manual run', inconsistent, { runChanges: { event: 'workflow_dispatch' } }, false],
    ['changed base', noEvidence, { artifactChanges: { name: `pr-validation-${input.pullRequestNumber}-${fixture.before}-1` } }, true],
    ['another PR', noEvidence, { artifactChanges: { name: `pr-validation-196-${input.base}-1` } }, true],
    ['an outdated attempt', noEvidence, {
      runChanges: { run_attempt: 2 },
      artifactChanges: { name: `pr-validation-${input.pullRequestNumber}-${input.base}-1` }
    }, true],
    ['expired evidence', noEvidence, { artifactChanges: { expired: true } }, true],
    ['missing workflow results', noCompleteList, { runResponse: { total_count: 0, workflow_runs: [] } }, false],
    ['incomplete workflow results', noCompleteList, { runResponse: { total_count: 101, workflow_runs: [] } }, false],
    ['missing artifacts', noEvidence, { artifactResponse: { total_count: 0, artifacts: [] } }, true],
    ['incomplete artifact results', noEvidence, { artifactResponse: {
      total_count: 2,
      artifacts: [{ name: `pr-validation-${input.pullRequestNumber}-${input.base}-1`, expired: false }]
    } }, true]
  ]) {
    await t.test(description, async () => {
      const { api, assertCalls } = mockActions(input, options);
      const result = await determinePrValidation(input, { git: fixture.git, api });
      assert.equal(result.runValidation, true, result.diagnostic);
      assert.match(result.diagnostic, diagnostic);
      assertCalls(checkEvidence);
    });
  }

  await t.test('unavailable workflow API', async () => {
    const { api, assertCalls } = mockActions(input, { runError: new Error('test-credential-must-not-leak') });
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.match(result.diagnostic, /prior workflow run lookup failed.*check the Actions API and read permissions/i);
    assert.doesNotMatch(result.diagnostic, /test-credential-must-not-leak/);
    assertCalls(false);
  });

  await t.test('unavailable artifact API', async () => {
    const { api, assertCalls } = mockActions(input, { artifactError: new Error('test-credential-must-not-leak') });
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.match(result.diagnostic, /prior validation evidence lookup failed.*check the Actions API and read permissions/i);
    assert.doesNotMatch(result.diagnostic, /test-credential-must-not-leak/);
    assertCalls(true);
  });

  await t.test('newer run failed after earlier success', async () => {
    const { api, assertCalls } = mockActions(input, { otherRuns: [{
      id: 124, run_number: 11, run_attempt: 1, head_sha: input.before,
      event: 'pull_request', status: 'completed', conclusion: 'failure'
    }] });
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.match(result.diagnostic, noSuccess);
    assertCalls(false);
  });

  await t.test('checkout points to an unexpected merge base', async () => {
    const inconsistentEvent = { ...input, base: fixture.before };
    const { api, calls } = mockActions(inconsistentEvent);
    const result = await determinePrValidation(inconsistentEvent, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.match(result.diagnostic, /checked-out merge commit differs from the event base or head/i);
    assert.deepEqual(calls, [], 'Results must not be reused across unchecked bases');
  });
});

test('manual, scheduled and newly opened code validations do not depend on prior-run lookup', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.merge(fixture.before);
  for (const input of [
    eventFor(fixture, fixture.before, { eventName: 'workflow_dispatch' }),
    eventFor(fixture, fixture.before, { eventName: 'schedule' }),
    eventFor(fixture, fixture.before, { action: 'opened', before: undefined, after: undefined })
  ]) {
    const { api, calls } = mockActions(input);
    const result = await determinePrValidation(input, { git: fixture.git, api });
    assert.equal(result.runValidation, true, result.diagnostic);
    assert.deepEqual(calls, []);
  }
});

test('a manually re-run attempt executes validation even if its Markdown push originally skipped', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.write('README.md', 'Markdown-only change\n');
  const head = fixture.commit('Update documentation');
  fixture.merge(head);
  const input = eventFor(fixture, head, { runAttempt: 2 });
  const { api, calls } = mockActions(input);
  const result = await determinePrValidation(input, { git: fixture.git, api });
  assert.equal(result.runValidation, true, result.diagnostic);
  assert.match(result.diagnostic, /workflow run was explicitly rerun/i);
  assert.deepEqual(calls, [], 'An explicit workflow rerun must execute the tests');
  assert.equal(result.evidenceName, `pr-validation-${input.pullRequestNumber}-${input.base}-2`);
});

test('a rewritten PR branch is validated even when its net diff is Markdown-only', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.git(['switch', '-c', 'rewritten', fixture.base]);
  fixture.write('vscode-extension/example.js', 'module.exports = 1;\n');
  fixture.commit('Rewritten PR code');
  fixture.write('README.md', 'Markdown-only change to the same code tree\n');
  const head = fixture.commit('Update documentation');
  fixture.merge(head);
  assert.equal(fixture.git(['diff', '--name-only', fixture.before, head]).trim(), 'README.md');

  const input = eventFor(fixture, head);
  const { api, calls } = mockActions(input);
  const result = await determinePrValidation(input, { git: fixture.git, api });
  assert.equal(result.runValidation, true, result.diagnostic);
  assert.deepEqual(calls, [], 'A non-fast-forward push cannot qualify by its path list alone');
  assert.match(result.diagnostic, /fast-forward|history/i);
});

test('a second Markdown-only push can reuse the previous successful gated run', async t => {
  const { determinePrValidation } = await import(helperUrl);
  const fixture = gitFixture(t);
  fixture.write('README.md', 'First Markdown push\n');
  const first = fixture.commit('First documentation update');
  fixture.merge(first);
  const firstInput = eventFor(fixture, first);
  const firstResult = await determinePrValidation(firstInput, {
    git: fixture.git, api: mockActions(firstInput).api
  });
  assert.equal(firstResult.runValidation, false, firstResult.diagnostic);
  assert.ok(firstResult.evidenceName, 'A skipped successful workflow must remain identifiable on the next push');

  fixture.git(['switch', 'pr']);
  fixture.write('README.md', 'Second Markdown push\n');
  const head = fixture.commit('Second documentation update');
  fixture.merge(head);
  const input = eventFor(fixture, head, { before: first });
  const { api, assertCalls } = mockActions(input, { artifactChanges: { name: firstResult.evidenceName } });
  const result = await determinePrValidation(input, { git: fixture.git, api });
  assert.equal(result.runValidation, false, result.diagnostic);
  assertCalls(true);
});
