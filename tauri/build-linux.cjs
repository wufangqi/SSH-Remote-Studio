'use strict';

const fs = require('node:fs');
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

// Tauri bundles every bin target next to the main binary, i.e. usr/bin/srs and
// usr/bin/srs-mcp (the M1a MCP server). Both have to be in every payload.
const SIDECARS = ['srs', 'srs-mcp'];

function archiveListsSidecars(listing, artifact) {
  const entries = listing
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).pop() || '');
  for (const name of SIDECARS) {
    const suffix = `usr/bin/${name}`;
    const found = entries.some((entry) => entry === suffix || entry.endsWith(`/${suffix}`));
    if (!found) throw new Error(`${path.basename(artifact)} does not contain ${suffix}`);
  }
  process.stdout.write(
    `Sidecars ${SIDECARS.map((name) => `usr/bin/${name}`).join(', ')} present: ${path.relative(root, artifact)}\n`,
  );
}

// Prove a bundled sidecar is a working executable, not just a file entry.
function probeSidecar(binary, artifact, name) {
  if (!fs.existsSync(binary)) throw new Error(`${path.basename(artifact)} does not contain ${name}`);
  const probe = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) {
    throw new Error(`${name} --version failed in ${path.basename(artifact)}: ${probe.stdout || probe.stderr}`);
  }
  if (!(probe.stdout || '').includes(name)) {
    throw new Error(`${name} in ${path.basename(artifact)} does not identify itself`);
  }
}

// Extraction happens inside the build tree, not os.tmpdir(): some hosts mount
// /tmp noexec, and the sidecar probe has to execute what it extracted.
function verifyTempDir() {
  fs.mkdirSync(targetDir, { recursive: true });
  return fs.mkdtempSync(path.join(targetDir, 'sidecar-verify-'));
}

const verified = [];
if (debs.length > 0 && hasTool('dpkg-deb')) {
  for (const deb of debs) {
    const listing = spawnSync('dpkg-deb', ['-c', deb], { encoding: 'utf8' });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(`dpkg-deb -c failed for ${deb}: ${listing.stderr}`);
    archiveListsSidecars(listing.stdout || '', deb);
    const temp = verifyTempDir();
    try {
      const extracted = spawnSync('dpkg-deb', ['-x', deb, temp], { encoding: 'utf8' });
      if (extracted.error) throw extracted.error;
      if (extracted.status !== 0) {
        throw new Error(`dpkg-deb -x failed for ${deb}: ${extracted.stdout || extracted.stderr}`);
      }
      probeSidecar(path.join(temp, 'usr', 'bin', 'srs-mcp'), deb, 'srs-mcp');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    verified.push(`deb:${path.basename(deb)}`);
  }
}
if (appImages.length > 0) {
  for (const appImage of appImages) {
    const temp = verifyTempDir();
    try {
      // `unsquashfs` cannot read the squashfs payload embedded at a non-zero
      // offset in an AppImage; let the AppImage unpack itself instead.
      try {
        fs.chmodSync(appImage, 0o755);
      } catch {}
      const extract = spawnSync(appImage, ['--appimage-extract'], { cwd: temp, encoding: 'utf8' });
      if (extract.error) throw extract.error;
      if (extract.status !== 0) throw new Error(`AppImage extraction failed for ${appImage}: ${extract.stderr}`);
      for (const name of SIDECARS) {
        const sidecar = path.join(temp, 'squashfs-root', 'usr', 'bin', name);
        if (!fs.existsSync(sidecar)) throw new Error(`${path.basename(appImage)} does not contain usr/bin/${name}`);
      }
      probeSidecar(
        path.join(temp, 'squashfs-root', 'usr', 'bin', 'srs-mcp'),
        appImage,
        'srs-mcp',
      );
      process.stdout.write(
        `Sidecars ${SIDECARS.map((name) => `usr/bin/${name}`).join(', ')} present: ${path.relative(root, appImage)}\n`,
      );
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
    // rpm has no portable extraction helper on every build host; the payload
    // listing proves both sidecars are packaged (the deb/AppImage probes above
    // prove the same binaries execute).
    archiveListsSidecars(listing.stdout || '', rpm);
    verified.push(`rpm:${path.basename(rpm)}`);
  }
}
if (verified.length === 0) {
  throw new Error(
    'cannot verify the srs and srs-mcp sidecars in the Linux bundles: install dpkg-deb (deb) or the AppImage runtime',
  );
}

for (const artifact of artifacts) {
  process.stdout.write(`${sha256(artifact)}  ${path.relative(root, artifact)}\n`);
}