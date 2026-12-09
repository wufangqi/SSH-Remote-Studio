'use strict';
// HarmonyOS build entry point.
//
// This does not install the SDK or signing material. It fails early with the
// exact missing prerequisite instead of letting cargo-mobile2 emit an opaque
// environment error. Real-device acceptance still requires a HarmonyOS PC.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const stage = path.resolve(process.env.SRS_OHOS_STAGE || path.join(root, '.ohos-stage'));
const debug = process.argv.includes('--debug');
const skipPrepare = process.argv.includes('--skip-prepare');

function fail(message, hint) {
  console.error(`\n[ohos] ${message}`);
  if (hint) console.error(`[ohos] ${hint}`);
  process.exit(2);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    ...options,
  });
}

// Node itself may live under a path with spaces ("C:\Program Files\nodejs").
// A shell would split that path, so re-invoke this interpreter directly.
function runNode(args, options = {}) {
  return run(process.execPath, args, { shell: false, ...options });
}

function ohosHome() {
  if (process.env.OHOS_HOME) return process.env.OHOS_HOME;
  if (process.env.DEV_ECO_STUDIO_INSTALL_PATH) {
    return path.join(process.env.DEV_ECO_STUDIO_INSTALL_PATH, 'sdk', 'default', 'openharmony');
  }
  return 'C:\\Program Files\\Huawei\\DevEco Studio\\sdk\\default\\openharmony';
}

if (!fs.existsSync(ohosHome())) {
  fail(
    `OpenHarmony SDK not found at ${ohosHome()}`,
    'Install DevEco Studio (or the OpenHarmony command line SDK) and set OHOS_HOME to .../sdk/default/openharmony.',
  );
}

const rustc = run('rustc', ['-vV']);
const hostLine = (rustc.stdout || '').split(/\r?\n/).find((line) => line.startsWith('host: '));
if (process.platform === 'win32' && hostLine && hostLine.includes('windows-gnu')) {
  fail(
    `The active Rust host is ${hostLine.slice(6)}. OHOS cross-builds need an MSVC host on Windows.`,
    'Open a "x64 Native Tools Command Prompt", set RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-msvc and re-run.',
  );
}

const installedTargets = run('rustup', ['target', 'list', '--installed']).stdout || '';
if (!installedTargets.includes('aarch64-unknown-linux-ohos')) {
  fail(
    'Rust target aarch64-unknown-linux-ohos is not installed for the active toolchain.',
    `Run: rustup target add aarch64-unknown-linux-ohos --toolchain ${process.env.RUSTUP_TOOLCHAIN || '<host>'}`,
  );
}

if (!fs.existsSync(path.join(ohosHome(), 'native', 'llvm'))) {
  fail(
    `OHOS native toolchain not found under ${ohosHome()}.`,
    'OHOS_HOME must point at the HarmonyOS SDK root that contains native/llvm and native/sysroot (usually .../sdk/default/openharmony).',
  );
}

const ohrs = run('ohrs', ['--version']);
if (ohrs.status !== 0) {
  fail('`ohrs` is not on PATH.', 'Install the OpenHarmony N-API helper: cargo install ohrs --locked');
}

const pins = JSON.parse(fs.readFileSync(path.join(root, 'ohos-pins.json'), 'utf8'));
const tauriCli = process.env.TAURI_CLI;
const cli = tauriCli
  ? run(tauriCli, ['--version'])
  : run('cargo', ['tauri', '--version']);
if (cli.status !== 0) {
  fail(
    'The OHOS-enabled Tauri CLI is not installed.',
    `Install it from the pinned revision: cargo install --git https://github.com/tauri-apps/tauri --branch ${pins.branch} --rev ${pins.tauri} --locked tauri-cli`,
  );
}

if (!skipPrepare) {
  const prepared = runNode([path.join(root, 'scripts', 'prepare-ohos-workspace.cjs')], {
    stdio: 'inherit',
  });
  if (prepared.status !== 0) fail('Preparing the OHOS staging tree failed.');
}

// ohrs reads OHOS_NDK_HOME; the Tauri CLI reads OHOS_HOME. Both point at the
// SDK root that owns native/llvm and native/sysroot.
//
// cargo-mobile2 shells out to `ohpm` and `hvigorw.bat` by bare name on
// Windows, and plain `ohpm` cannot be spawned without an .exe/.bat match, so
// expose the command-line-tools bin directories on PATH and point
// DEV_ECO_STUDIO_INSTALL_PATH at a tiny shim when DevEco Studio is absent.
function commandLineTools() {
  if (process.env.OHOS_CMDLINE_TOOLS) return process.env.OHOS_CMDLINE_TOOLS;
  const candidate = path.resolve(ohosHome(), '..', '..', '..');
  const marker = process.platform === 'win32'
    ? path.join(candidate, 'ohpm', 'bin', 'ohpm.bat')
    : path.join(candidate, 'ohpm', 'bin', 'ohpm');
  return fs.existsSync(marker) ? candidate : null;
}

function ohpmShim(tools) {
  const shim = path.join(stage, '.ohos-cli-shim');
  const bin = path.join(shim, 'tools', 'ohpm', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const real = path.join(tools, 'ohpm', 'bin', 'ohpm.bat');
  fs.writeFileSync(path.join(bin, 'ohpm.bat'), `@echo off\r\ncall "${real}" %*\r\n`);
  return shim;
}

function buildEnv() {
  const env = { ...process.env };
  env.OHOS_NDK_HOME = env.OHOS_NDK_HOME || ohosHome();
  const tools = commandLineTools();
  if (tools) {
    const extra = [path.join(tools, 'bin'), path.join(tools, 'ohpm', 'bin')]
      .filter((dir) => fs.existsSync(dir));
    env.PATH = [...extra, env.PATH || ''].join(path.delimiter);
    if (process.platform === 'win32') {
      const deveco = env.DEV_ECO_STUDIO_INSTALL_PATH
        || 'C:\\Program Files\\Huawei\\DevEco Studio';
      if (!fs.existsSync(path.join(deveco, 'tools', 'ohpm', 'bin', 'ohpm.bat'))) {
        env.DEV_ECO_STUDIO_INSTALL_PATH = ohpmShim(tools);
      }
    }
  }
  return env;
}

function runTauri(args) {
  return tauriCli
    ? spawnSync(tauriCli, args, { cwd: stage, stdio: 'inherit', env: buildEnv() })
    : spawnSync('cargo', ['tauri', ...args], { cwd: stage, stdio: 'inherit', env: buildEnv() });
}

const generated = path.join(stage, 'src-tauri', 'gen', 'ohos');
if (!fs.existsSync(generated)) {
  const initialized = runTauri(['ohos', 'init', '--ci', '--skip-targets-install']);
  if (initialized.status !== 0) fail('Generating the DevEco project failed.');
}
const patched = runNode([path.join(root, 'scripts', 'patch-ohos-shell.cjs')], {
  stdio: 'inherit',
});
if (patched.status !== 0) fail('Patching the DevEco project failed.');

const args = ['ohos', 'build', '--target', 'aarch64'];
if (debug) args.push('--debug');
const built = runTauri(args);

if (built.status !== 0) {
  fail(`Tauri OHOS build failed with exit code ${built.status}.`);
}
// With no signingConfigs, hvigor still assembles the package but emits the
// unsigned HAP. Prefer a signed HAP when signing material is configured.
const outputDir = path.join(stage, 'src-tauri', 'gen', 'ohos', 'entry', 'build', 'default', 'outputs', 'default');
const hap = ['entry-default-signed.hap', 'entry-default-unsigned.hap']
  .map((name) => path.join(outputDir, name))
  .find((file) => fs.existsSync(file));
if (!hap) {
  fail(`Build finished but no HAP was produced in ${outputDir}`);
}
console.log(`\n[ohos] HAP: ${hap}`);