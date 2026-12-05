'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const config = JSON.parse(
  fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'),
);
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
  paths: [root],
});
const cargo = process.env.CARGO || 'cargo';
// `bundle > externalBin` puts `srs` next to the main binary inside the .app, so
// the sidecar has to exist before `tauri build` resolves the bundle config.
run(process.execPath, [
  path.join(root, 'scripts', 'build-agent-cli.cjs'),
  '--cargo',
  cargo,
]);
run(
  process.execPath,
  [
    cli,
    'build',
    '--runner',
    cargo,
    '--config',
    'tauri.macos.conf.json',
    '--bundles',
    'app,dmg',
    // CI has no Apple certificate, so packages are deliberately unsigned.
    '--no-sign',
    '--ci',
  ],
  { cwd: path.join(root, 'src-tauri'), env: process.env },
);

// `app` is a directory. Zip it with ditto so the release carries a single
// file per artifact and its SHA-256 is meaningful.
const appDir = path.join(targetDir, 'bundle', 'macos');
const apps = fs.existsSync(appDir)
  ? fs.readdirSync(appDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
  : [];
if (apps.length !== 1) {
  throw new Error(`expected exactly one .app bundle in ${appDir}, found ${apps.length}`);
}
const app = path.join(appDir, apps[0].name);
// Tauri copies external binaries to Contents/MacOS alongside the main binary;
// the local terminal joins that PATH only when `srs` is really there.
const sidecar = path.join(app, 'Contents', 'MacOS', 'srs');
if (!fs.existsSync(sidecar)) throw new Error(`agent CLI sidecar not found in .app: ${sidecar}`);
const zip = path.join(appDir, `${config.productName}_${config.version}_${process.arch}.app.zip`);
run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);

const artifacts = [
  ...filesIn(path.join(targetDir, 'bundle', 'dmg'), '.dmg'),
  zip,
];
for (const artifact of artifacts) {
  process.stdout.write(`${sha256(artifact)}  ${path.relative(root, artifact)}\n`);
}
process.stdout.write(`Sidecar: ${path.relative(root, sidecar)} (${sha256(sidecar)})\n`);
