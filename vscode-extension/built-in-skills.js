'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { BcQualityFiles } = require('./bcquality-files');
const { acquireLock } = require('./bcquality-integration');
const { resolveWithinRoot } = require('./path-security');
const { backendFailureDetails } = require('./skill-source-diagnostics');

const skillNames = ['al-agent-workflow', 'bc-page-scripting'];
const owner = 'bc-dev-toolset/built-in-skills';
const recovery = 'Inspect ~/.agents/skills and its permissions, then reload VS Code or retry the same Codex integration command.';

class SkillRegistrationFailure extends Error {}

async function exists(files, candidate) {
  try { return await files.lstat(candidate); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function platformLink(target, destination) {
  // Both the packaged target and agent directory entry are checked against their roots by the caller.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- destination is confined to the authorized Agent Skills directory.
  return fs.symlink(target, destination, process.platform === 'win32' ? 'junction' : 'dir'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
}

async function readTarget(files, entry) {
  const validatedEntry = await files.checked(entry, true);
  // Only inspect the contained directory entry. readlink does not traverse the destination.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the directory entry is confined to the authorized Agent Skills directory.
  return path.normalize(await fs.readlink(validatedEntry)); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
}

async function readOwnership(files, marker, name) {
  const stat = await exists(files, marker);
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new SkillRegistrationFailure('The ownership record is not a regular file. It was preserved.');
  }
  let record;
  try { record = JSON.parse(await files.readFile(marker, 'utf8')); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const suffix = path.join('assets', 'skills', name);
  const isPackagedTarget = target => typeof target === 'string' &&
    path.isAbsolute(target) && target.endsWith(path.sep + suffix);
  if (record?.owner !== owner || !isPackagedTarget(record.target) ||
      (record.pendingTarget !== undefined && !isPackagedTarget(record.pendingTarget))) {
    throw new SkillRegistrationFailure('The ownership record is invalid. The registration was preserved.');
  }
  return record;
}

async function writeOwnership(files, marker, { target, pendingTarget }) {
  const temporary = await files.checked(`${marker}.${randomUUID()}.tmp`);
  const handle = await files.open(temporary, 'wx');
  try {
    try { await handle.writeFile(JSON.stringify({ owner, target, pendingTarget }) + '\n'); }
    finally { await handle.close(); }
    const validatedMarker = await files.checked(marker);
    // Both records are confined to the same authorized agent directory without link traversal.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are checked in the authorized Agent Skills directory.
    await fs.rename(temporary, validatedMarker); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  } catch (error) {
    try { await files.unlink(temporary); }
    catch {
      const failure = new SkillRegistrationFailure('The ownership record could not be published and temporary file cleanup failed. Inspect the skill directory before retrying.');
      failure.code = error?.code;
      throw failure;
    }
    throw error;
  }
}

async function reconcileSkill(files, directory, source, name, enabled, linkDirectory) {
  const entry = resolveWithinRoot(directory, name);
  const marker = resolveWithinRoot(directory, `.bcdevtoolset-built-in-${name}.json`);
  const previous = await readOwnership(files, marker, name);
  const stat = await exists(files, entry);
  const existingTarget = stat?.isSymbolicLink() ? await readTarget(files, entry) : undefined;
  if (stat && (!previous || !existingTarget ||
      (existingTarget !== previous.target && existingTarget !== previous.pendingTarget))) {
    if (!enabled && !previous) return false;
    throw new SkillRegistrationFailure('A personal skill or unowned registration already uses this name. It was preserved.');
  }
  if (!enabled) {
    if (stat) await files.unlink(entry);
    if (previous) await files.unlink(marker);
    return Boolean(previous);
  }

  const target = resolveWithinRoot(source.root, 'assets', 'skills', name);
  const manifest = resolveWithinRoot(target, 'SKILL.md');
  if (!(await exists(source, manifest))?.isFile()) {
    throw new SkillRegistrationFailure('The extension is missing the packaged SKILL.md. Reinstall the extension before retrying.');
  }
  await source.checked(target);
  const validatedEntry = await files.checked(entry, true);
  if (existingTarget === target) {
    if (!previous.pendingTarget) return false;
    await writeOwnership(files, marker, { target });
    return true;
  }

  // Publish ownership of both endpoints before mutating the public link. An interrupted update
  // can leave the old link, the new link, or no link. The next sync can recover each state.
  await writeOwnership(files, marker, { target: existingTarget ?? target, pendingTarget: target });
  if (stat) await files.unlink(entry);
  try {
    await linkDirectory(target, validatedEntry);
  } catch (error) {
    try {
      if (await exists(files, entry)) {
        throw new Error('Public registration appeared while publishing.');
      }
      if (existingTarget) {
        // The previous target was read from the verified owned link. Linking it back does not read or write its contents.
        await platformLink(existingTarget, validatedEntry);
      }
      if (previous) await writeOwnership(files, marker, previous);
      else await files.unlink(marker);
    } catch {
      const failure = new SkillRegistrationFailure('Registration failed and its previous state could not be restored. The recovery record was retained. Inspect the skill directory before retrying.');
      failure.code = error?.code;
      throw failure;
    }
    throw error;
  }
  try { await writeOwnership(files, marker, { target }); }
  catch (error) {
    const failure = new SkillRegistrationFailure('The link was published and remains covered by the recovery record. Ownership finalization is pending.');
    failure.code = error?.code;
    throw failure;
  }
  return true;
}

function describeFailure(stage, error) {
  const { statusSuffix } = backendFailureDetails(error);
  const reason = error instanceof SkillRegistrationFailure ? error.message
    : ['EACCES', 'EPERM', 'EROFS'].includes(error?.code) ? 'Filesystem access was denied.'
      : 'The filesystem operation could not be completed.';
  return `Built-in Skills: ${stage} failed${statusSuffix}. ${reason} ${recovery}`;
}

async function syncBuiltInSkills({ extensionRoot, homeRoot, enabled, linkDirectory = platformLink }) {
  const result = { changed: false, failures: [] };
  let release;
  try {
    const files = new BcQualityFiles(homeRoot);
    const source = enabled ? new BcQualityFiles(extensionRoot) : undefined;
    const directory = resolveWithinRoot(files.root, '.agents', 'skills');
    if (!enabled && !await exists(files, directory)) return result;
    if (enabled) await files.mkdir(directory, { recursive: true });
    release = await acquireLock(files, resolveWithinRoot(directory, '.bcdevtoolset-built-in-skills.lock'));
    if (!release) throw new SkillRegistrationFailure('Another VS Code window is updating the registrations. Let it finish before retrying.');

    for (const name of skillNames) {
      try {
        const changed = await reconcileSkill(files, directory, source, name, enabled, linkDirectory);
        result.changed ||= changed;
      } catch (error) {
        result.failures.push(describeFailure(`${enabled ? 'register' : 'remove'} ${name}`, error));
      }
    }
  } catch (error) {
    result.failures.push(describeFailure('prepare the Codex skill directory', error));
  } finally {
    if (release) {
      try { await release(); }
      catch (error) { result.failures.push(describeFailure('release the registration lock', error)); }
    }
  }
  return result;
}

module.exports = { syncBuiltInSkills };
