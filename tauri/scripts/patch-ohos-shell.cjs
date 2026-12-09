'use strict';
// Apply the static HarmonyOS shell settings that cargo-mobile2's template does
// not know about: PC form factor support, the SDK level used by the reference
// device, the permissions needed by the app, and the shell sources that wrap
// the Tauri webview (file picker, copy-only clipboard, keep-alive).
const fs = require('node:fs');
const path = require('node:path');

const stage = path.resolve(process.env.SRS_OHOS_STAGE || path.join(__dirname, '..', '.ohos-stage'));
const project = path.join(stage, 'src-tauri', 'gen', 'ohos');
if (!fs.existsSync(project)) {
  console.error(`[ohos] Generated project not found: ${project}`);
  process.exit(2);
}

const config = JSON.parse(fs.readFileSync(path.join(stage, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const version = config.version || '1.0.0';

function edit(file, transform) {
  const full = path.join(project, file);
  if (!fs.existsSync(full)) return;
  const before = fs.readFileSync(full, 'utf8');
  const after = transform(before);
  if (after !== before) fs.writeFileSync(full, after);
}

// Shell sources are tracked templates: they are copied into the generated
// project so a fresh `ohos init` still yields the same wrapper page. They are
// data files for the desktop build, not part of the Tauri renderer.
function installShell() {
  const from = path.join(__dirname, 'ohos-shell');
  const to = path.join(project, 'entry', 'src', 'main', 'ets');
  for (const file of [
    ['entryability/EntryAbility.ets', 'entryability/EntryAbility.ets'],
    ['pages/MainPage.ets', 'pages/MainPage.ets'],
  ]) {
    fs.copyFileSync(path.join(from, file[0]), path.join(to, file[1]));
  }
  fs.cpSync(path.join(from, 'srs'), path.join(to, 'srs'), { recursive: true });
}

installShell();

edit('AppScope/app.json5', (text) => text
  .replace(/"versionName"\s*:\s*"[^"]*"/, `"versionName": "${version}"`)
  .replace(/"vendor"\s*:\s*"[^"]*"/, '"vendor": "SSH Remote Studio"'));

edit('entry/src/main/resources/base/element/string.json', (text) => {
  const strings = JSON.parse(text);
  for (const item of strings.string || []) {
    if (item.name === 'EntryAbility_label') item.value = 'SSH Remote Studio';
    if (item.name === 'EntryAbility_desc') item.value = 'SSH tunnels, SFTP and remote files';
    if (item.name === 'module_desc') item.value = 'SSH Remote Studio';
  }
  // Older stages carry reasons for permissions the sandboxed download flow no
  // longer requests; drop them so module.json5 and string.json stay in sync.
  strings.string = (strings.string || []).filter(
    (item) => item.name !== 'permission_reason_download'
      && item.name !== 'permission_reason_documents');
  return JSON.stringify(strings, null, 2) + '\n';
});

edit('entry/src/main/resources/base/profile/main_pages.json', (text) => {
  const pages = JSON.parse(text);
  const src = new Set(pages.src || []);
  src.add('pages/MainPage');
  pages.src = [...src];
  return JSON.stringify(pages, null, 2) + '\n';
});

edit('build-profile.json5', (text) => {
  let next = text.replace(
    /"compatibleSdkVersion"\s*:\s*"[^"]*"/,
    '"compatibleSdkVersion": "6.1.1(24)"');
  next = next.replace(
    /"targetSdkVersion"\s*:\s*"[^"]*"/,
    '"targetSdkVersion": "26.0.0"');
  if (!next.includes('"targetSdkVersion"')) {
    next = next.replace(
      /("compatibleSdkVersion"\s*:\s*"[^"]*",)/,
      '$1\n        "targetSdkVersion": "26.0.0",');
  }
  // With no signing material configured, a dangling product-level
  // `signingConfig` reference makes hvigor abort instead of assembling an
  // unsigned HAP. Drop the reference so the build can still be verified;
  // real signing is added later together with the user's certificate/profile.
  if (/"signingConfigs"\s*:\s*\[\s*\]/.test(next)) {
    next = next.replace(/^\s*"signingConfig"\s*:\s*"[^"]*",\s*\r?\n/gm, '');
  }
  return next;
});

// The generated hvigorfile rebuilds the Rust library on every assembleHap.
// It never passes --release, so a release build would quietly embed a debug
// libsrs_tauri.so. buildMode arrives as a CLI `-p` extra parameter.
edit('entry/hvigorfile.ts', (text) => {
  if (text.includes('"--release"')) return text;
  return text.replace(
    '["tauri", "ohos", "dev-eco-studio-script", "--target", target.toString()]',
    '(() => { const args = ["tauri", "ohos", "dev-eco-studio-script", "--target", target.toString()];'
      + ' const buildMode = hvigor.getParameter().getExtParam("buildMode") || properties.buildMode;'
      + ' if (String(buildMode || "").toLowerCase() === "release") args.push("--release");'
      + ' return args; })()');
});

edit('entry/src/main/module.json5', (text) => {
  const module = JSON.parse(text);
  const deviceTypes = new Set(module.module.deviceTypes || []);
  deviceTypes.add('2in1');
  module.module.deviceTypes = [...deviceTypes];

  const permissions = new Map(
    (module.module.requestPermissions || []).map((item) => [item.name, item]));
  // Downloads land in the app sandbox (SRS_DATA_DIR/downloads), and picked
  // document URIs carry a temporary grant, so no READ_WRITE_* or
  // FILE_ACCESS_PERSIST permission is needed.
  for (const name of [
    'ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY',
    'ohos.permission.READ_WRITE_DOCUMENTS_DIRECTORY',
    'ohos.permission.FILE_ACCESS_PERSIST',
  ]) {
    permissions.delete(name);
  }
  for (const name of [
    'ohos.permission.INTERNET',
    'ohos.permission.KEEP_BACKGROUND_RUNNING',
  ]) {
    if (!permissions.has(name)) permissions.set(name, { name });
  }
  module.module.requestPermissions = [...permissions.values()];
  // backgroundModes belongs to the ability, not the module (module-level use
  // fails hvigor's module.json5 schema check). taskKeeping (API 21+) is the PC
  // continuous-task type; dataTransfer alone is reclaimed after 10 minutes of
  // idle progress updates.
  delete module.module.backgroundModes;
  const ability = (module.module.abilities || []).find((item) => item.name === 'EntryAbility');
  if (ability) ability.backgroundModes = ['taskKeeping'];
  return JSON.stringify(module, null, 2) + '\n';
});

console.log(`OHOS shell patched: ${project} (version ${version})`);