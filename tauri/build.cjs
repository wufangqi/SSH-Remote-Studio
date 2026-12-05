'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = __dirname;

// Windows keeps its Medium Integrity / NSIS verification pipeline. Other
// platforms use their native Tauri bundles (dmg on macOS, AppImage/deb/rpm on
// Linux) through the matching script.
if (process.platform !== 'win32') {
  const script = process.platform === 'darwin' ? 'build-mac.cjs' : 'build-linux.cjs';
  const delegated = spawnSync(process.execPath, [path.join(root, script)], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  if (delegated.error) throw delegated.error;
  process.exit(delegated.status === null ? 1 : delegated.status);
}

const configPath = path.join(root, 'src-tauri', 'tauri.conf.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const cargoManifest = fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
const packageName = cargoManifest.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
if (!packageName) throw new Error('Cargo package name not found');
// Tauri renames cargo's output binary to mainBinaryName during `tauri build`,
// so bundle payloads and the canonical EXE must use the same file name.
const binaryName = config.mainBinaryName ?? packageName;
const target = 'x86_64-pc-windows-msvc';
const toolchain = `stable-${target}`;
const releaseDir = path.join(root, 'src-tauri', 'target', target, 'release');

const contractCheck = spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-contract.cjs'), '--check'], {
  cwd: root,
  stdio: 'inherit',
});
if (contractCheck.error) throw contractCheck.error;
if (contractCheck.status !== 0) process.exit(contractCheck.status || 1);

fs.mkdirSync(releaseDir, { recursive: true });

function ensureMediumIntegrity(file, inherit = false) {
  const inspection = spawnSync('icacls.exe', [file], { encoding: 'utf8' });
  if (inspection.error) throw inspection.error;
  if (inspection.status !== 0) throw new Error(`icacls inspection failed for ${file}: ${inspection.stdout || inspection.stderr}`);
  const output = inspection.stdout || '';
  const medium = !/Mandatory Label\\/i.test(output)
    || /Mandatory Label\\Medium Mandatory Level|S-1-16-8192/i.test(output);
  if (medium) return;
  const result = spawnSync('icacls.exe', [file, '/setintegritylevel', inherit ? '(CI)M' : 'M'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Output inherited Low Integrity; use a clean Medium workspace. icacls exited ${result.status}: ${result.stdout || result.stderr}`);
  }
}

ensureMediumIntegrity(releaseDir, true);

const cargo = path.join(process.env.USERPROFILE, '.rustup', 'toolchains', toolchain, 'bin', 'cargo.exe');
const cli = require.resolve('@tauri-apps/cli/tauri.js', {
  paths: [root],
});
// Tauri builds every bin target and bundles `srs`, `srs-mcp` and `srsd` next to
// the app binary, so the payload check below is the source of truth for all of
// them.
fs.rmSync(path.join(releaseDir, 'smoke.exe'), { force: true });
const result = spawnSync(process.execPath, [cli, 'build', '--target', target, '--runner', cargo, '--bundles', 'nsis', '--ci'], {
  cwd: path.join(root, 'src-tauri'),
  env: { ...process.env, RUSTUP_TOOLCHAIN: toolchain },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);

const canonical = path.join(releaseDir, `${binaryName}.exe`);
const installer = path.join(releaseDir, 'bundle', 'nsis', `${config.productName}_${config.version}_x64-setup.exe`);
const sevenZip = path.join(root, 'scripts', 'vendor', '7z-x64.exe');
if (!fs.existsSync(canonical)) throw new Error(`Canonical EXE not found: ${canonical}`);
if (!fs.existsSync(installer)) throw new Error(`NSIS installer not found: ${installer}`);
if (!fs.existsSync(sevenZip)) throw new Error(`NSIS payload verification requires 7z: ${sevenZip}`);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-tauri-payload-'));
try {
  const extracted = spawnSync(sevenZip, ['x', '-y', `-o${temp}`, installer], { encoding: 'utf8' });
  if (extracted.error) throw extracted.error;
  if (extracted.status !== 0) throw new Error(extracted.stdout + extracted.stderr);
  const payload = path.join(temp, `${binaryName}.exe`);
  if (!fs.existsSync(payload)) throw new Error(`NSIS payload EXE not found: ${payload}`);
  // Tauri bundles every bin target, so `srs` must be in the payload. Its PE
  // metadata is rewritten by the bundler, so verify that it exists and actually
  // executes instead of comparing bytes.
  const payloadSidecar = path.join(temp, 'srs.exe');
  if (!fs.existsSync(payloadSidecar)) throw new Error(`NSIS payload sidecar not found: ${payloadSidecar}`);
  if (fs.statSync(payloadSidecar).size === 0) throw new Error('NSIS payload srs.exe is empty');
  const sidecarProbe = spawnSync(payloadSidecar, ['--help'], { encoding: 'utf8' });
  if (sidecarProbe.error) throw sidecarProbe.error;
  if (sidecarProbe.status !== 0) {
    throw new Error(`NSIS payload srs.exe --help failed: ${sidecarProbe.stdout || sidecarProbe.stderr}`);
  }
  if (!(sidecarProbe.stdout || '').includes('srs')) {
    throw new Error('NSIS payload srs.exe does not look like the agent CLI');
  }
  // The MCP server is the second bundled sidecar (M1a). Its PE metadata is
  // rewritten too, so probe the binary instead of comparing bytes.
  const mcpSidecar = path.join(temp, 'srs-mcp.exe');
  if (!fs.existsSync(mcpSidecar)) throw new Error(`NSIS payload MCP sidecar not found: ${mcpSidecar}`);
  if (fs.statSync(mcpSidecar).size === 0) throw new Error('NSIS payload srs-mcp.exe is empty');
  const mcpProbe = spawnSync(mcpSidecar, ['--version'], { encoding: 'utf8' });
  if (mcpProbe.error) throw mcpProbe.error;
  if (mcpProbe.status !== 0) {
    throw new Error(`NSIS payload srs-mcp.exe --version failed: ${mcpProbe.stdout || mcpProbe.stderr}`);
  }
  if (!(mcpProbe.stdout || '').includes('srs-mcp')) {
    throw new Error('NSIS payload srs-mcp.exe does not look like the MCP server');
  }
  // The headless bridge host is the third bundled sidecar (M1b). It has to be
  // present and runnable: `srsd` is what keeps tasks alive after the UI exits.
  const daemonSidecar = path.join(temp, 'srsd.exe');
  if (!fs.existsSync(daemonSidecar)) throw new Error(`NSIS payload daemon sidecar not found: ${daemonSidecar}`);
  if (fs.statSync(daemonSidecar).size === 0) throw new Error('NSIS payload srsd.exe is empty');
  const daemonProbe = spawnSync(daemonSidecar, ['--version'], { encoding: 'utf8' });
  if (daemonProbe.error) throw daemonProbe.error;
  if (daemonProbe.status !== 0) {
    throw new Error(`NSIS payload srsd.exe --version failed: ${daemonProbe.stdout || daemonProbe.stderr}`);
  }
  if (!(daemonProbe.stdout || '').includes('srsd')) {
    throw new Error('NSIS payload srsd.exe does not look like the headless bridge host');
  }
  const payloadSidecarBytes = fs.readFileSync(payloadSidecar);
  const payloadMcpBytes = fs.readFileSync(mcpSidecar);
  const payloadDaemonBytes = fs.readFileSync(daemonSidecar);
  const canonicalBytes = fs.readFileSync(canonical);
  const payloadBytes = fs.readFileSync(payload);
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  if (!canonicalBytes.equals(payloadBytes)) fs.copyFileSync(payload, canonical);
  const finalBytes = fs.readFileSync(canonical);
  if (!finalBytes.equals(fs.readFileSync(payload))) throw new Error('Canonical EXE still differs from NSIS payload');
  ensureMediumIntegrity(canonical);
  ensureMediumIntegrity(installer);
  process.stdout.write(`Canonical EXE equals NSIS payload: ${sha256(finalBytes)}\n`);
  process.stdout.write(`Sidecar srs.exe in NSIS payload: ${sha256(payloadSidecarBytes)}\n`);
  process.stdout.write(`Sidecar srs-mcp.exe in NSIS payload: ${sha256(payloadMcpBytes)}\n`);
  process.stdout.write(`Sidecar srsd.exe in NSIS payload: ${sha256(payloadDaemonBytes)}\n`);
  process.stdout.write(`Installer: ${installer}\n`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
