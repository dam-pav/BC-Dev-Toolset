'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readAgentInstructions, syncClaudeInstructions } = require('../agent-instructions');
const { BcQualityFiles } = require('../bcquality-files');
const { syncBuiltInSkills } = require('../built-in-skills');
const { __test: { getServerInstructions } } = require('../mcp-server');
const { assertWithinRoot, authorizeRoot, resolveWithinRoot } = require('../path-security');
const manifest = require('../package.json');

const skillNames = ['al-agent-workflow', 'bc-page-scripting'];
const extensionPath = authorizeRoot(path.join(__dirname, '..'));

async function fixture(t) {
  const systemTemporaryRoot = authorizeRoot(os.tmpdir(), 'System test temporary directory');
  // Canonicalize the OS temporary root before authorizing test-owned descendants.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- resolved from the OS temporary root above.
  const parent = authorizeRoot(await fs.realpath(systemTemporaryRoot)); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const prefix = resolveWithinRoot(parent, 'built-in-skills-test-');
  // The temporary prefix stays within the authorized test directory.
  const temporary = assertWithinRoot(parent, await fs.mkdtemp(prefix)); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const files = new BcQualityFiles(temporary);
  t.after(() => files.rm(temporary, { recursive: true, force: true }));
  const homeRoot = resolveWithinRoot(temporary, 'home');
  const extensionRoot = resolveWithinRoot(temporary, 'extension-v1');
  const nextExtensionRoot = resolveWithinRoot(temporary, 'extension-v2');
  await files.mkdir(homeRoot);
  for (const root of [extensionRoot, nextExtensionRoot]) {
    for (const name of skillNames) {
      const directory = resolveWithinRoot(root, 'assets', 'skills', name);
      await files.mkdir(directory, { recursive: true });
      await files.writeFile(resolveWithinRoot(directory, 'SKILL.md'), `# ${name} from ${path.basename(root)}\n`);
    }
    const metadata = resolveWithinRoot(root, 'assets', 'skills', 'al-agent-workflow', 'agents');
    await files.mkdir(metadata);
    await files.writeFile(resolveWithinRoot(metadata, 'openai.yaml'), 'interface: {}\n');
  }
  const configured = { extensionRoot, homeRoot, enabled: true };
  return { temporary, files, homeRoot, extensionRoot, nextExtensionRoot, configured };
}

function registeredSkill(homeRoot, name) {
  return resolveWithinRoot(homeRoot, '.agents', 'skills', name);
}

function fixtureLink(target, destination) {
  // The caller supplies paths confined to the isolated test fixture.
  return fs.symlink(target, destination, process.platform === 'win32' ? 'junction' : 'dir'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
}

async function assertRegisteredSkill({ temporary, files, homeRoot }, extensionRoot, name) {
  const linkPath = assertWithinRoot(temporary, registeredSkill(homeRoot, name));
  assert.equal((await files.lstat(linkPath)).isSymbolicLink(), true);
  // Read only the contained directory entry. Verify its target without following it.
  const target = await fs.readlink(linkPath); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  assert.equal(path.resolve(path.dirname(linkPath), target), resolveWithinRoot(extensionRoot, 'assets', 'skills', name));
}

test('activates packaged skills for Codex without external sources and is idempotent on reload', async t => {
  const setup = await fixture(t);
  assert.deepEqual(await syncBuiltInSkills(setup.configured), { changed: true, failures: [] });
  for (const name of skillNames) await assertRegisteredSkill(setup, setup.extensionRoot, name);
  assert.deepEqual(await syncBuiltInSkills(setup.configured), { changed: false, failures: [] });
});

test('updates managed links from a removed extension version and cleans them up when disabled', async t => {
  const setup = await fixture(t);
  assert.deepEqual((await syncBuiltInSkills(setup.configured)).failures, []);
  await setup.files.rm(setup.extensionRoot, { recursive: true });
  const upgraded = { ...setup.configured, extensionRoot: setup.nextExtensionRoot };
  assert.deepEqual(await syncBuiltInSkills(upgraded), { changed: true, failures: [] });
  for (const name of skillNames) await assertRegisteredSkill(setup, setup.nextExtensionRoot, name);
  assert.deepEqual(await syncBuiltInSkills({ ...upgraded, enabled: false }), { changed: true, failures: [] });
  for (const name of skillNames) {
    await assert.rejects(setup.files.lstat(registeredSkill(setup.homeRoot, name)), { code: 'ENOENT' });
    const source = resolveWithinRoot(setup.nextExtensionRoot, 'assets', 'skills', name, 'SKILL.md');
    assert.match(await setup.files.readFile(source, 'utf8'), /extension-v2/);
  }
});

test('recovers interrupted registration when its pending ownership record exists without a link', async t => {
  const setup = await fixture(t);
  const name = 'al-agent-workflow';
  const linkPath = registeredSkill(setup.homeRoot, name);
  const marker = resolveWithinRoot(path.dirname(linkPath), `.bcdevtoolset-built-in-${name}.json`);
  const target = resolveWithinRoot(setup.extensionRoot, 'assets', 'skills', name);
  let observedPendingRecord;
  const result = await syncBuiltInSkills({
    ...setup.configured,
    linkDirectory: async (targetPath, destination) => {
      if (destination === linkPath) {
        observedPendingRecord = JSON.parse(await setup.files.readFile(marker, 'utf8'));
      }
      await fixtureLink(targetPath, destination);
    }
  });
  assert.deepEqual(result, { changed: true, failures: [] });
  assert.equal(observedPendingRecord?.pendingTarget, target);
  await setup.files.unlink(linkPath);
  await setup.files.writeFile(marker, JSON.stringify(observedPendingRecord));

  assert.deepEqual(await syncBuiltInSkills(setup.configured), { changed: true, failures: [] });
  await assertRegisteredSkill(setup, setup.extensionRoot, name);
  const committedRecord = JSON.parse(await setup.files.readFile(marker, 'utf8'));
  assert.equal(committedRecord.target, target);
  assert.equal(Object.hasOwn(committedRecord, 'pendingTarget'), false);
});

test('finalizes a pending upgrade whose new built-in link has already been published', async t => {
  const setup = await fixture(t);
  assert.deepEqual((await syncBuiltInSkills(setup.configured)).failures, []);
  const name = 'al-agent-workflow';
  const linkPath = registeredSkill(setup.homeRoot, name);
  const marker = resolveWithinRoot(path.dirname(linkPath), `.bcdevtoolset-built-in-${name}.json`);
  const originalRecord = JSON.parse(await setup.files.readFile(marker, 'utf8'));
  const pendingTarget = resolveWithinRoot(setup.nextExtensionRoot, 'assets', 'skills', name);
  await setup.files.writeFile(marker, JSON.stringify({ ...originalRecord, pendingTarget }));
  await setup.files.unlink(linkPath);
  await fixtureLink(pendingTarget, linkPath);

  const linkedDestinations = [];
  const result = await syncBuiltInSkills({
    ...setup.configured,
    extensionRoot: setup.nextExtensionRoot,
    linkDirectory: async (target, destination) => {
      linkedDestinations.push(destination);
      await fixtureLink(target, destination);
    }
  });
  assert.deepEqual(result, { changed: true, failures: [] });
  assert.deepEqual(linkedDestinations, [registeredSkill(setup.homeRoot, 'bc-page-scripting')]);
  await assertRegisteredSkill(setup, setup.nextExtensionRoot, name);
  const committedRecord = JSON.parse(await setup.files.readFile(marker, 'utf8'));
  assert.equal(committedRecord.target, pendingTarget);
  assert.equal(Object.hasOwn(committedRecord, 'pendingTarget'), false);
});

test('keeps a personal same-name skill and reports how the registration conflict can be resolved', async t => {
  const setup = await fixture(t);
  const personal = registeredSkill(setup.homeRoot, 'al-agent-workflow');
  await setup.files.mkdir(personal, { recursive: true });
  const skillFile = resolveWithinRoot(personal, 'SKILL.md');
  await setup.files.writeFile(skillFile, 'Personal workflow\n');
  const result = await syncBuiltInSkills(setup.configured);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /al-agent-workflow/);
  assert.match(result.failures[0], /move|rename|remove|inspect/i);
  assert.equal(await setup.files.readFile(skillFile, 'utf8'), 'Personal workflow\n');
  await assertRegisteredSkill(setup, setup.extensionRoot, 'bc-page-scripting');
  const disabled = await syncBuiltInSkills({ ...setup.configured, enabled: false });
  assert.deepEqual(disabled.failures, []);
  assert.equal(await setup.files.readFile(skillFile, 'utf8'), 'Personal workflow\n');
});

test('preserves a managed link that the user retargeted before disabling integration', async t => {
  const setup = await fixture(t);
  assert.deepEqual((await syncBuiltInSkills(setup.configured)).failures, []);
  const linkPath = registeredSkill(setup.homeRoot, 'al-agent-workflow');
  const personal = resolveWithinRoot(setup.temporary, 'personal');
  await setup.files.mkdir(personal);
  await setup.files.unlink(linkPath);
  await fixtureLink(personal, linkPath);

  const result = await syncBuiltInSkills({ ...setup.configured, enabled: false });
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /remove al-agent-workflow.*preserved/i);
  assert.equal((await setup.files.lstat(linkPath)).isSymbolicLink(), true);
  // The link is a contained fixture entry. readlink does not follow its target.
  assert.equal(path.resolve(await fs.readlink(linkPath)), personal); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  await assert.rejects(setup.files.lstat(registeredSkill(setup.homeRoot, 'bc-page-scripting')), { code: 'ENOENT' });
});

test('reports an unsafe agent directory and creates nothing through the user link', async t => {
  const setup = await fixture(t);
  const personal = resolveWithinRoot(setup.temporary, 'personal');
  await setup.files.mkdir(personal);
  await fixtureLink(personal, resolveWithinRoot(setup.homeRoot, '.agents'));

  const result = await syncBuiltInSkills(setup.configured);
  assert.equal(result.changed, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /prepare the Codex skill directory/i);
  assert.match(result.failures[0], /inspect.*\.agents\/skills.*reload/i);
  assert.deepEqual(await setup.files.readdir(personal), []);
});

test('reports failed registration with the skill and recovery action and preserves the old registration', async t => {
  const setup = await fixture(t);
  assert.deepEqual((await syncBuiltInSkills(setup.configured)).failures, []);
  const result = await syncBuiltInSkills({
    ...setup.configured,
    extensionRoot: setup.nextExtensionRoot,
    linkDirectory: async () => {
      throw Object.assign(new Error('Sensitive operating system detail'), { code: 'EACCES' });
    }
  });
  assert.equal(result.changed, false);
  assert.equal(result.failures.length, skillNames.length);
  for (const name of skillNames) {
    const failure = result.failures.find(message => message.includes(name));
    assert.ok(failure, `missing failure for ${name}`);
    assert.match(failure, /EACCES/);
    assert.match(failure, /permission|access|retry|reload/i);
    assert.doesNotMatch(failure, /Sensitive operating system detail/);
    await assertRegisteredSkill(setup, setup.extensionRoot, name);
  }
});

test('VS Code contributes both canonical packaged skill paths and keeps their discovery metadata valid', async () => {
  const files = new BcQualityFiles(extensionPath);
  const contributions = manifest.contributes.chatSkills.map(skill => skill.path);
  assert.deepEqual(contributions.sort(), skillNames.map(name => `./assets/skills/${name}/SKILL.md`));
  for (const name of skillNames) {
    const skillFile = resolveWithinRoot(extensionPath, 'assets', 'skills', name, 'SKILL.md');
    const frontmatter = (await files.readFile(skillFile, 'utf8')).match(/^---\r?\nname: (\S+)\r?\ndescription: \S/);
    assert.equal(frontmatter?.[1], name);
  }
  const metadata = resolveWithinRoot(extensionPath, 'assets', 'skills', 'al-agent-workflow', 'agents', 'openai.yaml');
  assert.match(await files.readFile(metadata, 'utf8'), /\$al-agent-workflow/);
});

test('AL workflow supports folder-only context and carries the effective package cache into CLI fallback', async () => {
  const files = new BcQualityFiles(extensionPath);
  const workflow = await files.readFile(resolveWithinRoot(extensionPath, 'assets', 'skills', 'al-agent-workflow', 'SKILL.md'), 'utf8');
  const [, workspace] = workflow.split('## Workspace context discovery');
  const context = workspace.split('## When to stop')[0];
  assert.match(context, /folder-only VS Code session, `workspaceFilePath` can be empty/i);
  assert.match(context, /proceed when the requested operation has the context it needs/i);
  assert.match(context, /Toolset workspace build[^\r\n]*authoritative workspace folders/i);
  assert.match(context, /effective[^\r\n]*al\.assemblyProbingPaths/i);

  const stop = workflow.split('## When to stop')[1].split('## Execute and verify')[0];
  const appGuard = stop.split('\n').find(line => /project-specific operation[^\r\n]*stop/i.test(line));
  assert.match(appGuard, /`appJsonPath`/);
  assert.match(appGuard, /`activeAlProjectPath`/);
  assert.doesNotMatch(stop, /stop[^\r\n]*`workspaceFilePath`/i);
  assert.match(stop, /stop[^\r\n]*effective package cache[^\r\n]*assembly probing paths/i);

  const cli = workflow.split('## CLI fallback')[1].split('## Reporting')[0];
  assert.match(cli, /\/packagecachepath:"<package-cache-path>"/);
  assert.match(cli, /--packagecachepath "<package-cache-path>"/);
  assert.doesNotMatch(cli, /(?:\/packagecachepath:|--packagecachepath )"[^"\r\n]*\.alpackages/);
});

test('VS Code chat and MCP clients receive the same task and AL operation routing', async () => {
  const files = new BcQualityFiles(extensionPath);
  const [contribution] = manifest.contributes.chatInstructions;
  const markdown = await files.readFile(resolveWithinRoot(extensionPath, contribution.path), 'utf8');
  const sharedPolicy = readAgentInstructions();
  assert.equal(contribution.when, undefined);
  assert.match(contribution.path, /\.instructions\.md$/);
  assert.match(markdown, /^---\r?\napplyTo: "\*\*"\r?\n---\r?\n/);
  assert.ok(markdown.trim().endsWith(sharedPolicy));
  assert.ok(getServerInstructions().includes(sharedPolicy), 'MCP initialization should include the packaged policy');
  assert.match(sharedPolicy, /At the start of each task.*bcdevtoolset-curated-source/);
  assert.match(sharedPolicy, /For Business Central or AL work.*bcdevtoolset-bcquality/);
  assert.match(sharedPolicy, /al_getdiagnostics[^\n]*existing diagnostics/);
  const rerunRule = sharedPolicy.split('\n').find(line => line.includes('al_run_tests'));
  assert.match(rerunRule, /test method or codeunit/);
  assert.match(rerunRule, /known test target/);
  assert.match(rerunRule, /build and fixtures already deployed/);
  assert.match(rerunRule, /Toolset test operation to validate pending edits/);
  assert.match(sharedPolicy, /ordinary compile, build, or validation request[^\n]*bc_dev_toolset_build_all_apps/);
  assert.match(sharedPolicy, /failed operation does not authorize rerunning it through another tool/i);
});

test('Claude receives the shared policy as a native rule and cleanup preserves personal rules', async t => {
  const { homeRoot: home, files } = await fixture(t);
  const rule = resolveWithinRoot(home, '.claude', 'rules', 'bc-dev-toolset.md');
  assert.equal((await syncClaudeInstructions(home, false)).changed, false);
  await assert.rejects(files.lstat(rule), { code: 'ENOENT' });

  assert.equal((await syncClaudeInstructions(home, true)).changed, true);
  const content = await files.readFile(rule, 'utf8');
  assert.ok(content.includes(readAgentInstructions().replace(/\r\n/g, '\n')));
  assert.equal((await syncClaudeInstructions(home, true)).changed, false);
  assert.equal((await syncClaudeInstructions(home, false)).changed, true);
  await assert.rejects(files.lstat(rule), { code: 'ENOENT' });

  await files.writeFile(rule, 'Personal rule');
  for (const enabled of [true, false]) {
    const result = await syncClaudeInstructions(home, enabled);
    assert.equal(result.changed, false);
    assert.match(result.warning, /user-owned or modified.*reload VS Code/);
    assert.equal(await files.readFile(rule, 'utf8'), 'Personal rule');
  }
});

test('reports recovery without leaking the underlying filesystem error when packaged policy is missing', async t => {
  const { extensionRoot } = await fixture(t);
  const sources = new BcQualityFiles(extensionPath);
  const source = await sources.readFile(resolveWithinRoot(extensionPath, 'agent-instructions.js'), 'utf8');
  const isolatedModule = { exports: {} };
  vm.runInNewContext(source, {
    module: isolatedModule,
    __dirname: extensionRoot,
    require(name) {
      if (name === 'fs') return require('node:fs');
      if (name === './path-security') return { authorizeRoot, resolveWithinRoot };
      if (name === 'node:crypto') return require('node:crypto');
      if (name === './bcquality-files') return { BcQualityFiles };
      if (name === './bcquality-integration') return require('../bcquality-integration');
      assert.fail(`unexpected instructions module dependency: ${name}`);
    }
  });

  assert.throws(isolatedModule.exports.readAgentInstructions, error => {
    assert.match(error.message, /packaged instructions file is missing/i);
    assert.match(error.message, /reinstall the extension.*reload VS Code and restart the agent/i);
    assert.doesNotMatch(error.message, /ENOENT|bc-dev-toolset\.instructions\.md/);
    assert.equal(error.message.includes(extensionRoot), false);
    return true;
  });
});
