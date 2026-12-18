const fs = require('fs');
const { authorizeRoot, resolveWithinRoot } = require('./path-security');

const extensionRoot = authorizeRoot(__dirname, 'Installed extension directory');
const instructionsPath = resolveWithinRoot(extensionRoot, 'assets', 'prompts', 'bc-dev-toolset-instructions.md');

function readAgentInstructions() {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed path segments are contained by the authorized extension installation.
    return fs.readFileSync(instructionsPath, 'utf8').trim(); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  } catch (error) {
    const reason = error.code === 'ENOENT'
      ? 'the packaged instructions file is missing'
      : ['EACCES', 'EPERM'].includes(error.code)
        ? 'access to the packaged instructions file was denied'
        : 'the packaged instructions file could not be read';
    throw new Error(`BC Dev Toolset could not load its agent instructions because ${reason}. Check the extension folder permissions or reinstall the extension, then reload VS Code and restart the agent.`);
  }
}

module.exports = { readAgentInstructions };
