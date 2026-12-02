'use strict';

// Install a freshly built NSIS payload into an isolated directory, run startup
// acceptance, uninstall it, and restore any pre-existing SSH Remote Studio
// registration or shortcut that the isolated install temporarily displaced.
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
// reg.exe addresses keys as HKCU\..., while the PowerShell provider needs the
// "HKCU:" drive form. Using the reg.exe form with Test-Path made every snapshot
// report exists=false, so a displaced real registration compared equal to a
// missing one and the restore step was skipped (false positive).
const registryKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SSH Remote Studio';
const registryKeyProvider = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SSH Remote Studio';
const registryUninstallRootProvider = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const existingInstallExe = path.join(process.env.LOCALAPPDATA, 'SSH Remote Studio', 'ssh-remote-studio.exe');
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

function powershell(script, timeout = 20000) {
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`PowerShell exited ${child.status}: ${child.stderr || child.stdout}`);
  return child.stdout.trim();
}

// Snapshot a PowerShell provider path. Value kinds are captured as well so a
// restore that rewrites a REG_DWORD as REG_SZ is not reported as identical.
function registrySnapshot(keyProvider = registryKeyProvider) {
  const quoted = String(keyProvider).replace(/'/g, "''");
  const script = `
$key = '${quoted}'
if (-not (Test-Path -LiteralPath $key)) { @{ exists=$false; path=$key } | ConvertTo-Json -Compress; exit }
$item = Get-Item -LiteralPath $key
$names = @($item.GetValueNames() | Sort-Object)
$values = @($names | ForEach-Object { [pscustomobject]@{ Name=$_; Value=[string]$item.GetValue($_) } })
$kinds = @($names | ForEach-Object { [pscustomobject]@{ Name=$_; Kind=[string]$item.GetValueKind($_) } })
@{ exists=$true; path=$key; values=$values; kinds=$kinds } | ConvertTo-Json -Compress -Depth 4`;
  const output = powershell(script);
  const parsed = JSON.parse(output || '{"exists":false}');
  if (typeof parsed.exists !== 'boolean') throw new Error(`Registry snapshot was not understood: ${output}`);
  return parsed;
}

// reg.exe is the restore path, so its view of the same key must agree with
// PowerShell. Status 0 means the key exists.
function registryQuery(key = registryKey) {
  const child = spawnSync('reg.exe', ['query', key], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return { key, status: child.status, stdout: child.stdout, stderr: child.stderr };
}

// The harness must never again trust a snapshot mechanism that cannot see an
// existing key. This self-check proves the provider path resolves, an absent key
// still reports absent, PowerShell and reg.exe agree on the target key, and an
// export/delete/import round-trip reproduces the exact same bytes.
function registrySelfCheck() {
  const check = { at: new Date().toISOString(), ok: false };
  try {
    check.presentProbe = registrySnapshot(registryUninstallRootProvider);
    const missingName = `SrsAcceptanceSelfTest-Absent-${process.pid}-${Date.now()}`;
    check.absentProbe = registrySnapshot(`HKCU:\\Software\\${missingName}`);
    const providerSnapshot = registrySnapshot(registryKeyProvider);
    const query = registryQuery();
    check.target = { providerExists: providerSnapshot.exists, regQueryStatus: query.status,
      regQueryExists: query.status === 0 };
    check.roundTrip = registryRoundTripSelfCheck();
    check.ok = check.presentProbe.exists === true
      && check.absentProbe.exists === false
      && check.target.providerExists === check.target.regQueryExists
      && check.roundTrip.matches === true;
  } catch (error) {
    check.error = String(error && error.stack ? error.stack : error);
    check.ok = false;
  }
  return check;
}

// Export -> delete -> import on a throwaway key under HKCU\Software. Nothing
// user-owned is touched; the scratch key and temp files are always removed.
function registryRoundTripSelfCheck() {
  const name = `SrsAcceptanceSelfTest-${process.pid}-${Date.now()}`;
  const provider = `HKCU:\\Software\\${name}`;
  const relative = `HKCU\\Software\\${name}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-reg-selfcheck-'));
  const beforeFile = path.join(dir, 'before.reg');
  const afterFile = path.join(dir, 'after.reg');
  const result = { name, provider, relative, dir };
  try {
    powershell(`New-Item -Path '${provider}' -Force | Out-Null
New-ItemProperty -Path '${provider}' -Name DisplayName -Value 'acceptance self-test' -PropertyType String -Force | Out-Null
New-ItemProperty -Path '${provider}' -Name Counter -Value 7 -PropertyType DWord -Force | Out-Null
if (-not (Test-Path -LiteralPath '${provider}')) { exit 3 }`);
    result.created = registrySnapshot(provider);
    result.exportBefore = spawnSync('reg.exe', ['export', relative, beforeFile, '/y'],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }).status;
    powershell(`Remove-Item -LiteralPath '${provider}' -Recurse -Force`);
    result.missingAfterDelete = registrySnapshot(provider);
    result.import = spawnSync('reg.exe', ['import', beforeFile],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }).status;
    result.snapshotAfterImport = registrySnapshot(provider);
    result.exportAfter = spawnSync('reg.exe', ['export', relative, afterFile, '/y'],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }).status;
    result.beforeSha256 = fs.existsSync(beforeFile) ? sha256(beforeFile) : null;
    result.afterSha256 = fs.existsSync(afterFile) ? sha256(afterFile) : null;
    result.matches = result.created.exists === true
      && result.missingAfterDelete.exists === false
      && result.import === 0
      && result.beforeSha256 !== null && result.beforeSha256 === result.afterSha256
      && JSON.stringify(result.created) === JSON.stringify(result.snapshotAfterImport);
  } finally {
    try { powershell(`Remove-Item -LiteralPath '${provider}' -Recurse -Force -ErrorAction SilentlyContinue`); }
    catch (error) { result.cleanupError = String(error && error.message ? error.message : error); }
    result.removed = registrySnapshot(provider).exists === false && registryQuery(relative).status !== 0;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return result;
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
  if ($target -like '*ssh-remote-studio*' -or $target -like '*SSH Remote Studio*') {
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

function registryDelete(key = registryKey) {
  const child = spawnSync('reg.exe', ['delete', key, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return { key, status: child.status, stdout: child.stdout, stderr: child.stderr };
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  // Refuse to touch an existing machine registration unless the snapshot and
  // export/import machinery has just proven it can see and reproduce one.
  const selfCheck = registrySelfCheck();
  writeJson('registry-selfcheck.json', selfCheck);
  if (!selfCheck.ok) {
    throw new Error(`Registry snapshot self-check failed; no install is attempted: ${JSON.stringify(selfCheck)}`);
  }
  // The self-check can be exercised on its own (no install, no uninstall) when
  // the snapshot/restore machinery needs to be proven independently.
  if (process.argv.includes('--self-check-only')) {
    process.stdout.write(`${JSON.stringify({ selfCheck }, null, 2)}\n`);
    return;
  }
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
    registrySelfCheck: selfCheck,
    registryKey,
    registryKeyProvider,
    registryBefore: registrySnapshot(),
    registryQueryBefore: registryQuery(),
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
  if (result.registryBefore.exists) {
    result.restoration.registryExportBefore = registryExport(beforeRegistryFile);
    result.restoration.registryExportBeforeSha256 = fs.existsSync(beforeRegistryFile) ? sha256(beforeRegistryFile) : null;
  }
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
  let installedExe = path.join(installDir, 'ssh-remote-studio.exe');
  let uninstaller = path.join(installDir, 'uninstall.exe');
  try {
    result.install = await run(stagedInstaller, ['/S', '/NCRC', `/D=${installDir}`], env, 60000);
    installedExe = path.join(installDir, 'ssh-remote-studio.exe');
    result.installedExe = {
      path: installedExe,
      exists: fs.existsSync(installedExe),
      bytes: fs.existsSync(installedExe) ? fs.statSync(installedExe).size : null,
      sha256: fs.existsSync(installedExe) ? sha256(installedExe) : null,
    };
    writeJson('summary.json', result);

    if (result.installedExe.exists) {
      const acceptanceEvidence = path.join(evidenceDir, 'acceptance');
      // The embedded run is the full 82-check startup acceptance, which needs
      // minutes once the ProxyJump chain stages are included; the previous
      // 90 s budget was sized for the 74-check set and would kill a healthy
      // run (timedOut) and be reported as an acceptance failure.
      result.acceptanceExit = await run(process.execPath, [acceptScript, '--exe', installedExe,
        '--config', config, '--evidence', acceptanceEvidence, '--data-root', acceptanceDataRoot,
        '--debug-port', String(debugPort), '--label', 'installed-nsis'], env, 900000);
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
  result.restoration.registryQueryAfterUninstall = registryQuery();
  const registryDisplaced = JSON.stringify(result.registryBefore) !== JSON.stringify(registryAfterUninstall);
  result.restoration.registryDisplaced = registryDisplaced;
  if (registryDisplaced) {
    if (result.registryBefore.exists) {
      // reg import merges, so a displaced key is removed first; the hashed .reg
      // backup taken before the install is the only source of truth.
      result.restoration.registryDeleteBeforeImport = registryDelete();
      result.restoration.registryImport = registryImport(beforeRegistryFile);
    } else if (registryAfterUninstall.exists) {
      result.restoration.registryDelete = registryDelete();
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
  result.restoration.registryQueryAfterRestore = registryQuery();
  if (result.registryBefore.exists) {
    const afterRestoreRegistryFile = path.join(evidenceDir, 'registry-after-restore.reg');
    result.restoration.registryExportAfterRestore = registryExport(afterRestoreRegistryFile);
    result.restoration.registryExportAfterRestoreSha256 = fs.existsSync(afterRestoreRegistryFile)
      ? sha256(afterRestoreRegistryFile) : null;
  }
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
  // Restoring the registration is only meaningful when the snapshot mechanism
  // demonstrably sees keys (self-check), the restored values/kinds match the
  // pre-install snapshot exactly, reg.exe agrees on presence, and - when a key
  // existed - the restored subtree exports to the identical bytes.
  const registrySnapshotMatches = JSON.stringify(result.registryBefore) === JSON.stringify(result.registryAfterRestore);
  const registryExportMatches = result.registryBefore.exists === false
    || (!!result.restoration.registryExportBeforeSha256
      && result.restoration.registryExportBeforeSha256 === result.restoration.registryExportAfterRestoreSha256);
  const registryPresenceMatches = result.registryBefore.exists
    ? result.restoration.registryQueryAfterRestore.status === 0
    : result.restoration.registryQueryAfterRestore.status !== 0;
  result.restoration.diagnostics = { registrySnapshotMatches, registryExportMatches, registryPresenceMatches };
  result.checks.preexistingRegistrationRestored = result.registrySelfCheck.ok === true
    && registrySnapshotMatches && registryExportMatches && registryPresenceMatches;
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
    uninstallExit: result.uninstall && result.uninstall.code, cleanup: result.cleanup,
    registry: { selfCheckOk: result.registrySelfCheck.ok,
      beforeExists: result.registryBefore.exists,
      afterUninstallExists: result.restoration.registryAfterUninstall?.exists ?? null,
      afterRestoreExists: result.registryAfterRestore.exists,
      displaced: result.restoration.registryDisplaced,
      diagnostics: result.restoration.diagnostics,
      exportBeforeSha256: result.restoration.registryExportBeforeSha256 || null,
      exportAfterRestoreSha256: result.restoration.registryExportAfterRestoreSha256 || null } }, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
