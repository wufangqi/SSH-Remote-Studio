'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sourceRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(sourceRoot, '..');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-tauri-medium-'));
const stagedTauri = path.join(workspace, 'tauri');
const excluded = new Set(['node_modules', 'target', 'logs', 'evidence', 'dist']);

function copyDirectory(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    filter: (entry) => !excluded.has(path.basename(entry))
      && path.relative(sourceRoot, entry) !== path.join('src-tauri', 'gen', 'schemas'),
  });
}

function linkDirectory(target, destination) {
  if (!fs.existsSync(target)) throw new Error(`Dependency directory not found: ${target}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (process.platform === 'win32') {
    fs.symlinkSync(target, destination, 'junction');
  } else {
    // POSIX has no junction; a directory symlink keeps the staging workspace
    // free of a second copy of node_modules.
    fs.symlinkSync(target, destination, 'dir');
  }
}

copyDirectory(sourceRoot, stagedTauri);
fs.mkdirSync(path.join(workspace, 'test'), { recursive: true });
fs.copyFileSync(path.join(repoRoot, 'test', 'test-server.js'), path.join(workspace, 'test', 'test-server.js'));
fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(workspace, 'package.json'));

const rootNodeModules = path.join(repoRoot, 'node_modules');
const tauriNodeModules = fs.existsSync(path.join(sourceRoot, 'node_modules'))
  ? path.join(sourceRoot, 'node_modules')
  : path.join(repoRoot, 'release-size-audit', 'tauri-poc', 'node_modules');
linkDirectory(rootNodeModules, path.join(workspace, 'node_modules'));
linkDirectory(tauriNodeModules, path.join(stagedTauri, 'node_modules'));

const metadata = {
  createdAt: new Date().toISOString(),
  workspace,
  sourceRoot,
  repoRoot,
  rootNodeModules,
  tauriNodeModules,
  purpose: 'Clean Medium Integrity staging workspace; no dependencies are installed or upgraded.',
};
fs.writeFileSync(path.join(workspace, 'workspace.json'), `${JSON.stringify(metadata, null, 2)}\n`);
process.stdout.write(`${workspace}\n`);
