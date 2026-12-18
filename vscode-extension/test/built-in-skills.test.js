'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readAgentInstructions } = require('../agent-instructions');
const { BcQualityFiles } = require('../bcquality-files');
const { syncBuiltInSkills } = require('../built-in-skills');
const { __test: { getServerInstructions } } = require('../mcp-server');
const { assertWithinRoot, authorizeRoot, resolveWithinRoot } = require('../path-security');
const manifest = require('../package.json');

const skillNames = ['al-agent-workflow', 'bc-page-scripting'];
const extensionPath = authorizeRoot(path.join(__dirname, '..'));

async function fixture(t) {
  const parent = authorizeRoot(await fs.realpath(os.tmpdir()));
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
    assert.match(await files.readFile(skillFile, 'utf8'), new RegExp(`^---\\r?\\nname: ${name}\\r?\\ndescription: \\S`));
  }
  const metadata = resolveWithinRoot(extensionPath, 'assets', 'skills', 'al-agent-workflow', 'agents', 'openai.yaml');
  assert.match(await files.readFile(metadata, 'utf8'), /\$al-agent-workflow/);
});

test('Copilot and MCP clients share routing for focused AL operations and workspace validation', async () => {
  const files = new BcQualityFiles(extensionPath);
  const [contribution] = manifest.contributes.chatInstructions;
  const markdown = await files.readFile(resolveWithinRoot(extensionPath, contribution.path), 'utf8');
  const sharedPolicy = readAgentInstructions();
  assert.equal(sharedPolicy, markdown.trim());
  assert.ok(getServerInstructions().includes(sharedPolicy), 'MCP initialization should include the packaged policy');
  assert.match(sharedPolicy, /al_getdiagnostics[^\n]*existing diagnostics/);
  const rerunRule = sharedPolicy.split('\n').find(line => line.includes('al_run_tests'));
  assert.match(rerunRule, /test method or codeunit/);
  assert.match(rerunRule, /known test target/);
  assert.match(rerunRule, /build and fixtures already deployed/);
  assert.match(rerunRule, /Toolset test operation to validate pending edits/);
  assert.match(sharedPolicy, /ordinary compile, build, or validation request[^\n]*bc_dev_toolset_build_all_apps/);
  assert.match(sharedPolicy, /failed operation does not authorize rerunning it through another tool/i);
});

test('reports recovery without leaking the underlying filesystem error when packaged policy is missing', async t => {
  const { files, extensionRoot } = await fixture(t);
  const sources = new BcQualityFiles(extensionPath);
  const source = await sources.readFile(resolveWithinRoot(extensionPath, 'agent-instructions.js'), 'utf8');
  const isolatedModule = resolveWithinRoot(extensionRoot, 'agent-instructions.js');
  await files.writeFile(isolatedModule, source);
  const isolatedInstructions = require(isolatedModule);

  assert.throws(isolatedInstructions.readAgentInstructions, error => {
    assert.match(error.message, /packaged instructions file is missing/i);
    assert.match(error.message, /reinstall the extension.*reload VS Code and restart the agent/i);
    assert.doesNotMatch(error.message, /ENOENT|bc-dev-toolset-instructions\.md/);
    assert.equal(error.message.includes(extensionRoot), false);
    return true;
  });
});
