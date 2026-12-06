#!/usr/bin/env node
/**
 * Builds a single CloudCLI executable for the current platform (Node SEA).
 *
 *   npm run build            # client + server builds must exist first
 *   npm run build:sea        # -> release/sea/cloudcli-<platform>-<arch>
 *
 * The executable embeds the Node runtime that runs this script, plus a gzipped
 * archive of the application: package.json, dist/, public/, the compiled server
 * and only the node_modules files the server actually loads (traced with nft).
 * Provider CLIs (Claude Code, Codex, OpenCode) are NOT bundled: install them on
 * the target machine, as with the npm package.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nodeFileTrace } from '@vercel/nft';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TARGET = `${process.platform}-${process.arch}`;
const OUT_DIR = path.join(ROOT, 'release', 'sea');
const WORK_DIR = path.join(ROOT, 'build', 'sea');
const STAGE_DIR = path.join(WORK_DIR, 'app');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

if (process.platform !== 'linux') {
  throw new Error('build:sea currently supports Linux only.');
}

/** Packages the server can load but that the single executable leaves out. */
const EXCLUDED_PACKAGES = [
  // Huge per-platform provider binaries; users install the CLIs themselves.
  /^node_modules\/@anthropic-ai\/claude-agent-sdk-[^/]+\//,
  /^node_modules\/@openai\/codex-(linux|darwin|win32)[^/]*\//,
  /^node_modules\/opencode-[^/]+\//,
  // Only reached from tests.
  /^node_modules\/tsx\//,
];

/** Runtime files the tracer cannot see (loaded by computed paths). */
const EXTRA_FILES = [
  'package.json',
  `node_modules/node-pty/prebuilds/${TARGET}`,
  'node_modules/@vscode/ripgrep/bin',
];

const SKIPPED_FILE = /(\.map|\.d\.ts|\.d\.mts|\.d\.cts|\.md)$/;

function assertExists(relativePath, hint) {
  if (!fs.existsSync(path.join(ROOT, relativePath))) {
    throw new Error(`Missing ${relativePath}. ${hint}`);
  }
}

function listServerEntries() {
  const serverDir = path.join(ROOT, 'dist-server');
  return fs
    .readdirSync(serverDir, { recursive: true })
    .filter((file) => file.endsWith('.js') && !file.split(path.sep).includes('tests'))
    .map((file) => path.join(serverDir, file));
}

function copyIntoStage(relativePath) {
  const source = path.join(ROOT, relativePath);
  const destination = path.join(STAGE_DIR, relativePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, dereference: true });
}

function glibcFloor(file) {
  try {
    const symbols = execFileSync('objdump', ['-T', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const versions = [...new Set(symbols.match(/GLIBC_[0-9.]+/g) || [])];
    return versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() || 'none';
  } catch {
    return 'unknown';
  }
}

async function main() {
  assertExists('dist/index.html', 'Run `npm run build` first.');
  assertExists('dist-server/server/modules/cli/cli.js', 'Run `npm run build` first.');
  assertExists('node_modules/@vscode/ripgrep/bin/rg', 'Run `node node_modules/@vscode/ripgrep/lib/postinstall.js`.');
  assertExists(`node_modules/node-pty/prebuilds/${TARGET}`, `node-pty ships no prebuild for ${TARGET}.`);

  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  console.log('Tracing server runtime files...');
  const { fileList } = await nodeFileTrace(listServerEntries(), { base: ROOT, processCwd: ROOT });
  const traced = [...fileList].filter(
    (file) => !SKIPPED_FILE.test(file) && !EXCLUDED_PACKAGES.some((pattern) => pattern.test(file)),
  );

  for (const file of traced) {
    copyIntoStage(file);
  }
  for (const file of ['dist', 'public', ...EXTRA_FILES]) {
    copyIntoStage(file);
  }

  // Ship a better-sqlite3 binary from the official prebuilds rather than a
  // locally compiled one, so the executable runs on more distributions.
  const sqliteDir = path.join(STAGE_DIR, 'node_modules', 'better-sqlite3');
  fs.cpSync(path.join(ROOT, 'node_modules', 'better-sqlite3', 'package.json'), path.join(sqliteDir, 'package.json'));
  fs.rmSync(path.join(sqliteDir, 'build'), { recursive: true, force: true });
  execFileSync(
    path.join(ROOT, 'node_modules', '.bin', 'prebuild-install'),
    ['--runtime', 'node', '--target', process.versions.node, '--arch', process.arch, '--platform', process.platform],
    { cwd: sqliteDir, stdio: 'inherit' },
  );

  const nativeFiles = execFileSync('find', [STAGE_DIR, '-name', '*.node', '-o', '-name', 'rg', '-type', 'f'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  console.log('Native files (minimum glibc):');
  for (const file of nativeFiles) {
    console.log(`  ${glibcFloor(file).padEnd(12)} ${path.relative(STAGE_DIR, file)}`);
  }
  console.log(`  ${glibcFloor(process.execPath).padEnd(12)} node ${process.version}`);

  console.log('Packing application archive...');
  const archivePath = path.join(WORK_DIR, 'app.tar.gz');
  execFileSync('tar', ['--format=ustar', '--owner=0', '--group=0', '--sort=name', '-czf', archivePath, '-C', STAGE_DIR, '.']);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex').slice(0, 16);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

  const bootstrapPath = path.join(WORK_DIR, 'bootstrap.cjs');
  const bootstrap = fs.readFileSync(path.join(ROOT, 'scripts', 'sea', 'bootstrap.cjs'), 'utf8');
  fs.writeFileSync(bootstrapPath, bootstrap.replace('__BUILD_HASH__', `${version}-${hash}`));

  const blobPath = path.join(WORK_DIR, 'sea-prep.blob');
  const seaConfigPath = path.join(WORK_DIR, 'sea-config.json');
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify({
      main: bootstrapPath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
      assets: { 'app.tar.gz': archivePath },
    }),
  );
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outputPath = path.join(OUT_DIR, `cloudcli-${TARGET}`);
  fs.copyFileSync(process.execPath, outputPath);
  fs.chmodSync(outputPath, 0o755);
  execFileSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js'),
      outputPath,
      'NODE_SEA_BLOB',
      blobPath,
      '--sentinel-fuse',
      SEA_FUSE,
    ],
    { stdio: 'pipe' },
  );

  const sizeMb = (fs.statSync(outputPath).size / 1024 / 1024).toFixed(1);
  console.log(`Built ${path.relative(ROOT, outputPath)} (${sizeMb} MB, ${traced.length} traced files, build ${version}-${hash})`);
}

await main();
