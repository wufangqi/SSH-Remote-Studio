'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const repoRoot = path.resolve(root, '..');
const targetDir = path.join(root, 'src-tauri', 'target', 'release');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function filesIn(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

run(process.execPath, [path.join(root, 'scripts', 'sync-contract.cjs'), '--check']);

const cli = require.resolve('@tauri-apps/cli/tauri.js', {
  paths: [root, path.join(repoRoot, 'release-size-audit', 'tauri-poc')],
});
const cargo = process.env.CARGO || 'cargo';
run(
  process.execPath,
  [cli, 'build', '--runner', cargo, '--config', 'tauri.linux.conf.json', '--bundles', 'appimage,deb,rpm', '--ci'],
  { cwd: path.join(root, 'src-tauri'), env: process.env },
);

const artifacts = [
  ...filesIn(path.join(targetDir, 'bundle', 'appimage'), '.AppImage'),
  ...filesIn(path.join(targetDir, 'bundle', 'deb'), '.deb'),
  ...filesIn(path.join(targetDir, 'bundle', 'rpm'), '.rpm'),
];
if (artifacts.length === 0) {
  throw new Error(`no Linux bundles were produced under ${path.join(targetDir, 'bundle')}`);
}
for (const artifact of artifacts) {
  process.stdout.write(`${sha256(artifact)}  ${path.relative(root, artifact)}\n`);
}