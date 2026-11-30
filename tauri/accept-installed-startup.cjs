'use strict';

// Install a freshly built NSIS payload into an isolated directory, run startup
// acceptance, uninstall it, and restore any pre-existing Tauri registration that
// the shared product identifier temporarily displaced.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

function option(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value) throw new Error(`Missing value for --${name}`);
  return value;
}

const installer = path.resolve(option('installer'));
const evidenceDir = path.resolve(option('evidence'));
const acceptScript = path.resolve(option('accept-script'));
const config = path.resolve(option('config'));
const expectedExeSha256 = option('expected-exe-sha256');
if (!expectedExeSha256) throw new Error('--expected-exe-sha256 is required');
const debugPort = Number(option('debug-port', '19334'));
const registryKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SSH Remote Studio Tauri';
const existingInstallExe = path.join(process.env.LOCALAPPDATA, 'SSH Remote Studio Tauri', 'ssh-remote-studio-tauri.exe');
for (const file of [installer, acceptScript, config]) {
  if (!fs.existsSync(file)) throw new Error(`Required file not found: ${file}`);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writeJson(name, value) {
  fs.writeFileSync(path.join(evidenceDir, name), `${JSON.stringify(value, null, 2)}\n`);
}

function run(exe, args, env, timeoutMs) {
  const child = spawn(exe, args, { cwd: path.dirname(exe), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { if (stdout.length < 65536) stdout += chunk; });
  child.stderr.on('data', (chunk) => { if (stderr.length < 65536) stderr += chunk; });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      resolve({ timedOut: true, code: null, signal: null, pid: child.pid, stdout, stderr });
    }, timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); resolve({ timedOut: false, code: null, signal: null, pid: child.pid, error: String(error), stdout, stderr }); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ timedOut: false, code, signal, pid: child.pid, stdout, stderr }); });
  });
}

function registrySnapshot() {
  const script = `
$key = '${registryKey}'
if (-not (Test-Path $key)) { @{ exists=$false } | ConvertTo-Json -Compress; exit }
$item = Get-Item $key
$values = @($item.GetValueNames() | Sort-Object | ForEach-Object {
  [pscustomobject]@{ Name=$_; Value=[string]$item.GetValue($_) }
})
@{ exists=$true; values=$values } | ConvertTo-Json -Compress -Depth 4`;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (child.status !== 0) throw new Error(child.stderr || child.stdout);
  return JSON.parse(child.stdout.trim() || '{"exists":false}');
}

function shortcutSnapshot() {
  const script = `
$dirs = @((Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),
  [Environment]::GetFolderPath('Desktop'))
$shell = New-Object -ComObject WScript.Shell
$items = @($dirs | Where-Object { Test-Path $_ } | ForEach-Object {
  Get-ChildItem -Path $_ -Filter '*SSH Remote Studio*.lnk' -Recurse -ErrorAction SilentlyContinue
} | ForEach-Object {
  $target = $shell.CreateShortcut($_.FullName).TargetPath
  if ($target -like '*ssh-remote-studio-tauri*' -or $target -like '*SSH Remote Studio Tauri*') {
    [pscustomobject]@{ FullName=$_.FullName; TargetPath=$target; Sha256=(Get-FileHash $_.FullName -Algorithm SHA256).Hash }
  }
})
$items | ConvertTo-Json -Compress -Depth 3`;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (child.status !== 0) throw new Error(child.stderr || child.stdout);
  const output = child.stdout.trim();
  if (!output) return [];
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function registryExport(file) {
  const child = spawnSync('reg.exe', ['export', registryKey, file, '/y'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function registryImport(file) {
  const child = spawnSync('reg.exe', ['import', file], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-tauri-installed-startup-'));
  const installDir = path.join(tempRoot, 'install');
  const installerTemp = path.join(tempRoot, 'installer-temp');
  const acceptanceDataRoot = path.join(installDir, 'startup-data');
  if (fs.existsSync(acceptanceDataRoot)) {
    throw new Error(`Acceptance data root must be absent before installed acceptance: ${acceptanceDataRoot}`);
  }
  const shortcutBackup = path.join(tempRoot, 'shortcut-backup');
  fs.mkdirSync(installerTemp, { recursive: true });
  fs.mkdirSync(shortcutBackup, { recursive: true });
  // This checkout inherited a Low mandatory label from its parent. Stage the
  // byte-identical installer under the normal Medium temp root so the isolated
  // installation tests the payload rather than the contaminated checkout ACL.
  const stagedInstaller = path.join(tempRoot, 'installer.exe');
  fs.copyFileSync(installer, stagedInstaller);

  const result = {
    startedAt: new Date().toISOString(),
    installer,
    stagedInstaller,
    stagedInstallerSha256: sha256(stagedInstaller),
    installerBytes: fs.statSync(installer).size,
    installerSha256: sha256(installer),
    expectedExeSha256,
    config,
    configSha256: sha256(config),
    tempRoot,
    installDir,
    acceptanceDataRoot,
    acceptanceDataRootExistedBefore: fs.existsSync(acceptanceDataRoot),
    existingInstallExe,
    existingInstallExeSha256Before: fs.existsSync(existingInstallExe) ? sha256(existingInstallExe) : null,
    registryBefore: registrySnapshot(),
    shortcutsBefore: shortcutSnapshot(),
    install: null,
    installedExe: null,
    acceptanceExit: null,
    acceptanceSummary: null,
    uninstall: null,
    restoration: {},
    cleanup: {},
    checks: {},
    passed: false,
  };
  writeJson('summary.json', result);

  const beforeRegistryFile = path.join(evidenceDir, 'registry-before.reg');
  if (result.registryBefore.exists) result.registryExportBefore = registryExport(beforeRegistryFile);
  const shortcutBackups = [];
  for (const shortcut of result.shortcutsBefore) {
    const relative = shortcut.FullName.replace(/^[A-Za-z]:\\/, '').replace(/:/g, '_');
    const backup = path.join(shortcutBackup, relative);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(shortcut.FullName, backup);
    shortcutBackups.push({ original: shortcut.FullName, backup, sha256: sha256(backup) });
  }

  const env = { ...process.env, TEMP: installerTemp, TMP: installerTemp };
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  delete env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER;
  let installedExe = path.join(installDir, 'ssh-remote-studio-tauri.exe');
  let uninstaller = path.join(installDir, 'uninstall.exe');
  try {
    result.install = await run(stagedInstaller, ['/S', '/NCRC', `/D=${installDir}`], env, 60000);
    installedExe = path.join(installDir, 'ssh-remote-studio-tauri.exe');
    result.installedExe = {
      path: installedExe,
      exists: fs.existsSync(installedExe),
      bytes: fs.existsSync(installedExe) ? fs.statSync(installedExe).size : null,
      sha256: fs.existsSync(installedExe) ? sha256(installedExe) : null,
    };
    writeJson('summary.json', result);

    if (result.installedExe.exists) {
      const acceptanceEvidence = path.join(evidenceDir, 'acceptance');
      result.acceptanceExit = await run(process.execPath, [acceptScript, '--exe', installedExe,
        '--config', config, '--evidence', acceptanceEvidence, '--data-root', acceptanceDataRoot,
        '--debug-port', String(debugPort), '--label', 'installed-nsis'], env, 90000);
      const acceptanceSummary = path.join(acceptanceEvidence, 'summary.json');
      result.acceptanceSummary = fs.existsSync(acceptanceSummary)
        ? JSON.parse(fs.readFileSync(acceptanceSummary, 'utf8')) : null;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.stack : String(error);
  }

  if (fs.existsSync(uninstaller)) {
    result.uninstall = await run(uninstaller, ['/S'], env, 45000);
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  // Remove only shortcuts created for this isolated install. Existing shortcuts
  // are restored from byte-for-byte backups if NSIS displaced them.
  const createdShortcutRemovals = [];
  for (const shortcut of shortcutSnapshot()) {
    if (shortcut.TargetPath.toLowerCase().startsWith(installDir.toLowerCase())) {
      try { fs.rmSync(shortcut.FullName, { force: true }); createdShortcutRemovals.push(shortcut.FullName); } catch {}
    }
  }
  result.restoration.createdShortcutsRemoved = createdShortcutRemovals;
  const registryAfterUninstall = registrySnapshot();
  result.restoration.registryAfterUninstall = registryAfterUninstall;
  if (JSON.stringify(result.registryBefore) !== JSON.stringify(registryAfterUninstall)) {
    if (result.registryBefore.exists) {
      result.restoration.registryImport = registryImport(beforeRegistryFile);
    } else {
      const child = spawnSync('reg.exe', ['delete', registryKey, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      result.restoration.registryDelete = { status: child.status, stdout: child.stdout, stderr: child.stderr };
    }
  }
  const restoredShortcuts = [];
  const shortcutsAfterRestore = shortcutSnapshot();
  for (const item of shortcutBackups) {
    const current = shortcutsAfterRestore.find((entry) => entry.FullName.toLowerCase() === item.original.toLowerCase());
    if (!current || current.Sha256.toLowerCase() !== item.sha256.toLowerCase()) {
      fs.mkdirSync(path.dirname(item.original), { recursive: true });
      fs.copyFileSync(item.backup, item.original);
      restoredShortcuts.push(item.original);
    }
  }
  result.restoration.shortcutsRestored = restoredShortcuts;
  result.registryAfterRestore = registrySnapshot();
  result.shortcutsAfterRestore = shortcutSnapshot();
  result.existingInstallExeSha256After = fs.existsSync(existingInstallExe) ? sha256(existingInstallExe) : null;

  result.cleanup = { tempRoot, removed: false, error: null, installDirExistedBefore: false };
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    result.cleanup.removed = !fs.existsSync(tempRoot);
  } catch (error) { result.cleanup.error = String(error); }

  const installerOk = result.install && !result.install.timedOut && result.install.code === 0;
  const uninstallOk = result.uninstall && !result.uninstall.timedOut && result.uninstall.code === 0;
  result.checks.installerSucceeded = Boolean(installerOk);
  result.checks.installerStagingPreservedBytes = result.stagedInstallerSha256 === result.installerSha256;
  result.checks.installedPayloadPresent = Boolean(result.installedExe && result.installedExe.exists);
  result.checks.installerContainsExpectedExe = Boolean(result.installedExe && result.installedExe.sha256
    && result.installedExe.sha256 === (expectedExeSha256 || result.installerSha256));
  result.checks.installedStartupAcceptancePassed = result.acceptanceExit && result.acceptanceExit.code === 0
    && result.acceptanceSummary && result.acceptanceSummary.passed === true;
  result.checks.uninstallSucceeded = Boolean(uninstallOk);
  result.checks.isolatedInstallDirRemoved = !fs.existsSync(installDir);
  result.checks.preexistingRegistrationRestored = JSON.stringify(result.registryBefore) === JSON.stringify(result.registryAfterRestore);
  result.checks.preexistingShortcutsRestored = shortcutBackups.every((item) => {
    const current = result.shortcutsAfterRestore.find((entry) => entry.FullName.toLowerCase() === item.original.toLowerCase());
    return current && current.Sha256.toLowerCase() === item.sha256.toLowerCase();
  });
  result.checks.preexistingInstalledExeUntouched = result.existingInstallExeSha256Before === result.existingInstallExeSha256After;
  result.checks.tempRootCleaned = result.cleanup.removed;
  result.passed = !result.error && Object.values(result.checks).every(Boolean);
  result.finishedAt = new Date().toISOString();
  writeJson('summary.json', result);

  const failed = Object.entries(result.checks).filter(([, value]) => !value).map(([name]) => name);
  process.stdout.write(`${result.passed ? 'PASS' : 'FAIL'} installed-nsis\n`);
  process.stdout.write(`${JSON.stringify({ passed: result.passed, installerSha256: result.installerSha256,
    installedExe: result.installedExe, checks: result.checks, failed, error: result.error || null,
    installExit: result.install && result.install.code, acceptanceExit: result.acceptanceExit && result.acceptanceExit.code,
    uninstallExit: result.uninstall && result.uninstall.code, cleanup: result.cleanup }, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
