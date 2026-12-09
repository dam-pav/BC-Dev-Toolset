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
      const root = canonicalDirectory(location);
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

function canonicalDirectory(root) {
  const authorizedRoot = containedPath(root, root);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- canonicalize only the absolute directory explicitly authorized by npm, the user or VS Code.
  return fs.realpathSync(authorizedRoot); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
}

function readOptionalFile(root, ...segments) {
  try {
    const file = realFileWithinRoot(root, ...segments);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the real file is contained in the canonical authorized directory.
    return fs.readFileSync(file, 'utf8'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function realFileWithinRoot(root, ...segments) {
  const candidate = containedPath(root, path.resolve(root, ...segments));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- candidate is lexically contained and its physical containment is checked before use.
  const resolved = fs.realpathSync(candidate); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  return containedPath(root, resolved);
}

function findInstalledAlSymbolsServer({ getNpmRoot = packageRootFromNpm, alToolPath } = {}) {
  const root = getNpmRoot();
  if (root === undefined) return undefined;
  if (!path.isAbsolute(root)) throw new Error('npm did not report an absolute global package directory.');
  let realNpmRoot;
  try {
    realNpmRoot = canonicalDirectory(root);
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
  const manifestText = readOptionalFile(packageRoot, 'package.json');
  if (manifestText === null) throw serveError('AL_PACKAGE_MANIFEST_MISSING', 'The installed AL Dependency MCP package manifest is missing.');
  let manifest;
  try { manifest = JSON.parse(manifestText); }
  catch { throw serveError('AL_PACKAGE_MANIFEST_INVALID', 'The installed AL Dependency MCP package has an unexpected manifest.'); }
  if (manifest?.name !== packageName || !isPackageVersion(manifest.version) ||
      manifest.bin?.['al-mcp-server'] !== entrySegments.join('/')) {
    throw serveError('AL_PACKAGE_MANIFEST_INVALID', 'The installed AL Dependency MCP package has an unexpected manifest.');
  }
  let entrypoint;
  try { entrypoint = realFileWithinRoot(packageRoot, ...entrySegments); }
  catch (error) {
    if (error.code === 'ENOENT') throw serveError('AL_PACKAGE_ENTRYPOINT_MISSING', 'The installed AL Dependency MCP launcher is missing.');
    throw error;
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- entrypoint is resolved within the canonical npm package directory.
  if (!fs.statSync(entrypoint).isFile()) { // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
    throw serveError('AL_PACKAGE_ENTRYPOINT_INVALID', 'The installed AL Dependency MCP launcher is not a file.');
  }
  const server = { command: 'node', args: [entrypoint] };
  if (alToolPath) server.env = { AL_CLI_PATH: alToolPath };
  return server;
}

function isPackageVersion(version) {
  if (typeof version !== 'string') return false;
  const separator = version.search(/[-+]/);
  const core = separator === -1 ? version : version.slice(0, separator);
  const components = core.split('.');
  return components.length === 3 && components.every((component) => /^\d+$/.test(component)) &&
    (separator === -1 || /^[\w.-]+$/.test(version.slice(separator + 1)));
}

function readOptionalConfiguration(root, parse, ...segments) {
  if (!root) return undefined;
  try {
    const text = readOptionalFile(canonicalDirectory(root), ...segments);
    return text === null ? undefined : parse(text);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function parseEditorConfiguration(text) {
  const withoutComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token.startsWith('"') ? token : ' ');
  return JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (token) => token.startsWith('"') ? token : ''));
}

function hasRegistration(group) {
  return Boolean(group && Object.hasOwn(group, serverName));
}

function getCopilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
}

function registerAlSymbolsWithCopilot({ server, copilotHome = getCopilotHome(), workspaceRoot, editorProfileRoot } = {}) {
  if (!server?.env?.AL_CLI_PATH) throw new Error('A verified Microsoft ALTool launcher is required.');
  if (hasRegistration(readOptionalConfiguration(workspaceRoot, JSON.parse, '.mcp.json')?.mcpServers) ||
      hasRegistration(readOptionalConfiguration(workspaceRoot, parseEditorConfiguration, '.vscode', 'mcp.json')?.servers) ||
      hasRegistration(readOptionalConfiguration(editorProfileRoot, parseEditorConfiguration, 'mcp.json')?.servers)) {
    return 'preserved';
  }

  const root = containedPath(copilotHome, copilotHome);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the user-selected Copilot directory is normalized at the authorization boundary.
  fs.mkdirSync(root, { recursive: true }); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  const realRoot = canonicalDirectory(root);
  const configPath = containedPath(realRoot, path.resolve(realRoot, 'mcp-config.json'));
  const original = readCopilotConfiguration(realRoot);
  const config = original === null ? {} : JSON.parse(original);
  if (!isObject(config) || (Object.hasOwn(config, 'mcpServers') && !isObject(config.mcpServers))) {
    throw new Error('Invalid Copilot configuration.');
  }
  const exists = Boolean(config.mcpServers && Object.hasOwn(config.mcpServers, serverName));
  const current = config.mcpServers?.['al-symbols-mcp'];
  if (exists && !isManagedCopilotRegistration(current)) return 'preserved';
  config.mcpServers ??= {};
  const definition = { type: 'stdio', ...server, tools: ['*'] };
  const updated = {
    ...definition,
    env: { ...server.env, BCDEVTOOLSET_AL_SYMBOLS_MCP_OWNER: copilotDefinitionDigest(definition) }
  };
  if (exists && copilotDefinitionDigest(current) === copilotDefinitionDigest(updated)) return 'preserved';
  config.mcpServers['al-symbols-mcp'] = updated;

  const temporary = containedPath(realRoot, path.resolve(realRoot, `.mcp-config.${randomUUID()}.tmp`));
  let ownsTemporary = false;
  let temporaryFd;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- exclusive creation of a generated path confined to the canonical Copilot directory.
    temporaryFd = fs.openSync(temporary, 'wx', 0o600); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
    ownsTemporary = true;
    if (original !== null) preserveCopilotFilePermissions(realRoot, temporary);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the descriptor belongs to the exclusively created file in the canonical Copilot directory.
    fs.writeFileSync(temporaryFd, `${JSON.stringify(config, null, 2)}\n`, 'utf8'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
    fs.closeSync(temporaryFd);
    temporaryFd = undefined;
    if (readCopilotConfiguration(realRoot) !== original) throw new Error('Copilot configuration changed while setting up the server.');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths were checked against the canonical authorized Copilot directory.
    fs.renameSync(temporary, configPath); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  } finally {
    try {
      if (temporaryFd !== undefined) fs.closeSync(temporaryFd);
    } finally {
      if (ownsTemporary) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- remove only the owned temporary file confined to the canonical Copilot directory.
        fs.rmSync(temporary, { force: true }); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
      }
    }
  }
  return exists ? 'updated' : 'added';
}

function readCopilotConfiguration(root) {
  try {
    return readOptionalFile(root, regularCopilotConfigurationPath(root));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function regularCopilotConfigurationPath(root) {
  const configPath = containedPath(root, path.resolve(root, 'mcp-config.json'));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the filename is fixed under the canonical Copilot directory and lstat does not follow the leaf.
  if (!fs.lstatSync(configPath).isFile()) throw new Error('Expected a regular Copilot configuration file.'); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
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
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- source is a regular file within the canonical Copilot directory.
  const existing = fs.statSync(source); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- destination is the owned temporary file confined to the canonical Copilot directory.
  const staged = fs.statSync(destination); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  if (existing.uid !== staged.uid || existing.gid !== staged.gid) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- change only the contained, owned temporary file.
    fs.chownSync(destination, existing.uid, existing.gid); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- change only the contained, owned temporary file.
  fs.chmodSync(destination, existing.mode & 0o777); // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
}

function copilotDefinitionDigest(definition) {
  return createHash('sha256').update(JSON.stringify(canonicalDefinition(definition))).digest('hex');
}

function canonicalDefinition(value) {
  if (Array.isArray(value)) return value.map(canonicalDefinition);
  if (!isObject(value)) return value;
  const entries = Object.entries(value).sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0);
  return Object.fromEntries(entries.map(([key, member]) => [key, canonicalDefinition(member)]));
}

function isManagedCopilotRegistration(definition) {
  if (!isObject(definition?.env)) return false;
  const { BCDEVTOOLSET_AL_SYMBOLS_MCP_OWNER: owner, ...env } = definition.env;
  return owner === copilotDefinitionDigest({ ...definition, env });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function verifiedAlTool(installRoot, candidate) {
  const realRoot = canonicalDirectory(installRoot);
  const filename = containedPath(installRoot, candidate);
  const checked = realFileWithinRoot(realRoot, path.relative(installRoot, filename));
  const executable = process.platform === 'win32' ? 'altool.exe' : 'altool';
  if (path.basename(checked) !== executable) throw serveError('ALTOOL_FILENAME_INVALID');
  const version = execFileSync(checked, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
  if (!version) throw serveError('ALTOOL_VERSION_MISSING');
  const help = execFileSync(checked, ['--help'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (!/Microsoft AL CLI tools/i.test(help) || !/\bCreateSymbolPackage\b/i.test(help) || !/\bGetPackageManifest\b/i.test(help)) {
    throw serveError('ALTOOL_COMMANDS_MISSING');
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

function verifyServeSetup(entrypoint, alExtensionRoot) {
  let stage = 'transport verification';
  try {
    if (process.stdin.isTTY || process.stdout.isTTY) throw serveError('MCP_STDIO_REQUIRED');
    stage = 'privilege verification';
    if (process.platform === 'win32') {
      const command = '$ErrorActionPreference = "Stop"; $identity = [Security.Principal.WindowsIdentity]::GetCurrent(); ' +
        'try { if (([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 42 } } finally { $identity.Dispose() }';
      execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true, timeout: 5000
      });
    }

    stage = 'package discovery';
    if (typeof entrypoint !== 'string' || !path.isAbsolute(entrypoint)) throw serveError('AL_PACKAGE_PATH_INVALID');
    const recordedNpmRoot = path.resolve(path.dirname(entrypoint), '../../..');
    const server = findInstalledAlSymbolsServer({ getNpmRoot: () => recordedNpmRoot });
    if (!server) throw serveError('AL_PACKAGE_MISSING');
    if (server.args[0] !== entrypoint) throw serveError('AL_PACKAGE_MISMATCH');

    stage = 'ALTool verification';
    const alToolPath = verifiedAlTool(alExtensionRoot, process.env.AL_CLI_PATH);
    return { server, alToolPath };
  } catch (error) {
    reportServeFailure(stage, error);
    return undefined;
  }
}

function serveAlSymbols(entrypoint, alExtensionRoot) {
  const setup = verifyServeSetup(entrypoint, alExtensionRoot);
  if (!setup) return;
  const { server, alToolPath } = setup;
  const child = spawn(process.execPath, server.args, {
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
    env: { ...process.env, AL_CLI_PATH: alToolPath }
  });
  let launcherFailure;
  const launcherGuard = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- startup verified the physical path inside the installed AL extension; refuse a redirected launcher.
        const sameLauncher = fs.realpathSync(alToolPath) === alToolPath; // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- only inspect the same canonical launcher previously verified inside the authorized extension directory.
        if (!sameLauncher || !fs.statSync(alToolPath).isFile()) { // nosemgrep: javascript_pathtraversal_rule-non-literal-fs-filename
          throw serveError('ALTOOL_CHANGED');
        }
      } catch (error) {
        launcherFailure = error;
        callback(error);
        return;
      }
      callback(null, chunk);
    }
  });
  // Upstream starts ALTool lazily. Gate incoming bytes without interpreting MCP messages.
  pipeline(process.stdin, launcherGuard, child.stdin, () => {
    if (launcherFailure) {
      reportServeFailure('ALTool availability', launcherFailure);
      child.kill();
    }
  });
  child.on('error', (error) => reportServeFailure('server process', error));
  child.on('exit', (code) => {
    if (!launcherFailure) process.exitCode = code ?? 1;
    process.stdin.destroy();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
}

function serveError(code, message = 'AL Dependency MCP launcher verification failed.') {
  return Object.assign(new Error(message), { code });
}

function reportServeFailure(stage, error) {
  const { code, exitCode } = getSafeProcessStatus(error);
  const status = code ? ` (${code})` : exitCode !== undefined ? ` (exit ${exitCode})` : '';
  const stopped = stage === 'ALTool availability';
  let recovery;
  if (stage === 'transport verification') {
    recovery = 'Start the server from its MCP client over standard input and output.';
  } else if (stage === 'privilege verification') {
    recovery = exitCode === 42
      ? 'The client is running with administrator privileges. Run VS Code and your MCP client as a normal user.'
      : 'The Toolset could not verify the Windows access token. Check that Windows PowerShell can start.';
  } else if (stage === 'package discovery') {
    recovery = describePackageDiscoveryFailure(code);
  } else if (stage === 'ALTool verification' || stopped) {
    recovery = describeAlToolFailure(code);
  } else {
    recovery = 'Verify that Node.js and the global npm installation of al-mcp-server can start.';
  }
  const outcome = stopped ? 'stopped' : 'could not start';
  const sideEffect = stopped ? ' The Toolset closed the MCP connection before forwarding the affected request.' : '';
  process.stderr.write(`BC Dev Toolset ${outcome} the AL Dependency MCP server during ${stage}${status}.${sideEffect} ${recovery} Rerun Install/Update Prerequisites for Copilot or Configure Codex MCP Integration for Codex.\n`);
  process.exitCode = 1;
}

function describePackageDiscoveryFailure(code) {
  switch (code) {
    case 'AL_PACKAGE_MISSING': return 'The recorded AL Dependency MCP package is missing. Restore the global npm installation of al-mcp-server.';
    case 'AL_PACKAGE_PATH_INVALID': return 'The recorded npm launcher path is invalid. Regenerate the registration from the installed package.';
    case 'AL_PACKAGE_MISMATCH': return 'The recorded npm launcher has moved. Verify the global npm installation and regenerate the registration.';
    case 'AL_PACKAGE_MANIFEST_MISSING': return 'The package manifest is missing. Repair the global npm installation of al-mcp-server.';
    case 'AL_PACKAGE_MANIFEST_INVALID': return 'The package manifest is invalid or does not identify a supported launcher. Repair the global npm installation of al-mcp-server.';
    case 'AL_PACKAGE_ENTRYPOINT_MISSING': return 'The installed npm launcher is missing. Repair the global npm installation of al-mcp-server.';
    case 'AL_PACKAGE_ENTRYPOINT_INVALID': return 'The installed npm launcher is not a regular file. Repair the global npm installation of al-mcp-server.';
    case 'EACCES':
    case 'EPERM': return 'Access to the global npm installation was denied. Check its file and directory permissions.';
    default: return 'Verify the global npm installation of al-mcp-server and its launcher.';
  }
}

function describeAlToolFailure(code) {
  switch (code) {
    case 'ENOENT': return 'The recorded ALTool executable is missing. Repair or update the Microsoft AL Language extension and reload VS Code.';
    case 'EACCES':
    case 'EPERM': return 'Access to the recorded ALTool executable was denied. Check permissions on the Microsoft AL Language extension installation.';
    case 'ETIMEDOUT': return 'The ALTool check timed out. Close any unresponsive ALTool process and reload VS Code. If it persists, repair the Microsoft AL Language extension.';
    case 'ALTOOL_FILENAME_INVALID':
    case 'ALTOOL_VERSION_MISSING':
    case 'ALTOOL_COMMANDS_MISSING': return 'The recorded ALTool is incompatible. Update the Microsoft AL Language extension and reload VS Code.';
    case 'ALTOOL_CHANGED': return 'The recorded ALTool executable changed. Reload VS Code to locate the current Microsoft AL Language installation.';
    default: return 'Verify or repair the Microsoft AL Language extension and reload VS Code.';
  }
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
    const versionPrefix = 'al-mcp-server v';
    if (!version.startsWith(versionPrefix) || !isPackageVersion(version.slice(versionPrefix.length))) {
      return { status: 'failed', stage: 'package-verification' };
    }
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
    catch (error) { reportServeFailure('server process', error); }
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
