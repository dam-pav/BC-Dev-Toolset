const fs = require('fs');
const { createHash, randomUUID } = require('node:crypto');
const { BcQualityFiles } = require('./bcquality-files');
const { acquireLock } = require('./bcquality-integration');
const { authorizeRoot, resolveWithinRoot } = require('./path-security');

const extensionRoot = authorizeRoot(__dirname, 'Installed extension directory');
const instructionsPath = resolveWithinRoot(extensionRoot, 'assets', 'prompts', 'bc-dev-toolset.instructions.md');

class PackagedAgentInstructionsError extends Error {}

function readAgentInstructions() {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed path segments are contained by the authorized extension installation.
    const markdown = fs.readFileSync(instructionsPath, 'utf8'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
    return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  } catch (error) {
    const reason = error.code === 'ENOENT'
      ? 'the packaged instructions file is missing'
      : ['EACCES', 'EPERM'].includes(error.code)
        ? 'access to the packaged instructions file was denied'
        : 'the packaged instructions file could not be read';
    throw new PackagedAgentInstructionsError(`BC Dev Toolset could not load its agent instructions because ${reason}. Check the extension folder permissions or reinstall the extension, then reload VS Code and restart the agent.`);
  }
}

function ownedRule(body) {
  const hash = createHash('sha256').update(body).digest('hex');
  return `<!-- BC Dev Toolset managed rule: ${hash} -->\n${body}`;
}

async function removeTemporaryRule(files, temporary) {
  try { await files.unlink(temporary); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function syncClaudeInstructions(homeDirectory, enabled) {
  const home = authorizeRoot(homeDirectory, 'Claude user home');
  const files = new BcQualityFiles(home);
  const rules = resolveWithinRoot(home, '.claude', 'rules');
  const rule = resolveWithinRoot(rules, 'bc-dev-toolset.md');
  const desired = enabled ? ownedRule(`${readAgentInstructions().replace(/\r\n/g, '\n')}\n`) : undefined;
  async function readRule() {
    try { return await files.readFile(rule, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  if (await readRule() === desired) return { changed: false };

  const stateDirectory = resolveWithinRoot(home, '.bcdevtoolset');
  await files.mkdir(stateDirectory, { recursive: true });
  const release = await acquireLock(files, resolveWithinRoot(stateDirectory, 'claude-instructions.lock'));
  if (!release) return { changed: false, warning: 'Another VS Code window is updating the Claude rule. Reload VS Code after it finishes.' };
  try {
    const current = await readRule();
    if (current === desired) return { changed: false };
    if (current !== undefined && current !== ownedRule(current.slice(current.indexOf('\n') + 1))) {
      return { changed: false, warning: 'The personal rule ~/.claude/rules/bc-dev-toolset.md is user-owned or modified. Move it if you want the Toolset to manage this path, then reload VS Code.' };
    }
    if (desired === undefined) {
      await files.unlink(rule);
      return { changed: true };
    }
    await files.mkdir(rules, { recursive: true });
    const temporary = resolveWithinRoot(rules, `.bc-dev-toolset-${randomUUID()}.tmp`);
    const handle = await files.open(temporary, 'wx');
    try {
      try { await handle.writeFile(desired); }
      finally { await handle.close(); }
      if (current === undefined) await files.link(temporary, rule);
      else if (await readRule() === current) await files.rename(temporary, rule);
      else return { changed: false, warning: 'The personal Claude rule changed during maintenance. Inspect it and reload VS Code.' };
    } finally {
      await removeTemporaryRule(files, temporary);
    }
    return { changed: true };
  } finally { await release(); }
}

module.exports = { PackagedAgentInstructionsError, readAgentInstructions, syncClaudeInstructions };
