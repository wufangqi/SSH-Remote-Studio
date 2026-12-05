'use strict';

// Build the `srs` agent CLI and stage it where Tauri's `bundle > externalBin`
// expects it: `src-tauri/binaries/srs-<target-triple>[.exe]`.
//
// The sidecar is the same binary an installed user gets on PATH inside the
// app's local terminal, so it must be a release build produced by the same
// target triple the app is bundled for.
//
// Usage:
//   node scripts/build-agent-cli.cjs [--target <triple>] [--cargo <path>] [--toolchain <name>]
//
//   --target     Target triple to build. Windows defaults to
//                x86_64-pc-windows-msvc (the only Windows bundle this project
//                ships); macOS/Linux default to the host triple reported by
//                `rustc -vV`.
//   --cargo      cargo executable to run (default: $CARGO or `cargo`).
//   --toolchain  Rustup toolchain name. Inferred when --cargo points inside
//                `toolchains/<name>/bin/`, exactly like build.cjs pins one.
//
// Output is written to `src-tauri/binaries/` (gitignored). Any previously
// staged `srs*` file is removed on every run so a stale sidecar can never be
// bundled by accident.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, 'src-tauri', 'Cargo.toml');
const binariesDir = path.join(root, 'src-tauri', 'binaries');
const isWindows = process.platform === 'win32';
const exeName = isWindows ? 'srs.exe' : 'srs';

function fail(message) {
  process.stderr.write(`build-agent-cli: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { target: null, cargo: null, toolchain: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'usage: node scripts/build-agent-cli.cjs [--target <triple>] [--cargo <path>] [--toolchain <name>]\n',
      );
      process.exit(0);
    }
    const [flag, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, null];
    const key = { '--target': 'target', '--cargo': 'cargo', '--toolchain': 'toolchain' }[flag];
    if (!key) fail(`unknown argument: ${arg}`);
    const value = inlineValue ?? argv[(index += 1)];
    if (!value) fail(`${flag} requires a value`);
    options[key] = value;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

// A toolchain cargo is a real compiler, not a rustup shim: it needs the
// matching toolchain so `rustc` resolves to the same channel/target.
function inferToolchain(cargo) {
  if (!cargo) return null;
  const normalized = path.normalize(cargo).split(path.sep).join('/');
  const match = normalized.match(/\/toolchains\/([^/]+)\/bin\/cargo(?:\.exe)?$/i);
  return match ? match[1] : null;
}

function siblingRustc(cargo) {
  if (!cargo || !path.isAbsolute(cargo)) return null;
  const candidate = path.join(path.dirname(cargo), isWindows ? 'rustc.exe' : 'rustc');
  return fs.existsSync(candidate) ? candidate : null;
}

const cargo = options.cargo || process.env.CARGO || 'cargo';
const toolchain = options.toolchain || inferToolchain(cargo);
const env = { ...process.env };
if (toolchain) env.RUSTUP_TOOLCHAIN = toolchain;

function hostTriple() {
  const rustc = siblingRustc(cargo) || process.env.RUSTC || 'rustc';
  const probe = spawnSync(rustc, ['-vV'], { encoding: 'utf8', env });
  if (probe.error) fail(`cannot run ${rustc} -vV: ${probe.error.message}`);
  if (probe.status !== 0) fail(`${rustc} -vV failed: ${probe.stderr || probe.stdout}`);
  const host = /^host:\s*(\S+)$/m.exec(probe.stdout || '')?.[1];
  if (!host) fail(`no host line in ${rustc} -vV output`);
  return host;
}

if (!fs.existsSync(manifestPath)) {
  fail(`Cargo manifest not found: ${manifestPath}`);
}

// Windows bundles are always x64 MSVC in this project: the toolchain, the NSIS
// target and the sidecar must agree even when the default rustc is a GNU host
// build (it cannot link the WebView2 stack anyway).
const triple = options.target || (isWindows ? 'x86_64-pc-windows-msvc' : hostTriple());
const useTargetDir = Boolean(options.target) || isWindows;

const args = ['build', '--manifest-path', manifestPath, '--bin', 'srs', '--release'];
if (useTargetDir) args.push('--target', triple);

process.stdout.write(`build-agent-cli: ${cargo} ${args.join(' ')}\n`);
// The `srs` bin lives in the app crate, so this build runs the app build
// script too. Tell it the sidecar it is waiting for is exactly what this
// process produces; `src-tauri/build.rs` drops the requirement in that case.
const build = spawnSync(cargo, args, {
  cwd: root,
  env: { ...env, SRS_AGENT_CLI_BUILD: '1' },
  stdio: 'inherit',
});
if (build.error) fail(`cannot run ${cargo}: ${build.error.message}`);
if (build.status !== 0) fail(`cargo build failed with exit code ${build.status}`);

const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(root, process.env.CARGO_TARGET_DIR)
  : path.join(root, 'src-tauri', 'target');
const artifact = useTargetDir
  ? path.join(targetDir, triple, 'release', exeName)
  : path.join(targetDir, 'release', exeName);
if (!fs.existsSync(artifact)) fail(`built CLI not found: ${artifact}`);

fs.mkdirSync(binariesDir, { recursive: true });
for (const entry of fs.readdirSync(binariesDir)) {
  if (entry === 'srs' || entry.startsWith('srs-')) fs.rmSync(path.join(binariesDir, entry), { force: true });
}
const staged = path.join(binariesDir, `srs-${triple}${isWindows ? '.exe' : ''}`);
fs.copyFileSync(artifact, staged);
if (!isWindows) fs.chmodSync(staged, 0o755);
process.stdout.write(
  `build-agent-cli: staged ${path.relative(root, staged)} (${fs.statSync(staged).size} bytes)\n`,
);