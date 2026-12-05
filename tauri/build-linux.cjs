'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = __dirname;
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
// `bundle > externalBin` installs `srs` into the same directory as the app
// binary (usr/bin inside the AppImage and the deb), so the sidecar has to exist
// before `tauri build` resolves the bundle config.
run(process.execPath, [
  path.join(root, 'scripts', 'build-agent-cli.cjs'),
  '--cargo',
  cargo,
]);
run(
  process.execPath,
  [cli, 'build', '--runner', cargo, '--config', 'tauri.linux.conf.json', '--bundles', 'appimage,deb,rpm', '--ci'],
  { cwd: path.join(root, 'src-tauri'), env: process.env },
);

const appImages = filesIn(path.join(targetDir, 'bundle', 'appimage'), '.AppImage');
const debs = filesIn(path.join(targetDir, 'bundle', 'deb'), '.deb');
const rpms = filesIn(path.join(targetDir, 'bundle', 'rpm'), '.rpm');
const artifacts = [
  ...appImages,
  ...debs,
  ...rpms,
];
if (artifacts.length === 0) {
  throw new Error(`no Linux bundles were produced under ${path.join(targetDir, 'bundle')}`);
}

function hasTool(command) {
  const probe = spawnSync(command, ['--version'], { stdio: 'ignore' });
  return !probe.error;
}

// Tauri lays external binaries out next to the main binary, i.e. usr/bin/srs.
function archiveListsSidecar(listing, artifact) {
  const found = listing
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).pop() || '')
    .some((entry) => /(^|\/)usr\/bin\/srs$/.test(entry));
  if (!found) throw new Error(`${path.basename(artifact)} does not contain usr/bin/srs`);
  process.stdout.write(`Sidecar usr/bin/srs present: ${path.relative(root, artifact)}\n`);
}

const verified = [];
if (debs.length > 0 && hasTool('dpkg-deb')) {
  for (const deb of debs) {
    const listing = spawnSync('dpkg-deb', ['-c', deb], { encoding: 'utf8' });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(`dpkg-deb -c failed for ${deb}: ${listing.stderr}`);
    archiveListsSidecar(listing.stdout || '', deb);
    verified.push(`deb:${path.basename(deb)}`);
  }
}
if (appImages.length > 0 && hasTool('unsquashfs')) {
  for (const appImage of appImages) {
    const listing = spawnSync('unsquashfs', ['-l', appImage], { encoding: 'utf8' });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(`unsquashfs -l failed for ${appImage}: ${listing.stderr}`);
    archiveListsSidecar(listing.stdout || '', appImage);
    verified.push(`appimage:${path.basename(appImage)}`);
  }
} else if (appImages.length > 0) {
  for (const appImage of appImages) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-appimage-'));
    try {
      const extract = spawnSync(appImage, ['--appimage-extract'], { cwd: temp, encoding: 'utf8' });
      if (extract.error) throw extract.error;
      if (extract.status !== 0) throw new Error(`AppImage extraction failed for ${appImage}: ${extract.stderr}`);
      const sidecar = path.join(temp, 'squashfs-root', 'usr', 'bin', 'srs');
      if (!fs.existsSync(sidecar)) throw new Error(`${path.basename(appImage)} does not contain usr/bin/srs`);
      process.stdout.write(`Sidecar usr/bin/srs present: ${path.relative(root, appImage)}\n`);
      verified.push(`appimage:${path.basename(appImage)}`);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}
if (rpms.length > 0 && hasTool('rpm')) {
  for (const rpm of rpms) {
    const listing = spawnSync('rpm', ['-qlp', rpm], { encoding: 'utf8' });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(`rpm -qlp failed for ${rpm}: ${listing.stderr}`);
    archiveListsSidecar(listing.stdout || '', rpm);
    verified.push(`rpm:${path.basename(rpm)}`);
  }
}
if (verified.length === 0) {
  throw new Error(
    'cannot verify the srs sidecar in the Linux bundles: install dpkg-deb (deb) or unsquashfs/AppImage runtime',
  );
}

for (const artifact of artifacts) {
  process.stdout.write(`${sha256(artifact)}  ${path.relative(root, artifact)}\n`);
}