'use strict';
// Stage a HarmonyOS build tree without touching the desktop manifest.
//
// The OHOS-enabled Tauri stack (feat/open-harmony) is based on an older
// tauri-utils that rejects `app > appDirectoriesOverride`, so the staged
// config drops that field. The Rust entry point resolves the HarmonyOS
// sandbox directory itself. The desktop workspace keeps tauri 2.12.x and the
// portable data directory unchanged.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pins = JSON.parse(fs.readFileSync(path.join(root, 'ohos-pins.json'), 'utf8'));
const stage = path.resolve(
  process.env.SRS_OHOS_STAGE || path.join(root, '.ohos-stage'));

const SKIP = new Set(['target', 'target-low-20261203', 'node_modules', '.ohos-stage']);

function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith('target-')) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
}

if (fs.existsSync(stage)) {
  // Delete-first can leave a half-removed tree when Windows holds a handle
  // (DevEco Studio or a leftover hvigor daemon). Rename first so a busy tree
  // stays intact and the failure is actionable instead of destructive.
  const aside = `${stage}-old-${Date.now()}`;
  try {
    fs.renameSync(stage, aside);
  } catch (error) {
    console.error(`[ohos] Cannot replace the busy staging tree ${stage}: ${error.message}`);
    console.error('[ohos] Close DevEco Studio / stop hvigor daemons, or set SRS_OHOS_STAGE to a fresh path, then re-run.');
    process.exit(2);
  }
  try {
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    console.warn(`[ohos] Old staging tree left at ${aside}; remove it manually.`);
  }
}
fs.mkdirSync(stage, { recursive: true });

copyTree(path.join(root, 'src'), path.join(stage, 'src'));
copyTree(path.join(root, 'contracts'), path.join(stage, 'contracts'));
copyTree(path.join(root, 'src-tauri'), path.join(stage, 'src-tauri'));

// The desktop lock pins wry to a newer 0.56.x from crates.io; a [patch] is
// ignored when the locked version differs, so the staged tree must resolve
// from the pinned git revisions again.
fs.rmSync(path.join(stage, 'src-tauri', 'Cargo.lock'), { force: true });

const manifestPath = path.join(stage, 'src-tauri', 'Cargo.toml');
let manifest = fs.readFileSync(manifestPath, 'utf8');
const tauriRepo = 'https://github.com/tauri-apps/tauri';
manifest = manifest.replace(
  /^tauri-build\s*=.*$/m,
  `tauri-build = { git = "${tauriRepo}", rev = "${pins.tauri}", features = [] }`);
manifest = manifest.replace(
  /^tauri\s*=.*$/m,
  `tauri = { git = "${tauriRepo}", rev = "${pins.tauri}", default-features = false, features = ["wry", "compression"] }`);
// The desktop lock pins serde 1.0.229, which is now yanked; a freshly resolved
// staging tree cannot select it. Only the staged manifest moves to the next
// published patch release, the desktop manifest keeps its locked pin.
manifest = manifest.replace(/version = "=1\.0\.229"/, 'version = "=1.0.230"');

// tauri::mobile_entry_point expands to `#[napi]`/`napi_ohos::...` on OHOS.
// The upstream example declares these only for that target; the desktop
// manifest does not need them.
if (!manifest.includes('napi-ohos')) {
  manifest += [
    '',
    `[target.'cfg(target_env = "ohos")'.dependencies]`,
    'napi-ohos = "=1.2.0"',
    'napi-derive-ohos = "=1.2.0"',
    '',
  ].join('\n');
}
function ensureVendor(name, url, rev) {
  const dir = path.join(stage, 'vendor', name);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(dir, { recursive: true });
    for (const args of [['init'], ['remote', 'add', 'origin', url]]) {
      const result = spawnSync('git', args, { cwd: dir, stdio: 'inherit' });
      if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${dir}`);
    }
  }
  const fetched = spawnSync('git', ['fetch', '--depth', '1', 'origin', rev], {
    cwd: dir,
    stdio: 'inherit',
  });
  if (fetched.status !== 0) throw new Error(`Could not fetch ${name} at ${rev}`);
  const checked = spawnSync('git', ['checkout', '--detach', 'FETCH_HEAD'], {
    cwd: dir,
    stdio: 'inherit',
  });
  if (checked.status !== 0) throw new Error(`Could not check out ${name} at ${rev}`);
}

const abilityUrl = 'https://github.com/harmony-contrib/openharmony-ability.git';
ensureVendor('openharmony-ability', abilityUrl, pins.openharmonyAbility);
if (!manifest.includes('[patch.crates-io]')) {
  manifest += [
    '',
    '[patch.crates-io]',
    `wry = { git = "https://github.com/tauri-apps/wry", rev = "${pins.wry}" }`,
    `tao = { git = "https://github.com/tauri-apps/tao", rev = "${pins.tao}" }`,
    '',
    // A patch cannot point at the same git URL, so the pinned ability source
    // is checked out under vendor/ and referenced by path.
    `[patch."${abilityUrl}"]`,
    'openharmony-ability = { path = "../vendor/openharmony-ability/crates/ability" }',
    'openharmony-ability-derive = { path = "../vendor/openharmony-ability/crates/derive" }',
    '',
  ].join('\n');
}
fs.writeFileSync(manifestPath, manifest);

const configPath = path.join(stage, 'src-tauri', 'tauri.conf.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
if (config.app) delete config.app.appDirectoriesOverride;
fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');

// The desktop titlebar asks the core for a native drag. The OHOS window
// backend has no equivalent yet (the shell will call ArkTS startMoving), so
// the staged capability keeps only the platform-neutral set.
const capabilityPath = path.join(stage, 'src-tauri', 'capabilities', 'default.json');
const capability = JSON.parse(fs.readFileSync(capabilityPath, 'utf8'));
capability.permissions = ['core:default'];
fs.writeFileSync(capabilityPath, JSON.stringify(capability, null, 2) + '\n');

console.log(`OHOS stage ready: ${stage}`);
console.log(`tauri ${pins.tauri.slice(0, 12)}  wry ${pins.wry.slice(0, 12)}  tao ${pins.tao.slice(0, 12)}`);