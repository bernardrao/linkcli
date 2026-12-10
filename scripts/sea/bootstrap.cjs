/**
 * Entry point embedded in the LinkCli single executable (Node SEA).
 *
 * The executable carries the whole application (server build, client build and
 * the traced production node_modules) as one gzipped ustar asset. On first run
 * it is unpacked into ~/.linkcli/runtime/<hash>/; later runs reuse that tree.
 *
 * Usage modes:
 *   linkcli [cli args...]              -> runs the LinkCli command line (default: start server)
 *   linkcli /path/to/script.js ...     -> runs a Node script. The server launches helper
 *                                       scripts with process.execPath, which inside a
 *                                       SEA is this executable, so they land here.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const sea = require('node:sea');

/**
 * linkcli-service caps this process's JS heap (LINKCLI_MAX_HEAP_MB) by putting
 * --max-old-space-size in NODE_OPTIONS, and saves what NODE_OPTIONS was before
 * in LINKCLI_CHILD_NODE_OPTIONS. V8 has read the flag by now, so put the old
 * value back before anything is spawned: the Claude CLI, plugins, MCP servers
 * and helper scripts (which run through this same executable) must not inherit
 * the server's cap.
 */
function restoreChildNodeOptions() {
  if (!Object.prototype.hasOwnProperty.call(process.env, 'LINKCLI_CHILD_NODE_OPTIONS')) {
    return;
  }
  const original = process.env.LINKCLI_CHILD_NODE_OPTIONS;
  if (original) {
    process.env.NODE_OPTIONS = original;
  } else {
    delete process.env.NODE_OPTIONS;
  }
  delete process.env.LINKCLI_CHILD_NODE_OPTIONS;
}
restoreChildNodeOptions();

const BUILD_HASH = '__BUILD_HASH__';
const APP_ENTRY = 'dist-server/server/modules/cli/cli.js';
const IMPORT_SHIM = 'sea-import-shim.cjs';

/**
 * The per-user data folder: ~/.linkcli. The first run of a build that uses it
 * copies the newest old folder (~/.vlink, else ~/.cloudcli) across (all but the unpack cache) and leaves the
 * original alone; the server's load-env does the same for runs from source.
 * If the copy fails, the old folder stays in use rather than starting empty.
 */
function getDataDir() {
  if (process.env.LINKCLI_DATA_DIR) {
    return path.resolve(process.env.LINKCLI_DATA_DIR);
  }
  const target = path.join(os.homedir(), '.linkcli');
  const legacy = ['.vlink', '.cloudcli']
    .map((name) => path.join(os.homedir(), name))
    .find((candidate) => fs.existsSync(candidate));
  if (fs.existsSync(target) || !legacy) {
    return target;
  }
  const staging = `${target}.copying-${process.pid}`;
  try {
    fs.cpSync(legacy, staging, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: (source) => {
        if (path.dirname(source) === legacy && (path.basename(source) === 'runtime' || path.basename(source) === 'server')) {
          return false;
        }
        const stats = fs.lstatSync(source);
        return stats.isDirectory() || stats.isFile() || stats.isSymbolicLink();
      },
    });
    fs.chmodSync(staging, fs.statSync(legacy).mode & 0o777);
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (!fs.existsSync(target)) throw error;
      return target;
    }
    console.log(`[INFO] Copied ${legacy} to ${target}; the old folder is left as it was.`);
    return target;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    console.log(`[WARN] Could not copy ${legacy} to ${target} (${error && error.message}); still using ${legacy}.`);
    return legacy;
  }
}

const DATA_DIR = getDataDir();
process.env.LINKCLI_DATA_DIR = DATA_DIR;

function getRuntimeRoot() {
  if (process.env.CLOUDCLI_RUNTIME_DIR) {
    return path.resolve(process.env.CLOUDCLI_RUNTIME_DIR);
  }
  return path.join(DATA_DIR, 'runtime');
}

function readOctal(buffer, offset, length) {
  const text = buffer.toString('latin1', offset, offset + length).replace(/\0.*$/s, '').trim();
  return text ? parseInt(text, 8) : 0;
}

function readString(buffer, offset, length) {
  return buffer.toString('utf8', offset, offset + length).replace(/\0.*$/s, '');
}

/** Unpacks a ustar archive (regular files, directories and symlinks only). */
function extractTar(archive, targetDir) {
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const entryPath = prefix ? `${prefix}/${name}` : name;
    const mode = readOctal(header, 100, 8);
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const linkName = readString(header, 157, 100);
    const dataStart = offset + 512;
    offset = dataStart + Math.ceil(size / 512) * 512;

    const destination = path.resolve(targetDir, entryPath);
    if (destination !== targetDir && !destination.startsWith(targetDir + path.sep)) {
      throw new Error(`Refusing to unpack outside the runtime directory: ${entryPath}`);
    }

    if (type === '5') {
      fs.mkdirSync(destination, { recursive: true });
    } else if (type === '0' || type === '7') {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, archive.subarray(dataStart, dataStart + size), { mode: mode & 0o777 || 0o644 });
    } else if (type === '2') {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.symlinkSync(linkName, destination);
    } else {
      throw new Error(`Unsupported entry type "${type}" in embedded archive: ${entryPath}`);
    }
  }
}

/** Returns the unpacked application directory, unpacking it on first use. */
function ensureAppDir() {
  const runtimeRoot = getRuntimeRoot();
  const appDir = path.join(runtimeRoot, BUILD_HASH);
  if (fs.existsSync(path.join(appDir, APP_ENTRY))) {
    return appDir;
  }

  fs.mkdirSync(runtimeRoot, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(runtimeRoot, `.${BUILD_HASH}-`));
  try {
    const archive = zlib.gunzipSync(Buffer.from(sea.getRawAsset('app.tar.gz')));
    extractTar(archive, stagingDir);
    fs.writeFileSync(path.join(stagingDir, IMPORT_SHIM), 'module.exports = (url) => import(url);\n');
    try {
      fs.renameSync(stagingDir, appDir);
    } catch (error) {
      // Another process won the race and already unpacked the same build.
      if (!fs.existsSync(path.join(appDir, APP_ENTRY))) {
        throw error;
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  removeStaleBuilds(runtimeRoot);
  return appDir;
}

/** Drops runtimes unpacked by older builds; they are only caches of their executable. */
function removeStaleBuilds(runtimeRoot) {
  for (const entry of fs.readdirSync(runtimeRoot)) {
    if (entry === BUILD_HASH || entry.startsWith('.')) {
      continue;
    }
    try {
      fs.rmSync(path.join(runtimeRoot, entry), { recursive: true, force: true });
    } catch {
      // A still-running older executable may hold files open; leave it.
    }
  }
}

function main() {
  const appDir = ensureAppDir();
  const userArgs = process.argv.slice(2);
  const firstArg = userArgs[0];

  let scriptPath = path.join(appDir, APP_ENTRY);
  let scriptArgs = userArgs;
  if (firstArg && /\.[cm]?js$/.test(firstArg) && fs.existsSync(firstArg)) {
    scriptPath = path.resolve(firstArg);
    scriptArgs = userArgs.slice(1);
  }

  // The unpacked app dir is a cache replaced on every upgrade, so settings live
  // in ~/.linkcli/.env instead of next to the app.
  if (!process.env.CLOUDCLI_ENV_FILE) {
    process.env.CLOUDCLI_ENV_FILE = path.join(DATA_DIR, '.env');
  }

  // Make the script see a normal `node <script> ...args` command line.
  process.argv = [process.execPath, scriptPath, ...scriptArgs];

  // SEA main scripts cannot import() from disk themselves; a CommonJS shim
  // loaded through a real on-disk require can.
  const shimPath = path.join(appDir, IMPORT_SHIM);
  const importFromDisk = createRequire(shimPath)(shimPath);
  importFromDisk(pathToFileURL(scriptPath).href).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

main();
