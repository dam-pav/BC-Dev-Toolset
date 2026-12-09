'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { authorizeRoot, assertWithinRoot, resolveWithinRoot } = require('./path-security');

function discoverAlTool(extensionPath, options = {}) {
  const platform = options.platform || process.platform;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1 || probeTimeoutMs > 60000) {
    throw new Error('ALTool probe timeout must be an integer between 1 and 60000 milliseconds');
  }
  const root = authorizeRoot(extensionPath, 'Microsoft AL extension root');
  const realRoot = fs.realpathSync(root); // nosemgrep -- explicitly authorized extension installation
  const executable = platform === 'win32' ? 'altool.exe' : 'altool';
  const probe = options.probe || ((validatedPath) => execFileSync(validatedPath, ['--help'], {
    encoding: 'utf8', timeout: probeTimeoutMs, maxBuffer: 1024 * 1024, windowsHide: true
  }));
  const failures = [];
  let probeCode;
  let probeStatus;
  const tried = new Set();

  function validate(candidate) {
    const validatedPath = assertWithinRoot(root, candidate);
    if (tried.has(validatedPath)) return false;
    tried.add(validatedPath);
    try {
      const realPath = fs.realpathSync(validatedPath); // nosemgrep -- lexical containment checked above; physical containment checked before use
      assertWithinRoot(realRoot, realPath);
      if (!fs.statSync(realPath).isFile()) return false; // nosemgrep -- physical containment in authorized extension root checked above
      const help = probe(realPath);
      if (!/Microsoft AL CLI tools/i.test(help) || !/\bcompile\b/i.test(help)) {
        throw new Error('Unexpected ALTool help; compile command is unavailable');
      }
      if (options.requireMcp && !/^\s*launchmcpserver\b/im.test(help)) {
        throw Object.assign(new Error('ALTool does not provide the launchmcpserver command'), { code: 'ALTOOL_MCP_UNSUPPORTED' });
      }
      if (options.requireSymbolPackages && (!/\bCreateSymbolPackage\b/i.test(help) || !/\bGetPackageManifest\b/i.test(help))) {
        throw Object.assign(new Error('ALTool does not provide the required symbol package commands'), { code: 'ALTOOL_SYMBOL_PACKAGES_UNSUPPORTED' });
      }
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        failures.push(`${validatedPath}: ${error.message}`);
        probeCode ??= error.code;
        probeStatus ??= error.status;
      }
      return false;
    }
  }

  for (const segments of [['bin', executable], ['bin', platform, executable]]) {
    const candidate = resolveWithinRoot(root, ...segments);
    if (validate(candidate)) return candidate;
  }

  // Search only this installation. Never follow directory symlinks/junctions.
  const pending = [root];
  const candidates = [];
  let entriesSeen = 0;
  while (pending.length) {
    const directory = assertWithinRoot(root, pending.pop());
    assertWithinRoot(realRoot, fs.realpathSync(directory)); // nosemgrep -- directory is lexically contained; physical containment checked before enumeration
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { // nosemgrep -- both lexical and physical containment verified above
      if (++entriesSeen > 50000) throw new Error('ALTool discovery exceeded the 50000-entry limit');
      if (entry.isSymbolicLink()) continue;
      const candidate = resolveWithinRoot(root, path.relative(root, directory), entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      else if (entry.isFile() && entry.name === executable) candidates.push(candidate);
    }
  }
  // Do not guess between multiple runnable copies, even if both advertise compile.
  if (candidates.length > 16) throw new Error('ALTool discovery found more than 16 candidates; refusing to probe an ambiguous installation');
  const usable = candidates.sort().filter(validate);
  if (usable.length === 1) return usable[0];
  if (usable.length > 1) throw new Error(`Ambiguous ALTool installation; multiple runnable candidates: ${usable.join(', ')}`);
  throw Object.assign(new Error(`No compatible ALTool for ${platform} in ${root}. ${failures.join('; ')}`), {
    code: failures.length ? probeCode : 'ENOENT',
    status: probeStatus
  });
}

module.exports = { discoverAlTool };
