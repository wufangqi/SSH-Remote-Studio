'use strict';
// Production-shaped acceptance for the per-user NSIS installation. Run from a
// Medium Integrity terminal. Uses an isolated --user-data-dir and never reads
// or mutates the user's real SSH profiles, credentials, or host-key store.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'release', 'm2b-build');
const PRODUCT = 'SSH Remote Studio';
const results = [];
const exceptions = [];
const consoleErrors = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function powershell(script) {
  const encoded = Buffer.from("$ProgressPreference='SilentlyContinue'\n$ErrorActionPreference='Stop'\n" + script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || `PowerShell exited ${r.status}`);
  return r.stdout.trim();
}

function installedState() {
  return JSON.parse(powershell(`
    $ProgressPreference='SilentlyContinue'
    $items = @(Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall | Where-Object { $_.GetValue('DisplayName') -like '${PRODUCT}*' } | ForEach-Object {
      [pscustomobject]@{ Key=$_.PSChildName; DisplayName=$_.GetValue('DisplayName'); UninstallString=$_.GetValue('UninstallString') }
    })
    $w = New-Object -ComObject WScript.Shell
    $paths = @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\${PRODUCT}.lnk", "$env:USERPROFILE\\Desktop\\${PRODUCT}.lnk")
    $links = @($paths | ForEach-Object {
      $s = $w.CreateShortcut($_)
      [pscustomobject]@{ Path=$_; Exists=(Test-Path -LiteralPath $_); Target=$s.TargetPath; Arguments=$s.Arguments }
    })
    [pscustomobject]@{ Registry=$items; Shortcuts=$links } | ConvertTo-Json -Depth 5 -Compress
  `));
}

function processIntegrity(pid) {
  return JSON.parse(powershell(`
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class SrsToken {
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
    @{ Sid=[SrsToken]::IntegritySid(${pid}) } | ConvertTo-Json -Compress
  `));
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function targets(port) {
  const deadline = Date.now() + 20000;
  let last;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) { last = e; }
    await sleep(100);
  }
  throw last || new Error('CDP target timeout');
}

class Cdp {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket failed')); }, { once: true });
    });
    const cdp = new Cdp(ws);
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        exceptions.push(msg.params.exceptionDetails);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, 15000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { this.ws.close(); }
}

async function main() {
  const state = installedState();
  check('HKCU uninstall entry exists', state.Registry.length === 1, state.Registry);
  check('Start Menu shortcut targets installed EXE', state.Shortcuts[0].Exists && /Programs\\SSH Remote Studio\\SSH Remote Studio\.exe$/i.test(state.Shortcuts[0].Target), state.Shortcuts[0]);
  check('Desktop shortcut targets installed EXE', state.Shortcuts[1].Exists && state.Shortcuts[1].Target === state.Shortcuts[0].Target, state.Shortcuts[1]);

  const exe = state.Shortcuts[0].Target;
  const uninstaller = path.join(path.dirname(exe), `Uninstall ${PRODUCT}.exe`);
  const installDir = path.dirname(exe);
  check('installed payload exists', fs.existsSync(exe) && fs.existsSync(uninstaller));
    const installedVersion = powershell(`(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`);
    check('installed app version is 0.3.1', /^0\.3\.1(?:\.0)?$/.test(installedVersion), installedVersion);

  const port = await freePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-installed-accept-'));
  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`, '--disable-features=CalculateNativeWinOcclusion'], {
    cwd: installDir, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', exited = false, exitCode = null, exitSignal = null;
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('exit', (code, signal) => { exited = true; exitCode = code; exitSignal = signal; });

  let cdp;
  try {
    const integrity = processIntegrity(child.pid);
    check('installed process runs at Medium Integrity', integrity.Sid === 'S-1-16-8192', integrity);
    const target = await targets(port);
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(1000);

    const boot = await cdp.eval(`(async()=>({ api:!!window.api, app:!!window.App, title:document.title, version:window.api&&await window.api.app.info().then(x=>x.version), body:document.body&&document.body.innerText.slice(0,200), csp:document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content||'' }))()`);
    check('installed renderer exposes secure API and App', boot.api && boot.app, boot);
    check('installed renderer reports app version', boot.version === '0.3.1', boot.version);
    check('installed renderer enforces minimal CSP', boot.csp.includes("default-src 'self'") && boot.csp.includes("script-src 'self'"), boot.csp);

    const ipc = await cdp.eval(`(async()=>{await window.api.settings.set('acceptance.probe','medium-ipc-ok');const value=await window.api.settings.get('acceptance.probe');const state=await window.api.window.state();return {value,state};})()`);
    check('installed IPC settings round-trip works', ipc.value === 'medium-ipc-ok', ipc);
    await cdp.eval(`App.setMini(true)`);
    await sleep(250);
    const mini = await cdp.eval(`({mini:document.body.classList.contains('mini'),visible:!document.getElementById('mini').hidden})`);
    check('installed mini mode is user-visible', mini.mini && mini.visible, mini);
    await cdp.eval(`App.setMini(false)`);
    await sleep(250);

    await sleep(5000);
    check('installed window remained stable for five seconds', !exited && exceptions.length === 0 && consoleErrors.length === 0, { exceptions, consoleErrors });
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const screenshot = path.join(OUT, 'screenshot-installed-medium.png');
    fs.writeFileSync(screenshot, Buffer.from(shot.data, 'base64'));
    check('installed window screenshot captured', fs.statSync(screenshot).size > 1000, screenshot);
    await cdp.send('Browser.close').catch(() => {});
    cdp.close();
    cdp = null;
    const deadline = Date.now() + 20000;
    while (!exited && Date.now() < deadline) await sleep(100);
    check('WM_CLOSE/browser close exits normally', exited && exitCode === 0, { exited, exitCode, exitSignal, stderr });
  } finally {
    if (cdp) cdp.close();
    if (!exited) {
      try { child.kill(); } catch {}
      await sleep(500);
    }
    const summary = {
      product: PRODUCT, version: '0.3.1', date: new Date().toISOString(), installDir, exe,
      exeSha256: sha256(exe), process: { exited, exitCode, exitSignal }, stdout, stderr,
      results, userData,
    };
    fs.writeFileSync(path.join(OUT, 'installed-medium-acceptance.json'), JSON.stringify(summary, null, 2));
  }
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
