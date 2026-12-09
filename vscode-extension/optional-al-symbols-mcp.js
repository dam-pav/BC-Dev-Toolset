'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline, Transform } = require('node:stream');

const serverName = 'al-symbols-mcp';
const packageName = 'al-mcp-server';
const entrySegments = ['dist', 'cli', 'install.js'];
const copilotOwnerKey = 'BCDEVTOOLSET_AL_SYMBOLS_MCP_OWNER';

function packageRootFromNpm() {
  return invokeNpm(['root', '--global'], 5000)?.trim();
}

function invokeNpm(args, timeout) {
  const options = {
    encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], cwd: path.dirname(process.execPath)
  };
  if (process.platform === 'win32') {
    const installation = discoverWindowsNpm();
    return installation ? execFileSync(installation.node, [installation.cli, ...args], options) : undefined;
  }
  try { return execFileSync('npm', args, options); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function discoverWindowsNpm() {
  const locations = [
    ...(path.basename(process.execPath).toLowerCase() === 'node.exe' ? [path.dirname(process.execPath)] : []),
    ...(process.env.PATH || '').split(path.delimiter).filter((directory) => path.isAbsolute(directory)),
    ...[process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']]
      .filter((directory) => directory && path.isAbsolute(directory)).map((directory) => path.join(directory, 'nodejs'))
  ];
  for (const location of new Set(locations)) {
    try {
      const root = fs.realpathSync(location); // nosemgrep -- candidate is an explicit Node installation or PATH directory
      const node = realFileWithinRoot(root, 'node.exe');
      const cli = realFileWithinRoot(root, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      return { node, cli };
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return undefined;
}

function containedPath(root, candidate) {
  if (!path.isAbsolute(root)) throw new Error('Expected an absolute configuration or installation path.');
  const resolved = path.resolve(candidate);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('The requested file is outside the authorized directory.');
  }
  return resolved;
}

function readOptionalFile(filename) {
  try {
    return fs.readFileSync(filename, 'utf8'); // nosemgrep -- callers validate lexical and physical containment
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function realFileWithinRoot(root, ...segments) {
  const candidate = containedPath(root, path.resolve(root, ...segments));
  const resolved = fs.realpathSync(candidate); // nosemgrep -- candidate is within the intended installation, physical containment is checked below
  return containedPath(root, resolved);
}

function findInstalledAlSymbolsServer({ getNpmRoot = packageRootFromNpm, alToolPath } = {}) {
  const root = getNpmRoot();
  if (root === undefined) return undefined;
  if (!path.isAbsolute(root)) throw new Error('npm did not report an absolute global package directory.');
  let realNpmRoot;
  try {
    realNpmRoot = fs.realpathSync(root); // nosemgrep -- this is the explicitly authorized npm global root
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }

  let packageRoot;
  try {
    packageRoot = realFileWithinRoot(realNpmRoot, packageName);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const manifestPath = realFileWithinRoot(packageRoot, 'package.json');
  const manifest = JSON.parse(readOptionalFile(manifestPath));
  if (manifest?.name !== packageName || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.version || '') ||
      manifest.bin?.[packageName] !== entrySegments.join('/')) {
    throw new Error('The installed AL Dependency MCP package has an unexpected manifest.');
  }
  const entrypoint = realFileWithinRoot(packageRoot, ...entrySegments);
  if (!fs.statSync(entrypoint).isFile()) { // nosemgrep -- validated real path inside packageRoot
    throw new Error('The installed AL Dependency MCP launcher is not a file.');
  }
  const server = { command: 'node', args: [entrypoint] };
  if (alToolPath) server.env = { AL_CLI_PATH: alToolPath };
  return server;
}

function configurationRoot(root) {
  return containedPath(root, root);
}

function findOptionalConfiguration(root, ...segments) {
  if (!root) return null;
  try {
    return readOptionalFile(realFileWithinRoot(fs.realpathSync(configurationRoot(root)), ...segments)); // nosemgrep -- authorized root supplied by the editor or user
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseEditorConfiguration(text) {
  const withoutComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token.startsWith('"') ? token : ' ');
  return JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (token) => token.startsWith('"') ? token : ''));
}

function hasRegistration(text, property, parse = JSON.parse) {
  const group = text === null ? undefined : parse(text)?.[property];
  return Boolean(group && Object.hasOwn(group, serverName));
}

function getCopilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
}

function registerAlSymbolsWithCopilot({ server, copilotHome = getCopilotHome(), workspaceRoot, editorProfileRoot } = {}) {
  if (!server?.env?.AL_CLI_PATH) throw new Error('A verified Microsoft ALTool launcher is required.');
  if (hasRegistration(findOptionalConfiguration(workspaceRoot, '.mcp.json'), 'mcpServers') ||
      hasRegistration(findOptionalConfiguration(workspaceRoot, '.vscode', 'mcp.json'), 'servers', parseEditorConfiguration) ||
      hasRegistration(findOptionalConfiguration(editorProfileRoot, 'mcp.json'), 'servers', parseEditorConfiguration)) {
    return 'preserved';
  }

  const root = configurationRoot(copilotHome);
  fs.mkdirSync(root, { recursive: true }); // nosemgrep -- explicit user Copilot configuration directory
  const realRoot = fs.realpathSync(root); // nosemgrep -- explicit user Copilot configuration directory
  const configPath = containedPath(realRoot, path.resolve(realRoot, 'mcp-config.json'));
  const original = readCopilotConfiguration(realRoot);
  const config = original === null ? {} : JSON.parse(original);
  if (!isObject(config) || (Object.hasOwn(config, 'mcpServers') && !isObject(config.mcpServers))) {
    throw new Error('Invalid Copilot configuration.');
  }
  const exists = Boolean(config.mcpServers && Object.hasOwn(config.mcpServers, serverName));
  const current = config.mcpServers?.[serverName];
  if (exists && !isManagedCopilotRegistration(current)) return 'preserved';
  config.mcpServers ??= {};
  const definition = { type: 'stdio', ...server, tools: ['*'] };
  config.mcpServers[serverName] = {
    ...definition,
    env: { ...server.env, [copilotOwnerKey]: copilotDefinitionDigest(definition) }
  };
  if (exists && copilotDefinitionDigest(current) === copilotDefinitionDigest(config.mcpServers[serverName])) return 'preserved';

  const temporary = containedPath(realRoot, path.resolve(realRoot, `.mcp-config.${randomUUID()}.tmp`));
  let ownsTemporary = false;
  let temporaryFd;
  try {
    temporaryFd = fs.openSync(temporary, 'wx', 0o600); // nosemgrep -- exclusive creation inside the real authorized Copilot root
    ownsTemporary = true;
    if (original !== null) preserveCopilotFilePermissions(realRoot, temporary);
    fs.writeFileSync(temporaryFd, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.closeSync(temporaryFd);
    temporaryFd = undefined;
    if (readCopilotConfiguration(realRoot) !== original) throw new Error('Copilot configuration changed while setting up the server.');
    fs.renameSync(temporary, configPath); // nosemgrep -- both paths were checked against the real authorized Copilot root
  } finally {
    try {
      if (temporaryFd !== undefined) fs.closeSync(temporaryFd);
    } finally {
      if (ownsTemporary) fs.rmSync(temporary, { force: true }); // nosemgrep -- removes only owned temporary file inside authorized Copilot root
    }
  }
  return exists ? 'updated' : 'added';
}

function readCopilotConfiguration(root) {
  try {
    return readOptionalFile(regularCopilotConfigurationPath(root));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function regularCopilotConfigurationPath(root) {
  const configPath = containedPath(root, path.resolve(root, 'mcp-config.json'));
  if (!fs.lstatSync(configPath).isFile()) throw new Error('Expected a regular Copilot configuration file.'); // nosemgrep -- canonical parent, fixed filename, no symlinks
  return realFileWithinRoot(root, 'mcp-config.json');
}

function preserveCopilotFilePermissions(root, target) {
  const source = regularCopilotConfigurationPath(root);
  const destination = containedPath(root, target);
  if (process.platform === 'win32') {
    const command = '$ErrorActionPreference = "Stop"; ' +
      '$acl = Get-Acl -LiteralPath $env:BCDEVTOOLSET_MCP_ACL_SOURCE; ' +
      'Set-Acl -LiteralPath $env:BCDEVTOOLSET_MCP_ACL_TARGET -AclObject $acl';
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 5000,
      env: {
        ...process.env,
        BCDEVTOOLSET_MCP_ACL_SOURCE: source,
        BCDEVTOOLSET_MCP_ACL_TARGET: destination
      }
    });
    return;
  }
  const existing = fs.statSync(source); // nosemgrep -- regular file inside authorized Copilot root
  const staged = fs.statSync(destination); // nosemgrep -- own temporary file inside authorized Copilot root
  if (existing.uid !== staged.uid || existing.gid !== staged.gid) fs.chownSync(destination, existing.uid, existing.gid); // nosemgrep -- authorized destination
  fs.chmodSync(destination, existing.mode & 0o777); // nosemgrep -- authorized destination
}

function copilotDefinitionDigest(definition) {
  return createHash('sha256').update(JSON.stringify(canonicalDefinition(definition))).digest('hex');
}

function canonicalDefinition(value) {
  if (Array.isArray(value)) return value.map(canonicalDefinition);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalDefinition(value[key])]));
}

function isManagedCopilotRegistration(definition) {
  if (!isObject(definition?.env)) return false;
  const { [copilotOwnerKey]: owner, ...env } = definition.env;
  return owner === copilotDefinitionDigest({ ...definition, env });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function verifiedAlTool(installRoot, candidate) {
  const realRoot = fs.realpathSync(configurationRoot(installRoot)); // nosemgrep -- editor provides the authorized Microsoft AL extension root
  const filename = containedPath(installRoot, candidate);
  const checked = containedPath(realRoot, fs.realpathSync(filename)); // nosemgrep -- verifies physical containment before launching
  const executable = process.platform === 'win32' ? 'altool.exe' : 'altool';
  if (path.basename(checked) !== executable) throw new Error('Invalid Microsoft ALTool filename.');
  const version = execFileSync(checked, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
  if (!version) throw new Error('Microsoft ALTool did not report its version.');
  const help = execFileSync(checked, ['--help'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (!/Microsoft AL CLI tools/i.test(help) || !/\bCreateSymbolPackage\b/i.test(help) || !/\bGetPackageManifest\b/i.test(help)) {
    throw new Error('Microsoft ALTool does not provide the required symbol package commands.');
  }
  return checked;
}

function windowsPowerShell() {
  const windowsRoot = process.env.SystemRoot || 'C:/Windows';
  return containedPath(windowsRoot, path.resolve(windowsRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'));
}

function createAlSymbolsMcpLaunch(server, { alExtensionRoot, alToolPath }) {
  return {
    command: server.command,
    args: [__filename, 'serve', server.args[0], alExtensionRoot],
    env: { AL_CLI_PATH: alToolPath }
  };
}

function serveAlSymbols(entrypoint, alExtensionRoot) {
  if (process.stdin.isTTY || process.stdout.isTTY) throw new Error('MCP must run over stdio.');
  if (process.platform === 'win32') {
    const command = '$ErrorActionPreference = "Stop"; $identity = [Security.Principal.WindowsIdentity]::GetCurrent(); ' +
      'try { if (([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 } } finally { $identity.Dispose() }';
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 5000
    });
  }
  if (!path.isAbsolute(entrypoint)) throw new Error('Expected an absolute package path.');
  const recordedNpmRoot = path.resolve(path.dirname(entrypoint), '../../..');
  const server = findInstalledAlSymbolsServer({ getNpmRoot: () => recordedNpmRoot });
  if (server?.args[0] !== entrypoint) throw new Error('The recorded AL Dependency MCP package is unavailable.');
  const alToolPath = verifiedAlTool(alExtensionRoot, process.env.AL_CLI_PATH);
  const child = spawn(process.execPath, server.args, {
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
    env: { ...process.env, AL_CLI_PATH: alToolPath }
  });
  let blocked = false;
  const launcherGuard = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        if (fs.realpathSync(alToolPath) !== alToolPath || !fs.statSync(alToolPath).isFile()) { // nosemgrep -- startup verified path physically belongs to the installed AL extension
          throw new Error('The Microsoft ALTool launcher has changed.');
        }
      } catch (error) {
        blocked = true;
        callback(error);
        return;
      }
      callback(null, chunk);
    }
  });
  // Upstream starts ALTool lazily. Gate incoming bytes without interpreting MCP messages.
  pipeline(process.stdin, launcherGuard, child.stdin, () => {
    if (blocked) {
      reportServeFailure();
      child.kill();
    }
  });
  child.on('error', () => reportServeFailure());
  child.on('exit', (code) => {
    if (!blocked) process.exitCode = code ?? 1;
    process.stdin.destroy();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
}

function reportServeFailure() {
  process.stderr.write('BC Dev Toolset could not start the AL Dependency MCP server. Run VS Code and your MCP client as a normal user. Verify AL Language and the npm package are installed, then rerun Install/Update Prerequisites for Copilot or Configure Codex MCP Integration for Codex.\n');
  process.exitCode = 1;
}

function cliResult(action, setup) {
  if (action === 'install') {
    try {
      const output = invokeNpm(['install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', 'al-mcp-server@2.5.0'], 5 * 60 * 1000);
      return output === undefined ? { status: 'failed', stage: 'npm-launcher' } : { status: 'installed' };
    } catch (error) {
      return { status: 'failed', stage: 'npm-install', ...getSafeProcessStatus(error) };
    }
  }
  let server;
  try {
    server = findInstalledAlSymbolsServer();
  } catch (error) {
    return { status: 'failed', stage: 'package-discovery', ...getSafeProcessStatus(error) };
  }
  if (!server) return { status: 'missing' };
  try {
    const version = execFileSync(process.execPath, [...server.args, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    if (!/^al-mcp-server v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) return { status: 'failed', stage: 'package-verification' };
  } catch (error) {
    return { status: 'failed', stage: 'package-verification', ...getSafeProcessStatus(error) };
  }
  if (action === 'probe') return { status: 'installed' };
  let alToolPath;
  try {
    alToolPath = verifiedAlTool(setup.alExtensionRoot, setup.alToolPath);
  } catch (error) {
    return { status: 'failed', stage: 'altool-verification', ...getSafeProcessStatus(error) };
  }
  try {
    const launch = createAlSymbolsMcpLaunch(server, { ...setup, alToolPath });
    return { status: registerAlSymbolsWithCopilot({ ...setup, server: launch }) };
  } catch (error) {
    return { status: 'failed', stage: 'copilot-registration', ...getSafeProcessStatus(error) };
  }
}

function getSafeProcessStatus(error) {
  return {
    exitCode: Number.isSafeInteger(error.status) ? error.status : undefined,
    code: /^[A-Z][A-Z0-9_]{1,29}$/.test(error.code || '') ? error.code : undefined
  };
}

module.exports = { createAlSymbolsMcpLaunch, findInstalledAlSymbolsServer, registerAlSymbolsWithCopilot };

if (require.main === module) {
  const [action, first, second] = process.argv.slice(2);
  if (action === 'serve') {
    try { serveAlSymbols(first, second); }
    catch { reportServeFailure(); }
  } else {
    try {
      if (!['probe', 'install', 'copilot'].includes(action)) throw new Error('Invalid setup action.');
      const setup = first ? JSON.parse(Buffer.from(first, 'base64').toString('utf8')) : {};
      const result = cliResult(action, setup);
      process.stdout.write(JSON.stringify(result));
      if (result.status === 'failed') process.exitCode = 1;
    } catch {
      process.stdout.write(JSON.stringify({ status: 'failed', stage: 'setup-input' }));
      process.exitCode = 1;
    }
  }
}
