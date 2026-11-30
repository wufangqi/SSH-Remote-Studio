'use strict';

// Isolated Tauri startup acceptance using the EXE-relative startup-data tree.
// The harness never resets the real user profile and removes the test data tree.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

function option(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value) throw new Error(`Missing value for --${name}`);
  return value;
}

const exe = path.resolve(option('exe'));
const evidenceDir = path.resolve(option('evidence'));
const dataRoot = path.resolve(option('data-root', path.join(path.dirname(exe), 'startup-data')));
const config = path.resolve(option('config'));
const label = option('label', path.basename(evidenceDir));
const debugPort = Number(option('debug-port', '19333'));
if (!Number.isInteger(debugPort) || debugPort < 1024 || debugPort > 65535) {
  throw new Error('--debug-port must be an integer between 1024 and 65535');
}
for (const file of [exe, config]) {
  if (!fs.existsSync(file)) throw new Error(`Required file not found: ${file}`);
}
const expectedDataRoot = path.resolve(path.dirname(exe), 'startup-data');
if (dataRoot !== expectedDataRoot) throw new Error(`Data root must be the EXE-relative startup-data directory: ${expectedDataRoot}`);
if (fs.existsSync(dataRoot)) throw new Error(`Fresh data root must not exist: ${dataRoot}`);

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writeJson(name, value) {
  fs.writeFileSync(path.join(evidenceDir, name), `${JSON.stringify(value, null, 2)}\n`);
}

function powerShell(script, timeout = 20000) {
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`PowerShell exited ${child.status}: ${child.stderr || child.stdout}`);
  return child.stdout.trim();
}

function processInfo(pid) {
  const script = `
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($null -eq $p) { @{ found = $false } | ConvertTo-Json -Compress }
else {
  $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid}" | Select-Object Name, ProcessId, CommandLine)
  @{ found=$true; id=$p.Id; processName=$p.ProcessName; mainWindowHandle=$p.MainWindowHandle.ToInt64();
     mainWindowTitle=$p.MainWindowTitle; responding=$p.Responding; children=$children } | ConvertTo-Json -Compress -Depth 4
}`;
  return JSON.parse(powerShell(script));
}

function processIntegrity(pid) {
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class SrsStartupToken {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("advapi32.dll", SetLastError=true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] public static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, uint len, out uint used);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  public static string IntegritySid(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) throw new Exception("OpenProcess failed: " + Marshal.GetLastWin32Error());
    IntPtr token = IntPtr.Zero, buffer = Marshal.AllocHGlobal(64);
    try {
      if (!OpenProcessToken(process, 8, out token)) throw new Exception("OpenProcessToken failed: " + Marshal.GetLastWin32Error());
      uint used;
      if (!GetTokenInformation(token, 25, buffer, 64, out used)) throw new Exception("GetTokenInformation failed: " + Marshal.GetLastWin32Error());
      return new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
    } finally {
      Marshal.FreeHGlobal(buffer);
      if (token != IntPtr.Zero) CloseHandle(token);
      CloseHandle(process);
    }
  }
}
"@
@{ Sid=[SrsStartupToken]::IntegritySid(${pid}) } | ConvertTo-Json -Compress`;
  return JSON.parse(powerShell(script));
}

function webViewProcessesUsingDataRoot() {
  const escaped = dataRoot.replace(/'/g, "''");
  const script = `
@(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
  Select-Object Name, ProcessId, ParentProcessId, CommandLine) | ConvertTo-Json -Compress -Depth 3`;
  const output = powerShell(script);
  if (!output) return [];
  const value = JSON.parse(output);
  return Array.isArray(value) ? value : value ? [value] : [];
}

async function waitForWebViewExit(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let processes = webViewProcessesUsingDataRoot();
  while (processes.length > 0 && Date.now() < deadline) {
    await sleep(250);
    processes = webViewProcessesUsingDataRoot();
  }
  return { processes, timedOut: processes.length > 0 };
}

function closeWindow(hwnd) {
  const script = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SrsStartupClose {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
'@
if (-not [SrsStartupClose]::PostMessage([IntPtr]${hwnd}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
  throw "PostMessage(WM_CLOSE) failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}`;
  powerShell(script);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findPageTarget(child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Application exited before a page target appeared (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(750) });
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find((target) => target.type === 'page'
          && target.url.startsWith('http://tauri.localhost')
          && target.title === 'SSH Remote Studio Tauri');
        if (page) return page;
      }
    } catch {
      // The debugger endpoint appears after WebView2 starts.
    }
    await sleep(250);
  }
  throw new Error(`No isolated Tauri page target on port ${debugPort} within ${timeoutMs} ms`);
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.console = [];
    this.exceptions = [];
    this.logs = [];
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connection timed out')), 10000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket connection failed')); }, { once: true });
    });
    this.ws.addEventListener('message', (event) => this.onMessage(event));
  }

  onMessage(event) {
    const message = JSON.parse(String(event.data));
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
      else resolve(message.result || {});
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      this.console.push({ type: message.params.type,
        text: message.params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(' ') });
    } else if (message.method === 'Runtime.exceptionThrown') {
      this.exceptions.push(message.params.exceptionDetails);
    } else if (message.method === 'Log.entryAdded') {
      this.logs.push(message.params.entry);
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }

  close() { if (this.ws) this.ws.close(); }
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const credentialName = `srs-tauri:startup-gate:${Date.now()}:${process.pid}`;
  const result = {
    label,
    startedAt: new Date().toISOString(),
    exe,
    exeBytes: fs.statSync(exe).size,
    exeSha256: sha256(exe),
    config,
    configSha256: sha256(config),
    userProfile: process.env.USERPROFILE,
    userProfileIsolated: false,
    acceptanceDataRoot: dataRoot,
    dataRootExistedBefore: false,
    remoteDebuggingPort: debugPort,
    webView2UserDataFolder: null,
    credentialName,
    checks: {},
    process: null,
    integrity: null,
    console: [],
    exceptions: [],
    logs: [],
    stdout: '',
    stderr: '',
    exit: null,
    passed: false,
  };
  let child;
  let cdp;
  try {
    const env = {
      ...process.env,
      RUST_BACKTRACE: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort}`,
    };
    delete env.WEBVIEW2_USER_DATA_FOLDER;
    delete env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER;

    result.launcherIntegrity = processIntegrity(process.pid);
    child = spawn(exe, [], { cwd: path.dirname(exe), env, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    result.pid = child.pid;
    result.integrityAtLaunch = processIntegrity(child.pid);
    result.checks.mediumIntegrity = result.integrityAtLaunch.Sid === 'S-1-16-8192';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (result.stdout.length < 65536) result.stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (result.stderr.length < 65536) result.stderr += chunk; });
    child.on('error', (error) => { result.spawnError = String(error); });

    const target = await findPageTarget(child);
    result.target = { id: target.id, url: target.url, title: target.title, webSocketDebuggerUrl: target.webSocketDebuggerUrl };
    await sleep(1000);
    result.process = processInfo(child.pid);
    result.integrity = processIntegrity(child.pid);
    result.checks.mediumIntegrity = result.integrity.Sid === 'S-1-16-8192';
    result.checks.realWindow = result.process.found && result.process.mainWindowHandle > 0
      && result.process.mainWindowTitle === 'SSH Remote Studio Tauri' && result.process.responding;
    result.checks.webView2Children = result.process.children.some((item) => /msedgewebview2/i.test(item.Name || ''));

    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Log.enable');

    const dom = await cdp.evaluate(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && (!window.__TAURI_INTERNALS__ || typeof window.__TAURI_INTERNALS__.invoke !== 'function')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { title: document.title, h1: document.querySelector('h1')?.textContent || null,
        output: document.getElementById('output')?.textContent || null,
        buttonCount: document.querySelectorAll('button').length,
        hasInvoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
        inlineScriptNodes: document.querySelectorAll('script:not([src])').length,
        inlineStyleAttributes: document.querySelectorAll('[style]').length };
    })()`);
    result.dom = dom;
    result.checks.frontendReady = dom.hasInvoke && dom.h1 === 'SSH Remote Studio Tauri'
      && dom.output === 'Tauri baseline ready.' && dom.buttonCount === 1;

    const ipc = await cdp.evaluate(`(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const credentialName = ${JSON.stringify(credentialName)};
      const app = await invoke('app_info');
      const contract = await invoke('contract_info');
      const credential = { name: credentialName };
      credential.set = await invoke('credential_set', { name: credentialName, value: 'startup-gate' });
      credential.exists = await invoke('credential_exists', credential);
      credential.deleted = await invoke('credential_delete', credential);
      credential.existsAfterDelete = await invoke('credential_exists', credential);
      const reserved = {};
      try { reserved.value = await invoke('credential_exists', { name: 'srs-tauri-internal:hostkey:v1:acceptance' }); reserved.ok = true; }
      catch (error) { reserved.ok = false; reserved.code = error?.code || null; reserved.message = error?.message || String(error); }
      const missingConnection = {};
      try { missingConnection.value = await invoke('ssh_disconnect', { connectionId: 'acceptance-nonexistent' }); missingConnection.ok = true; }
      catch (error) { missingConnection.ok = false; missingConnection.code = error?.code || null; missingConnection.message = error?.message || String(error); }
      return { app, contract, credential, reserved, missingConnection };
    })()`);
    result.ipc = ipc;
    result.checks.ipcRoundTrip = ipc.credential.exists === true && ipc.credential.existsAfterDelete === false
      && !ipc.reserved.ok && ipc.reserved.code === 'credential' && /Reserved host-key credential names/.test(ipc.reserved.message)
      && !ipc.missingConnection.ok && ipc.missingConnection.code === 'not_found' && /SSH connection not found/.test(ipc.missingConnection.message);
    result.checks.contractRoundTrip = ipc.app.productName === 'SSH Remote Studio Tauri'
      && ipc.contract.schemaVersion === 1
      && ipc.contract.commands.includes('credential_set')
      && ipc.contract.events.every((event) => event.status === 'reserved');

    const interaction = await cdp.evaluate(`(async () => {
      document.getElementById('check-contract').click();
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const status = document.getElementById('status').textContent;
        if (status === 'SSH Remote Studio Tauri 0.3.1') {
          return { status, output: document.getElementById('output').textContent };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('Contract button did not complete: ' + document.getElementById('status').textContent);
    })()`);
    result.interaction = interaction;
    result.checks.uiContractInteraction = interaction.status === 'SSH Remote Studio Tauri 0.3.1'
      && interaction.output.includes('"schemaVersion": 1');

    const csp = await cdp.evaluate(`(async () => {
      window.__srsCspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__srsCspViolations.push({ directive: event.violatedDirective, blockedUri: event.blockedURI });
      });
      const script = document.createElement('script');
      script.textContent = 'window.__srsCspInlineExecuted = true';
      document.body.appendChild(script);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const inlineExecuted = window.__srsCspInlineExecuted === true;
      script.remove();
      delete window.__srsCspInlineExecuted;
      return { inlineExecuted, violations: window.__srsCspViolations };
    })()`);
    result.csp = csp;
    result.checks.cspBlocksInlineScript = csp.inlineExecuted === false
      && csp.violations.some((item) => /script/.test(item.directive));

    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const screenshotPath = path.join(evidenceDir, 'window.png');
    fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    result.screenshot = screenshotPath;
    result.screenshotSha256 = sha256(screenshotPath);

    await sleep(5000);
    result.processAfterStability = processInfo(child.pid);
    result.checks.stableForFiveSeconds = child.exitCode === null && child.signalCode === null
      && result.processAfterStability.found && result.processAfterStability.responding;

    closeWindow(result.process.mainWindowHandle);
    result.exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Application did not exit within 15 seconds after WM_CLOSE')), 15000);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    result.checks.gracefulClose = result.exit.code === 0 && result.exit.signal === null;

    result.dataRootExistsAfter = fs.existsSync(dataRoot);
    result.webViewDataDirExistsAfter = fs.existsSync(path.join(dataRoot, 'EBWebView'));
    result.checks.automaticDataDirectoryCreation = result.dataRootExistsAfter && result.webViewDataDirExistsAfter;
    result.console = cdp.console;
    result.exceptions = cdp.exceptions;
    result.logs = cdp.logs;
    result.checks.noRuntimeExceptions = result.exceptions.length === 0;
    result.checks.noRendererConsoleErrors = result.console.every((item) => item.type !== 'error');
  } catch (error) {
    result.error = error instanceof Error ? error.stack : String(error);
    if (cdp) {
      result.console = cdp.console;
      result.exceptions = cdp.exceptions;
      result.logs = cdp.logs;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('credential_delete', { name: ${JSON.stringify(credentialName)} })`);
          result.credentialCleanupAttempted = true;
        } catch (cleanupError) {
          result.credentialCleanupAttempted = false;
          result.credentialCleanupError = String(cleanupError);
        }
      }
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        if (result.process?.mainWindowHandle) closeWindow(result.process.mainWindowHandle);
        await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
      } catch { /* best effort */ }
      if (child.exitCode === null) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      }
    }
    result.exit ||= child && child.exitCode !== null ? { code: child.exitCode, signal: child.signalCode } : null;
  } finally {
    if (cdp) cdp.close();
    result.cleanup = { dataRoot, dataRootExistedBefore: false, removed: false, error: null };
    try {
      result.cleanup.webView2Exit = await waitForWebViewExit();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
      result.cleanup.removed = !fs.existsSync(dataRoot);
    } catch (error) {
      result.cleanup.error = String(error);
    }
    result.checks.dataDirectoryCleaned = result.cleanup.removed;
    const requiredChecks = [
      'mediumIntegrity',
      'realWindow',
      'webView2Children',
      'frontendReady',
      'ipcRoundTrip',
      'contractRoundTrip',
      'uiContractInteraction',
      'cspBlocksInlineScript',
      'stableForFiveSeconds',
      'gracefulClose',
      'automaticDataDirectoryCreation',
      'noRuntimeExceptions',
      'noRendererConsoleErrors',
      'dataDirectoryCleaned',
    ];
    for (const name of requiredChecks) {
      if (result.checks[name] === undefined) result.checks[name] = false;
    }
    result.checks.allRequired = !result.error && requiredChecks.every((name) => result.checks[name] === true);
    result.passed = result.checks.allRequired;
    result.finishedAt = new Date().toISOString();
    writeJson('summary.json', result);
    fs.writeFileSync(path.join(evidenceDir, 'stdout.log'), result.stdout);
    fs.writeFileSync(path.join(evidenceDir, 'stderr.log'), result.stderr);
  }

  const failed = Object.entries(result.checks).filter(([, value]) => !value).map(([name]) => name);
  process.stdout.write(`${result.passed ? 'PASS' : 'FAIL'} ${label}\n`);
  process.stdout.write(`${JSON.stringify({ passed: result.passed, exeSha256: result.exeSha256,
    integrity: result.integrity, checks: result.checks, failed, error: result.error || null,
    exit: result.exit, cleanup: result.cleanup }, null, 2)}\n`);
  if (!result.passed || !result.cleanup.removed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
