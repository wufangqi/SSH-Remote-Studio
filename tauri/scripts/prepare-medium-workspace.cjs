'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sourceRoot = path.resolve(__dirname, '..');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-tauri-medium-'));
const stagedTauri = path.join(workspace, 'tauri');
const excluded = new Set(['node_modules', 'target', 'logs', 'evidence', 'dist']);

// Cargo target dirs staged elsewhere for Low-integrity builds (target-low-*)
// are build output too; copying them makes the staging unusable.
function isExcluded(entry) {
  const name = path.basename(entry);
  return excluded.has(name) || name.startsWith('target-');
}

function copyDirectory(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    filter: (entry) => !isExcluded(entry)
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

// The Tauri app is self-contained: fixtures live in tauri/test and every npm
// dependency comes from tauri/node_modules. No root package.json or root
// dependency tree is copied into the staging workspace.
copyDirectory(sourceRoot, stagedTauri);

const tauriNodeModules = path.join(sourceRoot, 'node_modules');
linkDirectory(tauriNodeModules, path.join(stagedTauri, 'node_modules'));

const metadata = {
  createdAt: new Date().toISOString(),
  workspace,
  sourceRoot,
  tauriNodeModules,
  purpose: 'Clean Medium Integrity staging workspace for the Tauri app only; no dependencies are installed or upgraded.',
};
fs.writeFileSync(path.join(workspace, 'workspace.json'), `${JSON.stringify(metadata, null, 2)}\n`);
process.stdout.write(`${workspace}\n`);