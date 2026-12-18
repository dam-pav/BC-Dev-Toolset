const fs = require('fs');
const path = require('path');

const instructionsPath = path.join(__dirname, 'assets', 'prompts', 'bc-dev-toolset-instructions.md');

function readAgentInstructions() {
  try {
    return fs.readFileSync(instructionsPath, 'utf8').trim();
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
