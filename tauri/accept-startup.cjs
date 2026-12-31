'use strict';

// Isolated Tauri startup acceptance using the EXE-relative startup-data tree.
// The harness never resets the real user profile and removes the test data tree.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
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

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Reproducible binary payloads for byte-exact upload/download assertions.
function deterministicBytes(size, seed) {
  const buffer = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 31 + seed) & 0xff;
  return buffer;
}

function fmtBytesForEvidence(value) {
  if (!value && value !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let amount = value;
  while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index += 1; }
  return `${index === 0 ? amount : amount.toFixed(1)} ${units[index]}`;
}

function fmtTimeForEvidence(value) {
  if (!value) return '';
  const date = new Date(value);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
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

// Poll the fixture's reported terminal state (PTY request, last window-change,
// shell count) until the predicate holds. This is the server-side evidence that
// the client's PTY/shell/resize calls actually crossed SSH.
async function waitFixture(fixtureRef, predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      last = (await fixtureRef.request('terminal-state', 'terminal-state', 5000)).terminal;
      if (predicate(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for fixture ${label}; last=${JSON.stringify(last)}`
    + (lastError ? `; error=${lastError.message}` : ''));
}

// Feed bytes into the focused xterm pane. This is xterm's own input entry point
// (the same `onData` path a keystroke takes) because WebView2 drops CDP
// `Input.dispatchKeyEvent` keydowns in this window (verified in the first run:
// the terminal was focused but no byte reached the shell). The app-level
// shortcut guard is still checked with real DOM KeyboardEvents at the document
// level, so Ctrl+N/Ctrl+M interception remains covered.
async function terminalInput(cdp, id, data) {
  await cdp.evaluate(`(() => {
    const pane = App.terminal.panes.get(${JSON.stringify(id)});
    if (!pane || !pane.term) throw new Error('terminal pane is missing');
    pane.term.focus();
    pane.term.paste(${JSON.stringify(data)});
    return true;
  })()`);
}

async function startFixture() {
  const child = spawn(process.execPath, [path.join(__dirname, 'smoke-server.js')], {
    cwd: path.resolve(__dirname, '..'),
    windowsHide: true,
    // The fixture's control channel ends the authenticated client on
    // `disconnect`, which is how a real server-side close is reproduced.
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { if (stderr.length < 32768) stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  // Keep reading after the endpoint line: the fixture answers control queries
  // (terminal-state, remote-state) on stdout with one JSON object per line.
  const waiters = new Map();
  lines.on('line', (text) => {
    let payload;
    try { payload = JSON.parse(text); } catch { return; }
    const queue = payload && payload.type ? waiters.get(payload.type) : null;
    if (!queue || queue.length === 0) return;
    const waiter = queue.shift();
    if (queue.length === 0) waiters.delete(payload.type);
    clearTimeout(waiter.timer);
    waiter.resolve(payload);
  });
  try {
    const [line] = await once(lines, 'line');
    const endpoint = JSON.parse(line);
    if (!endpoint.host || !endpoint.port || !endpoint.echoPort || !endpoint.root || !endpoint.userPrivateKey) {
      throw new Error(`Invalid smoke fixture endpoint; stderr=${stderr}`);
    }
    // The ProxyJump stages need two independent hop servers (each with its own
    // username, password, root and host key), so a fixture without them is not
    // a usable acceptance environment.
    if (!Array.isArray(endpoint.jumps) || endpoint.jumps.length !== 2
      || endpoint.jumps.some((hop) => !hop.host || !hop.port || !hop.username || !hop.password
        || !hop.root || !hop.userPrivateKey)) {
      throw new Error(`Invalid smoke fixture jump endpoints; stderr=${stderr}`);
    }
    return { child, endpoint, stderr: () => stderr,
      send: (line) => { if (child.stdin && !child.stdin.destroyed) child.stdin.write(`${line}\n`); },
      // Send one control command and resolve with the matching JSON response.
      // Used by the terminal stage to read the PTY size and shell count that
      // the fixture actually observed over SSH.
      request: (line, type, timeoutMs = 20000) => new Promise((resolve, reject) => {
        const queue = waiters.get(type) || [];
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const current = waiters.get(type) || [];
            const index = current.indexOf(waiter);
            if (index >= 0) current.splice(index, 1);
            if (current.length === 0) waiters.delete(type);
            reject(new Error(`Fixture ${type} response timed out`));
          }, timeoutMs),
        };
        queue.push(waiter);
        waiters.set(type, queue);
        if (!child.stdin || child.stdin.destroyed) {
          clearTimeout(waiter.timer);
          reject(new Error('Fixture stdin is closed'));
          return;
        }
        child.stdin.write(`${line}\n`);
      }) };
  } catch (error) {
    child.kill();
    throw error;
  }
}

function autoStartValue() {
  const output = powerShell(`$v = Get-ItemPropertyValue -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'SSHRemoteStudio' -ErrorAction SilentlyContinue; if ($null -eq $v) { @{ exists = $false } | ConvertTo-Json -Compress } else { @{ exists = $true; value = $v } | ConvertTo-Json -Compress }`);
  return JSON.parse(output);
}

function restoreAutoStart(previous) {
  if (previous.exists) {
    powerShell(`New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'SSHRemoteStudio' -Value '${String(previous.value).replace(/'/g, "''")}' -PropertyType String -Force | Out-Null`);
  } else {
    powerShell(`$key = Get-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue; if ($null -ne $key -and $key.GetValueNames() -contains 'SSHRemoteStudio') { Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'SSHRemoteStudio' }; exit 0`);
  }
}

function echoThrough(port, payload = 'poc\n') {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Forward echo timed out')); }, 10000);
    let received = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(payload));
    socket.on('data', (chunk) => {
      received += chunk;
      if (received.length >= payload.length) {
        clearTimeout(timer);
        socket.end();
        resolve(received);
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function probeTcp(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (connected, error = null) => {
      socket.destroy();
      resolve({ connected, error: error ? { code: error.code || null, message: error.message } : null });
    };
    socket.setTimeout(timeoutMs, () => finish(false, new Error('TCP probe timed out')));
    socket.once('connect', () => finish(true));
    socket.once('error', (error) => finish(false, error));
  });
}

async function rebindTcp(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { rebound: true, port: address.port, host: address.address };
}

// Minimal unauthenticated SOCKS5 client for the dynamic (-D) acceptance
// stage. It mirrors what a real consumer does: greeting with the no-auth
// method, CONNECT to an IPv4 target, then payload relay. The caller asserts
// the reply code and the echoed bytes, so a listener that accepts TCP but
// cannot dial through the session fails the check.
function socks5Echo(port, targetHost, targetPort, payload = 'poc\n') {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SOCKS5 proxy timed out')); }, 10000);
    const fail = (error) => { clearTimeout(timer); socket.destroy(); reject(error); };
    const octets = targetHost.split('.').map(Number);
    if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`SOCKS5 target must be an IPv4 address, got ${targetHost}`));
      return;
    }
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    let method = null;
    let replyCode = null;
    let echo = '';
    socket.on('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
    socket.on('error', fail);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const version = buffer[0];
        method = buffer[1];
        buffer = buffer.subarray(2);
        if (version !== 0x05 || method !== 0x00) {
          fail(new Error(`SOCKS5 greeting failed: version=${version} method=${method}`));
          return;
        }
        stage = 'reply';
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.from(octets),
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])]));
      }
      if (stage === 'reply') {
        if (buffer.length < 10) return;
        replyCode = buffer[1];
        buffer = buffer.subarray(10);
        if (replyCode !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT refused with reply ${replyCode}`));
          return;
        }
        stage = 'payload';
        socket.write(payload);
      }
      if (stage === 'payload' && buffer.length > 0) {
        echo += buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        if (echo.length >= payload.length) {
          clearTimeout(timer);
          socket.end();
          resolve({ method, replyCode, echo });
        }
      }
    });
  });
}

// Closed listeners answer with ECONNREFUSED; a stop that only removed the row
// would keep accepting, so the caller also proves the port can be rebound.
async function probeClosed(port, attempts = 5) {
  let last = null;
  for (let index = 0; index < attempts; index += 1) {
    last = await probeTcp(port);
    if (last.connected === false && last.error?.code === 'ECONNREFUSED') return last;
    await sleep(200);
  }
  return last;
}

async function forwardTrafficSample(cdp, connectionId, forwardId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let sample = null;
  while (Date.now() < deadline) {
    sample = await cdp.evaluate(`(async () => {
      const forwards = await window.api.forward.list(${JSON.stringify(connectionId)});
      const forward = forwards.find((item) => item.id === ${JSON.stringify(forwardId)});
      return forward ? { status: forward.status, bytesUp: forward.bytesUp, bytesDown: forward.bytesDown,
        connections: forward.connections } : null;
    })()`);
    if (sample && sample.bytesUp >= 4 && sample.bytesDown >= 4) break;
    await sleep(100);
  }
  return sample;
}

// config.json is written by the product, not by this harness, so a check that
// observes a settings write-through polls the file instead of assuming the
// write landed before the IPC call resolved.
async function waitForConfigValue(file, predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { last = null; }
    if (last && predicate(last)) return last;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}; last config=${JSON.stringify(last && last.connections
    ? last.connections.map((item) => ({ id: item.id, restoreForwards: item.restoreForwards,
      forwards: (item.forwards || []).length })) : last)}`);
}

async function persistentForwardTraffic(port, payloads, cdp, connectionId, forwardId) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setEncoding('utf8');
  let received = '';
  let socketError = null;
  socket.on('data', (chunk) => { received += chunk; });
  socket.on('error', (error) => { socketError = error; });
  const rounds = [];
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Persistent forward connection timed out')), 10000);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
    });
    let previous = null;
    for (let index = 0; index < payloads.length; index += 1) {
      const payload = payloads[index];
      socket.write(payload);
      const deadline = Date.now() + 10000;
      while (received.length < payloads.slice(0, index + 1).join('').length && Date.now() < deadline && !socketError) {
        await sleep(25);
      }
      if (socketError) throw socketError;
      if (received !== payloads.slice(0, index + 1).join('')) throw new Error(`Persistent echo mismatch at round ${index + 1}`);
      const sample = await cdp.evaluate(`(async () => {
        const forwards = await window.api.forward.list(${JSON.stringify(connectionId)});
        const forward = forwards.find((item) => item.id === ${JSON.stringify(forwardId)});
        const sessions = await window.api.session.status();
        return { forward: forward ? { status: forward.status, bytesUp: forward.bytesUp,
          bytesDown: forward.bytesDown, connections: forward.connections } : null,
          session: sessions.find((item) => item.id === ${JSON.stringify(connectionId)}) || null };
      })()`);
      if (!sample.forward || sample.forward.status !== 'active' || sample.forward.connections < 1
        || sample.session?.state !== 'connected' || socket.destroyed || socket.readableEnded) {
        throw new Error(`Forward/session/socket was not live at round ${index + 1}: ${JSON.stringify(sample)}`);
      }
      if (previous && (sample.forward.bytesUp <= previous.bytesUp || sample.forward.bytesDown <= previous.bytesDown)) {
        throw new Error(`Forward counters did not grow at round ${index + 1}`);
      }
      rounds.push({ round: index + 1, payloadBytes: Buffer.byteLength(payload), receivedBytes: received.length,
        socketOpen: !socket.destroyed && !socket.readableEnded, ...sample });
      previous = sample.forward;
    }
    return { socketOpenAtEnd: !socket.destroyed && !socket.readableEnded, rounds };
  } finally {
    socket.destroy();
  }
}

function deleteCredentialTarget(target) {
  // cmdkey only accepts the colon form for deletion; the space-separated form
  // prints its usage help and still exits 0 without deleting anything.
  const child = spawnSync('cmdkey.exe', [`/delete:${target}`], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return { target, status: child.status, output: `${child.stdout || ''}${child.stderr || ''}`.trim() };
}

// A ProxyJump hop pins its host key under the same reserved name the product
// uses, and the product refuses to expose reserved names through its credential
// commands. The harness therefore prepares/removes a tampered hop pin through
// the Windows credential vault directly (cmdkey), which is exactly the state a
// real key change leaves behind.
function writeHostKeyTarget(target, value) {
  const child = spawnSync('cmdkey.exe', [`/generic:${target}`, '/user:hostkey', `/pass:${value}`],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return { target, status: child.status, output: `${child.stdout || ''}${child.stderr || ''}`.trim() };
}

function hostKeyTargetListed(target) {
  const child = spawnSync('cmdkey.exe', [`/list:${target}`], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const output = String(child.stdout || '');
  // cmdkey echoes "<target> ... credentials:" in its header even when the
  // vault holds no such entry ("* NONE *"), so a plain substring test always
  // looks positive. A stored entry repeats the target on its own "Target:"/
  // "目标:" line, so require the second occurrence instead of the header.
  const occurrences = output.split(target).length - 1;
  return { target, status: child.status, listed: occurrences >= 2, output: output.trim() };
}

function hostKeyTargetName(host, port) {
  return `srs-tauri-internal:hostkey:v1:${String(host).trim().toLowerCase()}:${port}`;
}

// Mirrors store::jump_identity: sha256(lowercased username@canonical host:port)
// truncated to its first 16 bytes, hex encoded. Hop credentials are addressed
// by this identity, so the harness can prove a hop secret was removed.
function jumpSecretIdentity(host, username, port) {
  const canonical = `${String(username).trim().toLowerCase()}@${String(host).trim().toLowerCase()}:${port}`;
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function jumpCredentialName(connectionId, host, username, port, field) {
  return `srs-tauri:connection:${connectionId}:jump:${jumpSecretIdentity(host, username, port)}:${field}`;
}

// A UI stage runs on whichever session is active, so a stage that must prove
// the ProxyJump chain has to bind to the jump profile id explicitly. This
// probe records the renderer's active id and every session state so a failed
// stage still shows whether it sampled the wrong session.
async function sessionBinding(instance) {
  try {
    return await instance.evaluate(`(async () => ({
      activeId: window.App ? App.state.activeId : null,
      sessions: (await window.api.session.status()).map((item) => ({ id: item.id, state: item.state })),
      uiStates: Object.fromEntries(Object.entries((window.App && App.state.sessions) || {})
        .map(([key, value]) => [key, value && value.state])),
    }))()`);
  } catch (error) {
    return { activeId: null, sessions: [], uiStates: {},
      error: String(error && error.message != null ? error.message : error) };
  }
}

function findFile(root, name) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    } else if (entry.name === name) return full;
  }
  return null;
}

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
          && target.title === 'SSH Remote Studio');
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
    this.cdpErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connection timed out')), 10000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket connection failed')); }, { once: true });
    });
    this.ws.addEventListener('message', (event) => this.onMessage(event));
    // A page target can disappear between a command and its reply (for example
    // after WM_CLOSE). Rejecting the pending promises keeps the acceptance
    // cleanup from waiting forever on a closed socket.
    this.ws.addEventListener('close', () => this.rejectPending('CDP connection closed'));
    this.ws.addEventListener('error', () => this.rejectPending('CDP connection error'));
  }

  isOpen() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  rejectPending(message) {
    for (const { reject } of this.pending.values()) reject(new Error(message));
    this.pending.clear();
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
    if (!this.isOpen()) return Promise.reject(new Error('CDP connection is not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  async evaluate(expression) {
    let timer = null;
    try {
      const result = await Promise.race([
        this.send('Runtime.evaluate', {
          expression, awaitPromise: true, returnByValue: true, userGesture: true,
        }),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('CDP evaluate timed out after 120s')), 120000);
        }),
      ]);
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      }
      return result.result.value;
    } catch (error) {
      this.cdpErrors.push({ at: new Date().toISOString(), expression: expression.slice(0, 500), error: String(error) });
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Real key events for the terminal. xterm reads keydown on its hidden
  // textarea, so synthetic KeyboardEvent objects would bypass the keyboard
  // path; CDP dispatches at the browser input level instead.
  async pressKey(key, { code = null, keyCode = 0, text = '', modifiers = 0 } = {}) {
    const base = {
      key,
      code: code || key,
      windowsVirtualKeyCode: keyCode || undefined,
      nativeVirtualKeyCode: keyCode || undefined,
      modifiers,
    };
    await this.send('Input.dispatchKeyEvent', {
      ...base, type: text ? 'keyDown' : 'rawKeyDown', text, unmodifiedText: text,
    });
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  async typeText(value) {
    for (const character of value) {
      if (character === '\r') {
        await this.pressKey('Enter', { code: 'Enter', keyCode: 13, text: '\r' });
      } else if (character === ' ') {
        await this.pressKey(' ', { code: 'Space', keyCode: 32, text: ' ' });
      } else {
        await this.pressKey(character, {
          code: /[a-z]/i.test(character) ? `Key${character.toUpperCase()}` : undefined,
          keyCode: character.toUpperCase().charCodeAt(0),
          text: character,
        });
      }
    }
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
    cdpErrors: [],
    stdout: '',
    stderr: '',
    exit: null,
    passed: false,
  };
  let child;
  let cdp;
  let secondCdp;
  let fixture;
  let secondFixture;
  // Started only for the delete-after-reap stage, so dropping its client
  // cannot disturb the sessions the earlier stages depend on.
  let thirdFixture = null;
  let tempKeyDir = null;
  let tempUploadDir = null;
  let jumpUploadDir = null;
  let localFilesRoot = null;
  let localFilesWin = null;
  let localFilesVirt = null;
  // Profiles created by the ProxyJump stages. The main scope keeps them for the
  // cleanup block, which runs even when a stage threw.
  const jumpProfileIds = [];
  let jumpUploadFile = null;
  const downloadDir = path.join(evidenceDir, 'downloads');
  let previousAutoStart;
  let heldDeletionSocket = null;
  try {
    fixture = await startFixture();
    // A second, independent fixture on another ephemeral port proves that
    // "Save & connect" re-authenticates against the edited profile instead of
    // reusing the existing transport. Its root carries a marker the first
    // fixture does not have.
    secondFixture = await startFixture();
    fs.writeFileSync(path.join(fixture.endpoint.root, 'first-target-marker.txt'), 'fixture A root\n');
    fs.writeFileSync(path.join(secondFixture.endpoint.root, 'second-target-marker.txt'), 'fixture B root\n');
    fs.writeFileSync(path.join(fixture.endpoint.root, 'ui.md'), '# Tauri UI\n\n```mermaid\ngraph LR\n  A[SSH] --> B[SFTP]\n```\n');
    // A 9 MiB fixture file sits between the 8 MiB default text cap and the
    // 20 MiB hard cap, so only a read that honours maxBytes can succeed.
    const largeBytes = 9 * 1024 * 1024;
    const largeBuffer = Buffer.allocUnsafe(largeBytes);
    for (let index = 0; index < largeBytes; index += 1) largeBuffer[index] = (index * 31 + 7) & 0xff;
    fs.writeFileSync(path.join(fixture.endpoint.root, 'large-9mib.bin'), largeBuffer);
    const largeHeadBase64 = largeBuffer.subarray(0, 48).toString('base64');
    const largeTailBase64 = largeBuffer.subarray(largeBytes - 48).toString('base64');
    // Opened through the UI first, then changed behind the editor's back to
    // exercise the expectedMtime conflict path.
    const conflictInitial = 'conflict baseline from fixture\n';
    fs.writeFileSync(path.join(fixture.endpoint.root, 'conflict.txt'), conflictInitial);
    const configuredHomeDir = '/workspace/project';
    const configuredHomeFs = path.join(fixture.endpoint.root, ...configuredHomeDir.slice(1).split('/'));
    fs.mkdirSync(configuredHomeFs, { recursive: true });
    fs.writeFileSync(path.join(configuredHomeFs, 'nested-note.txt'), 'nested home file\n');
    result.fixture = { host: fixture.endpoint.host, port: fixture.endpoint.port,
      username: fixture.endpoint.username, echoPort: fixture.endpoint.echoPort,
      // Hop credentials stay out of the evidence; the hosts/ports/usernames
      // identify the chain and the assertions read the live endpoint object.
      jumps: fixture.endpoint.jumps.map((hop) => ({ host: hop.host, port: hop.port,
        username: hop.username, root: hop.root })),
      configuredHomeDir, configuredHomeFile: `${configuredHomeDir}/nested-note.txt`,
      rsaKeyPresent: typeof fixture.endpoint.rsaUserPrivateKey === 'string'
        && fixture.endpoint.rsaUserPrivateKey.includes('PRIVATE KEY'),
      largeFile: '/large-9mib.bin', largeBytes, conflictFile: '/conflict.txt', conflictInitial,
      firstMarker: '/first-target-marker.txt',
      second: { host: secondFixture.endpoint.host, port: secondFixture.endpoint.port,
        username: secondFixture.endpoint.username, marker: '/second-target-marker.txt' } };
    previousAutoStart = autoStartValue();
    result.autoStartBefore = previousAutoStart;
    const env = {
      ...process.env,
      RUST_BACKTRACE: '1',
      // Downloads must land inside this run's evidence tree instead of the real
      // user Downloads folder, so byte-level assertions never touch user data.
      SRS_DOWNLOAD_DIR: downloadDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort}`,
    };
    delete env.WEBVIEW2_USER_DATA_FOLDER;
    delete env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER;
    result.downloadDir = downloadDir;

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
      && result.process.mainWindowTitle === 'SSH Remote Studio' && result.process.responding;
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
        hasApp: !!window.App && Array.isArray(window.App.state.connections),
        hasBridge: !!window.api && typeof window.api.session.connect === 'function',
        hasSidebar: !!document.getElementById('conn-list'),
        hasEditor: !!document.getElementById('editor'),
        hasPorts: !!document.getElementById('ports-body'),
        hasMini: !!document.getElementById('mini'),
        hasInvoke: typeof window.__TAURI_INTERNALS__?.invoke === 'function',
        inlineScriptNodes: document.querySelectorAll('script:not([src])').length,
        inlineStyleAttributes: document.querySelectorAll('[style]').length };
    })()`);
    result.dom = dom;
    result.checks.frontendReady = dom.hasInvoke && dom.hasApp && dom.hasBridge && dom.hasSidebar
      && dom.hasEditor && dom.hasPorts && dom.hasMini && dom.h1 === 'SSH Remote Studio';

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
    result.checks.contractRoundTrip = ipc.app.productName === 'SSH Remote Studio'
      && ipc.contract.schemaVersion === 1
      && ipc.contract.commands.includes('credential_set')
      && ipc.contract.events.every((event) => event.status === 'reserved');

    // Local-terminal startup baseline: no activeSessions means the app now
    // opens the local shell instead of the welcome page. Assert that view, then
    // close it so the existing SSH stages start from the welcome baseline.
    const localStartup = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label, timeout = 30000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      await wait(() => App.state.localActive && App.terminal.hosts.has('local'), 'local startup');
      const host = App.terminal.hosts.get('local');
      const pane = host && host.activeId ? App.terminal.panes.get(host.activeId) : null;
      await wait(() => !!pane && pane.status === 'ready' && !!pane.backendId, 'local shell ready');
      const entry = document.getElementById('local-term-entry');
      const er = entry.getBoundingClientRect();
      const filesTab = document.querySelector('.tab[data-tab="files"]');
      const portsTab = document.querySelector('.tab[data-tab="ports"]');
      return {
        localActive: App.state.localActive, activeId: App.state.activeId,
        workspaceHidden: document.getElementById('workspace').hidden,
        welcomeHidden: document.getElementById('welcome').hidden,
        workspaceLocal: document.getElementById('workspace').classList.contains('local'),
        entryVisible: er.width > 0 && er.height > 0,
        entryActive: entry.classList.contains('active'),
        entryCurrent: entry.getAttribute('aria-current'),
        filesDisplay: getComputedStyle(filesTab).display,
        portsDisplay: getComputedStyle(portsTab).display,
        tabOrder: [...document.querySelectorAll('#tabbar .tab')].map((tab) => tab.dataset.tab),
        activeTab: (document.querySelector('#tabbar .tab.active') || {}).dataset?.tab || null,
        paneStatus: pane.status, paneBackend: pane.backendId, paneHost: pane.hostId,
        sshSessions: Object.keys(App.state.sessions).length,
        sshPanes: [...App.terminal.panes.values()].filter((item) => item.hostId !== 'local').length,
        closeLabel: document.getElementById('btn-disconnect-label').textContent,
      };
    })()`);
    result.localStartup = localStartup;
    result.checks.localStartupEntry = localStartup.localActive === true && localStartup.activeId === null
      && localStartup.workspaceHidden === false && localStartup.welcomeHidden === true
      && localStartup.workspaceLocal === true && localStartup.entryVisible === true
      && localStartup.entryActive === true && localStartup.entryCurrent === 'true'
      && localStartup.filesDisplay !== 'none' && localStartup.portsDisplay === 'none'
      && localStartup.tabOrder.join(',') === 'terminal,files,ports'
      && localStartup.activeTab === 'terminal' && localStartup.paneStatus === 'ready'
      && !!localStartup.paneBackend && localStartup.paneHost === 'local'
      && localStartup.sshSessions === 0 && localStartup.sshPanes === 0
      && !!localStartup.closeLabel;
    const localShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const localShotPath = path.join(evidenceDir, 'window-local-startup.png');
    fs.writeFileSync(localShotPath, Buffer.from(localShot.data, 'base64'));
    result.localStartupScreenshot = localShotPath;

    // Local file page: create/write/read back/rename/delete a test file using
    // the real toolbar and prompts, then leave the existing close-local stage
    // to return to the welcome page.
    localFilesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-accept-local-files-'));
    localFilesWin = localFilesRoot.replace(/\\/g, '/');
    localFilesVirt = '/' + localFilesWin;
    const localFileVirt = localFilesVirt + '/accept-local.txt';
    const localFileRenamedVirt = localFilesVirt + '/accept-local-renamed.txt';
    const localFiles = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('.tab[data-tab="files"]').click();
      await wait(() => !document.getElementById('view-files').hidden && App.files._treeTargetId === 'local', 'local files view');
      const input = document.getElementById('path-input');
      input.value = ${JSON.stringify(localFilesWin)};
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(() => App.state.cwd === ${JSON.stringify(localFilesVirt)}, 'local files cwd');
      await wait(() => document.getElementById('path-input').value === ${JSON.stringify(localFilesWin)}, 'local files display');
      const display = document.getElementById('path-input').value;
      document.getElementById('btn-new-file').click();
      await wait(() => !document.getElementById('modal-overlay').hidden, 'new local file modal');
      const promptInput = document.querySelector('#modal input[type="text"]');
      if (!promptInput) throw new Error('new local file prompt input missing');
      promptInput.value = 'accept-local.txt';
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
      [...document.querySelectorAll('#modal .modal-foot button')].pop().click();
      await wait(() => App.state.openFile && App.state.openFile.path === ${JSON.stringify(localFileVirt)}, 'new local file opened');
      const editor = document.getElementById('editor');
      editor.value = 'accept local content';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-save').click();
      await wait(async () => {
        const data = await window.api.fs.read('local', ${JSON.stringify(localFileVirt)});
        return data && data.content === 'accept local content';
      }, 'local file content');
      await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(localFileVirt)}) + '"]'), 'local file row');
      const createdRow = document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(localFileVirt)}) + '"]');
      createdRow.click();
      await wait(() => App.state.selectedEntry && App.state.selectedEntry.path === ${JSON.stringify(localFileVirt)}, 'local file selected');
      document.getElementById('btn-rename').click();
      await wait(() => !document.getElementById('modal-overlay').hidden, 'local rename modal');
      const renameInput = document.querySelector('#modal input[type="text"]');
      if (!renameInput) throw new Error('local rename prompt input missing');
      renameInput.value = 'accept-local-renamed.txt';
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
      [...document.querySelectorAll('#modal .modal-foot button')].pop().click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'local rename closed');
      await wait(async () => {
        const list = await window.api.fs.list('local', ${JSON.stringify(localFilesVirt)});
        return list.entries.some((entry) => entry.name === 'accept-local-renamed.txt')
          && !list.entries.some((entry) => entry.name === 'accept-local.txt');
      }, 'local renamed on disk');
      await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(localFileRenamedVirt)}) + '"]'), 'local renamed row');
      const renamedRow = document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(localFileRenamedVirt)}) + '"]');
      renamedRow.click();
      await wait(() => App.state.selectedEntry && App.state.selectedEntry.path === ${JSON.stringify(localFileRenamedVirt)}, 'local renamed selected');
      document.getElementById('btn-delete').click();
      await wait(() => !document.getElementById('modal-overlay').hidden, 'local delete modal');
      [...document.querySelectorAll('#modal .modal-foot button')].pop().click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'local delete closed');
      await wait(async () => {
        const list = await window.api.fs.list('local', ${JSON.stringify(localFilesVirt)});
        return !list.entries.some((entry) => entry.name === 'accept-local-renamed.txt');
      }, 'local deleted on disk');
      return { cwd: App.state.cwd, display, created: true, content: 'accept local content', renamed: true, deleted: true };
    })()`);
    result.localFiles = localFiles;
    result.checks.localFilesRoundTrip = localFiles.cwd === localFilesVirt
      && localFiles.display === localFilesWin
      && localFiles.created === true && localFiles.content === 'accept local content'
      && localFiles.renamed === true && localFiles.deleted === true;
    const localFilesShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const localFilesShotPath = path.join(evidenceDir, 'window-local-files.png');
    fs.writeFileSync(localFilesShotPath, Buffer.from(localFilesShot.data, 'base64'));
    result.localFilesScreenshot = localFilesShotPath;
    try { fs.rmSync(localFilesRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    result.localFilesCleanup = { dir: localFilesRoot, removed: !fs.existsSync(localFilesRoot) };

    const localClosed = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label, timeout = 15000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.getElementById('btn-disconnect').click();
      await wait(() => !App.state.localActive && document.getElementById('workspace').hidden, 'local close');
      const entry = document.getElementById('local-term-entry');
      return {
        localActive: App.state.localActive,
        workspaceHidden: document.getElementById('workspace').hidden,
        welcomeHidden: document.getElementById('welcome').hidden,
        localHost: App.terminal.hosts.has('local'),
        localPanes: [...App.terminal.panes.values()].filter((item) => item.hostId === 'local').length,
        entryVisible: entry.getBoundingClientRect().width > 0,
        entryActive: entry.classList.contains('active'),
      };
    })()`);
    result.localStartupClosed = localClosed;
    result.checks.localStartupClosed = localClosed.localActive === false
      && localClosed.workspaceHidden === true && localClosed.welcomeHidden === false
      && localClosed.localHost === false && localClosed.localPanes === 0
      && localClosed.entryVisible === true && localClosed.entryActive === false;

    const shellInteraction = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('#lang-switch [data-lang="en"]').click();
      await wait(() => getLang() === 'en', 'English language');
      document.getElementById('theme-btn').click();
      const daylight = [...document.querySelectorAll('#theme-menu button')].find((button) => /Daylight/i.test(button.textContent));
      if (!daylight) throw new Error('Daylight theme option missing');
      daylight.click();
      await wait(async () => (await window.api.settings.get('ui.theme')) === 'daylight', 'theme persistence');
      // B2 is complete: the five file operations are live controls, so their
      // titles carry only the localized base text and none of them is disabled.
      const fileOperationIds = ['btn-new-dir', 'btn-upload', 'btn-download', 'btn-rename', 'btn-delete'];
      const fileOperations = fileOperationIds.map((id) => ({ id, disabled: document.getElementById(id).disabled,
        title: document.getElementById(id).title, base: t(document.getElementById(id).dataset.i18nTitle),
        b2Suffix: /B2/.test(document.getElementById(id).title) }));
      document.getElementById('btn-add-conn').click();
      const modal = document.getElementById('modal');
      const policies = [...modal.querySelectorAll('select option')].map((option) => option.value);
      const authLabels = [...modal.querySelectorAll('.radio-row label')].map((label) => label.textContent.trim());
      const acceptLabel = [...modal.querySelectorAll('option')].find((option) => option.value === 'accept')?.textContent || null;
      document.querySelector('#modal-overlay').click();
      return { lang: getLang(), theme: document.documentElement.dataset.theme, fileOperations, policies, authLabels, acceptLabel };
    })()`);
    result.shellInteraction = shellInteraction;
    result.checks.bilingualThemeInteraction = shellInteraction.lang === 'en' && shellInteraction.theme === 'daylight';
    result.checks.authAndHostKeyControls = shellInteraction.authLabels.includes('Private key')
      && shellInteraction.authLabels.includes('Agent') && shellInteraction.policies.includes('strict')
      && shellInteraction.policies.includes('tofu') && shellInteraction.policies.includes('accept')
      && /changed keys/i.test(shellInteraction.acceptLabel);
    // Real B2 contract: the file toolbar is usable, its titles are the plain
    // localized text, and no "B2 pending" suffix survives anywhere on them.
    result.checks.fileOperationsEnabled = shellInteraction.fileOperations.length === 5
      && shellInteraction.fileOperations.every((item) => item.disabled === false
        && item.b2Suffix === false && !!item.base && item.title === item.base);

    const diagnosticsBeforeConnection = { exceptions: cdp.exceptions.length, cdpErrors: cdp.cdpErrors.length };
    const connectionInteraction = await cdp.evaluate(`(async () => {
      const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.getElementById('btn-add-conn').click();
      const modal = document.getElementById('modal');
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      const configuredHomeDir = ${JSON.stringify(configuredHomeDir)};
      const values = ['B145 UI password', endpoint.host, endpoint.username, configuredHomeDir, ''];
      textInputs.forEach((input, index) => { if (values[index] !== undefined) input.value = values[index]; });
      modal.querySelector('input[type="number"]').value = String(endpoint.port);
      modal.querySelector('input[type="password"]').value = 'testpass';
      const save = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save & connect');
      if (!save) throw new Error('Save & connect button missing');
      save.click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'connection modal close');
      await wait(() => App.state.activeId && App.state.sessions[App.state.activeId]?.state === 'connected', 'password connection');
      const connectionId = App.state.activeId;
      const profile = App.state.connections.find((item) => item.id === connectionId);
      await wait(() => App.state.cwd === configuredHomeDir
        && document.querySelector('.tree-node[data-path="' + CSS.escape(configuredHomeDir + '/nested-note.txt') + '"]'),
      'configured home cwd and tree');
      const initialHome = { cwd: App.state.cwd, pathInput: document.getElementById('path-input').value,
        treePaths: [...document.querySelectorAll('#tree .tree-node')].map((node) => node.dataset.path),
        profileHomeDir: profile.homeDir };
      const navigateInput = async (value) => {
        const input = document.getElementById('path-input');
        input.value = value;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      };
      await navigateInput('~');
      await wait(() => App.state.cwd === '/' && document.querySelector('.tree-node[data-path="/hello.txt"]'), 'tilde navigation');
      const tildeNavigation = { cwd: App.state.cwd, pathInput: document.getElementById('path-input').value,
        hasHello: !!document.querySelector('.tree-node[data-path="/hello.txt"]') };
      await navigateInput('workspace/project');
      await wait(() => App.state.cwd === configuredHomeDir
        && document.querySelector('.tree-node[data-path="' + CSS.escape(configuredHomeDir + '/nested-note.txt') + '"]'),
      'relative navigation');
      const relativeNavigation = { cwd: App.state.cwd, pathInput: document.getElementById('path-input').value,
        hasNested: !!document.querySelector('.tree-node[data-path="' + CSS.escape(configuredHomeDir + '/nested-note.txt') + '"]') };
      await navigateInput('/');
      await wait(() => App.state.cwd === '/' && document.querySelector('.tree-node[data-path="/hello.txt"]'), 'SFTP tree');
      document.querySelector('.tree-node[data-path="/hello.txt"]').click();
      await wait(() => App.state.openFile?.path === '/hello.txt' && document.getElementById('editor').value.includes('hello from test server'), 'open hello.txt');
      const statBeforeSave = await window.api.fs.stat(connectionId, '/hello.txt');
      const metadataBeforeSave = { size: App.state.openFile.size, mtime: App.state.openFile.mtime,
        info: document.getElementById('editor-info').textContent };
      const toastsDuringSave = [];
      const originalToast = App.toast;
      App.toast = (message, options = {}) => {
        toastsDuringSave.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
        return originalToast(message, options);
      };
      const editor = document.getElementById('editor');
      const savedContent = 'hello from Tauri UI expanded acceptance\\n';
      editor.value = savedContent;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      let saveEvaluationError = null;
      try {
        document.getElementById('btn-save').click();
        await wait(() => App.state.openFile && !App.state.openFile.dirty, 'save hello.txt');
      } catch (error) {
        saveEvaluationError = String(error);
        throw error;
      } finally {
        App.toast = originalToast;
      }
      const statAfterSave = await window.api.fs.stat(connectionId, '/hello.txt');
      const metadataAfterSave = { size: App.state.openFile.size, mtime: App.state.openFile.mtime,
        info: document.getElementById('editor-info').textContent, dirty: App.state.openFile.dirty,
        saveEvaluationError };
      document.getElementById('btn-refresh').click();
      await wait(() => document.querySelector('.tree-node[data-path="/ui.md"]'), 'markdown tree entry');
      document.querySelector('.tree-node[data-path="/ui.md"]').click();
      await wait(() => App.state.openFile?.path === '/ui.md' && !document.getElementById('markdown-preview').hidden
        && document.querySelector('#markdown-preview .md-mermaid-view svg'), 'Mermaid preview');
      const previewHeading = document.querySelector('#markdown-preview h1')?.cloneNode(true);
      previewHeading?.querySelector('.md-anchor')?.remove();
      const previewSvg = document.querySelector('#markdown-preview .md-mermaid-view svg');
      const previewNode = previewSvg?.querySelector('.node rect');
      const preview = { heading: previewHeading?.textContent || null,
        svgCount: document.querySelectorAll('#markdown-preview svg').length,
        rawHtml: /<script|<iframe|onerror=/i.test(document.getElementById('markdown-preview').innerHTML),
        mermaidId: previewSvg?.id || null,
        mermaidNodeFill: previewNode ? getComputedStyle(previewNode).fill : null };
      return { connectionId, profile, preview, initialHome, tildeNavigation, relativeNavigation,
        statBeforeSave, statAfterSave, metadataBeforeSave, metadataAfterSave, toastsDuringSave };
    })()`);
    result.connectionInteraction = { connectionId: connectionInteraction.connectionId,
      profile: connectionInteraction.profile, preview: connectionInteraction.preview,
      initialHome: connectionInteraction.initialHome, tildeNavigation: connectionInteraction.tildeNavigation,
      relativeNavigation: connectionInteraction.relativeNavigation, statBeforeSave: connectionInteraction.statBeforeSave,
      statAfterSave: connectionInteraction.statAfterSave, metadataBeforeSave: connectionInteraction.metadataBeforeSave,
      metadataAfterSave: connectionInteraction.metadataAfterSave, toastsDuringSave: connectionInteraction.toastsDuringSave };
    result.checks.passwordConnectionUi = !!connectionInteraction.connectionId
      && connectionInteraction.profile.hasPassword === true
      && !JSON.stringify(connectionInteraction.profile).includes('testpass');
    result.checks.sftpTreeEditSave = connectionInteraction.preview.heading === 'Tauri UI';
    result.checks.markdownMermaidSafePreview = connectionInteraction.preview.svgCount > 0
      && connectionInteraction.preview.rawHtml === false
      && !!connectionInteraction.preview.mermaidId
      && !!connectionInteraction.preview.mermaidNodeFill
      && connectionInteraction.preview.mermaidNodeFill !== 'rgb(0, 0, 0)';
    result.savedHello = fs.readFileSync(path.join(fixture.endpoint.root, 'hello.txt'), 'utf8');
    result.checks.sftpWriteReachedServer = result.savedHello === 'hello from Tauri UI expanded acceptance\n';
    const home = connectionInteraction.initialHome;
    const tilde = connectionInteraction.tildeNavigation;
    const relative = connectionInteraction.relativeNavigation;
    result.checks.customHomeDirInitialCwdAndTree = home.profileHomeDir === configuredHomeDir
      && home.cwd === configuredHomeDir && home.pathInput === configuredHomeDir
      && home.treePaths.includes(`${configuredHomeDir}/nested-note.txt`)
      && !home.treePaths.includes('/hello.txt');
    result.checks.homeDirTildeAndRelativeNavigation = tilde.cwd === '/' && tilde.pathInput === '/'
      && tilde.hasHello && relative.cwd === configuredHomeDir && relative.pathInput === configuredHomeDir
      && relative.hasNested;
    const saveToasts = connectionInteraction.toastsDuringSave;
    result.checks.saveNoFailureToastOrCdpEvaluateErrors = !connectionInteraction.metadataAfterSave.saveEvaluationError
      && saveToasts.every((toast) => toast.type !== 'error' && toast.type !== 'warn')
      && cdp.exceptions.length === diagnosticsBeforeConnection.exceptions
      && cdp.cdpErrors.length === diagnosticsBeforeConnection.cdpErrors;
    const beforeStat = connectionInteraction.statBeforeSave;
    const afterStat = connectionInteraction.statAfterSave;
    const afterMeta = connectionInteraction.metadataAfterSave;
    const savedFileMtimeMs = fs.statSync(path.join(fixture.endpoint.root, 'hello.txt')).mtimeMs;
    result.savedFileMtimeMs = savedFileMtimeMs;
    result.expectedSavedFileTime = fmtTimeForEvidence(savedFileMtimeMs);
    result.checks.saveEditorMetadataUpdated = Number.isFinite(beforeStat.mtime)
      && Number.isFinite(afterStat.mtime) && Number.isFinite(savedFileMtimeMs)
      && afterMeta.size === afterStat.size && afterMeta.mtime === afterStat.mtime
      && Math.abs(afterMeta.mtime - savedFileMtimeMs) < 2000 && afterMeta.dirty === false
      && afterMeta.info.includes(fmtBytesForEvidence(afterStat.size))
      && afterMeta.info.includes(fmtTimeForEvidence(savedFileMtimeMs))
      && afterMeta.info !== connectionInteraction.metadataBeforeSave.info;
    result.checks.saveServerContentCorrect = result.savedHello === 'hello from Tauri UI expanded acceptance\n'
      && afterStat.size === Buffer.byteLength(result.savedHello);

    const sftpContract = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(connectionInteraction.connectionId)};
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const contract = await invoke('contract_info');
      const home = await invoke('sftp_realpath', { connectionId: id, path: '.' });
      const tilde = await invoke('sftp_realpath', { connectionId: id, path: '~' });
      const tildeFile = await invoke('sftp_realpath', { connectionId: id, path: '~/hello.txt' });
      const relativeFile = await invoke('sftp_realpath', { connectionId: id, path: 'hello.txt' });
      const fileStat = await invoke('sftp_stat', { connectionId: id, path: '/hello.txt' });
      const dirStat = await invoke('sftp_stat', { connectionId: id, path: ${JSON.stringify(configuredHomeDir)} });
      return { commands: contract.commands, home, tilde, tildeFile, relativeFile, fileStat, dirStat };
    })()`);
    result.sftpContract = sftpContract;
    result.checks.sftpRealpathStatContractRoundTrip = sftpContract.commands.includes('sftp_realpath')
      && sftpContract.commands.includes('sftp_stat') && sftpContract.home === '/'
      && sftpContract.tilde === '/' && sftpContract.tildeFile === '/hello.txt'
      && sftpContract.relativeFile === '/hello.txt' && sftpContract.fileStat.isDir === false
      && sftpContract.fileStat.size === Buffer.byteLength(result.savedHello)
      && sftpContract.dirStat.isDir === true;

    const forwardInteraction = await cdp.evaluate(`(async () => {
      const echoPort = ${fixture.endpoint.echoPort};
      const wait = async (predicate, label, timeout = 15000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('.tab[data-tab="ports"]').click();
      document.getElementById('btn-add-forward').click();
      const modal = document.getElementById('modal');
      const remote = [...modal.querySelectorAll('.radio-row label')].find((label) => /Remote/.test(label.textContent));
      const local = [...modal.querySelectorAll('.radio-row label')].find((label) => /Local/.test(label.textContent));
      const dynamic = [...modal.querySelectorAll('.radio-row label')].find((label) => /Dynamic/.test(label.textContent));
      // B3 is shipped: local/remote/dynamic are real, selectable options. The
      // remote selector must behave like the others instead of being a
      // disabled placeholder.
      const typeOptions = [local, remote, dynamic].map((label) => ({ name: label.textContent.trim(),
        disabled: label.getAttribute('aria-disabled') }));
      remote.click();
      const remoteSelectable = remote.classList.contains('checked')
        && remote.getAttribute('aria-disabled') === 'false'
        && !local.classList.contains('checked');
      local.click();
      const localSelectedAgain = local.classList.contains('checked')
        && remote.getAttribute('aria-disabled') === 'false'
        && dynamic.getAttribute('aria-disabled') === 'false';
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      textInputs[0].value = '127.0.0.1';
      textInputs[1].value = '127.0.0.1';
      const numberInputs = [...modal.querySelectorAll('input[type="number"]')];
      numberInputs[0].value = '0';
      numberInputs[1].value = String(echoPort);
      textInputs[2].value = 'b145-group';
      [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Forward').click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'forward modal close');
      await wait(() => App.state.forwards.some((forward) => forward.type === 'local' && forward.status === 'active'), 'local forward active');
      const forward = App.state.forwards.find((item) => item.type === 'local' && item.status === 'active');
      const firstForward = forward;
      const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(forward.id) + '"]');
      row.querySelector('.fwd-actions button').click();
      await wait(() => App.state.forwards.find((item) => item.id === forward.id)?.status === 'stopped', 'forward stop');
      const filter = document.getElementById('fwd-group-filter');
      filter.value = 'b145-group';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-fwd-start-group').click();
      await wait(() => App.state.forwards.find((item) => item.id === forward.id)?.status === 'active', 'group batch start');
      const activeForward = App.state.forwards.find((item) => item.id === forward.id);
      // Auto bind port (0) must keep reporting the real listener port in
      // bindPort while the saved definition stays 0; a group change goes
      // through list->save and must not pin the random port either.
      const connectionId = ${JSON.stringify(connectionInteraction.connectionId)};
      const summarize = (item) => item ? { bindPort: item.bindPort, configuredBindPort: item.configuredBindPort,
        group: item.group, status: item.status, type: item.type } : null;
      await window.api.forward.setGroup(connectionId, forward.id, 'b145-auto-group');
      const grouped = (await window.api.forward.list(connectionId)).find((item) => item.id === forward.id);
      await window.api.forward.setGroup(connectionId, forward.id, 'b145-group');
      const regrouped = (await window.api.forward.list(connectionId)).find((item) => item.id === forward.id);
      const autoPort = { first: summarize(firstForward), batch: summarize(activeForward),
        grouped: summarize(grouped), regrouped: summarize(regrouped) };
      return { forward: activeForward, typeOptions, remoteSelectable, localSelectedAgain, autoPort };
    })()`);
    result.forwardInteraction = { id: forwardInteraction.forward.id, type: forwardInteraction.forward.type,
      bindHost: forwardInteraction.forward.bindHost, bindPort: forwardInteraction.forward.bindPort,
      destHost: forwardInteraction.forward.destHost, destPort: forwardInteraction.forward.destPort,
      group: forwardInteraction.forward.group, status: forwardInteraction.forward.status,
      typeOptions: forwardInteraction.typeOptions, remoteSelectable: forwardInteraction.remoteSelectable,
      localSelectedAgain: forwardInteraction.localSelectedAgain };
    result.autoPort = forwardInteraction.autoPort;
    result.checks.localForwardUiAndGroupBatch = forwardInteraction.typeOptions.length === 3
      && forwardInteraction.typeOptions.every((item) => item.disabled === 'false')
      && forwardInteraction.remoteSelectable === true && forwardInteraction.localSelectedAgain === true
      && forwardInteraction.forward.type === 'local' && forwardInteraction.forward.status === 'active';
    result.checks.autoPortViewShowsLivePortConfiguredZero = [forwardInteraction.autoPort.first,
      forwardInteraction.autoPort.batch].every((item) => item && item.configuredBindPort === 0
      && Number.isInteger(item.bindPort) && item.bindPort > 0 && item.status === 'active');
    const autoGrouped = forwardInteraction.autoPort.grouped;
    const autoRegrouped = forwardInteraction.autoPort.regrouped;
    const batchPort = forwardInteraction.autoPort.batch?.bindPort;
    result.checks.autoPortConfiguredZeroSurvivesGroupSave = !!autoGrouped && !!autoRegrouped
      && autoGrouped.configuredBindPort === 0 && autoGrouped.bindPort === batchPort
      && autoGrouped.group === 'b145-auto-group' && autoGrouped.status === 'active'
      && autoRegrouped.configuredBindPort === 0 && autoRegrouped.bindPort === batchPort
      && autoRegrouped.group === 'b145-group' && autoRegrouped.status === 'active';
    // The restore toggle is a real per-profile setting now: it stays enabled
    // for the active connection in both languages, carries no B3 placeholder,
    // and a change goes through App.setRestoreForwards into config.json.
    const restoreControlInteraction = await cdp.evaluate(`(async () => {
      const checkbox = document.getElementById('chk-restore-forwards');
      const label = checkbox.closest('label');
      const hint = document.querySelector('[data-i18n="ports.restore.hint"]');
      const snapshot = (lang) => ({ lang, disabled: checkbox.disabled, checked: checkbox.checked,
        title: label.getAttribute('title') || '', hint: hint.textContent.trim() });
      const english = snapshot('en');
      document.querySelector('#lang-switch [data-lang="zh"]').click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const chinese = snapshot('zh');
      document.querySelector('#lang-switch [data-lang="en"]').click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const englishAgain = snapshot('en');
      // Observe the write-through itself, not only the resulting config value:
      // every change handler call is recorded with its argument and outcome.
      window.__srsRestoreCalls = [];
      const originalSetRestore = App.setRestoreForwards;
      App.setRestoreForwards = async (enabled) => {
        const ok = await originalSetRestore(enabled);
        window.__srsRestoreCalls.push({ enabled, ok });
        return ok;
      };
      return { english, chinese, englishAgain, initialChecked: checkbox.checked };
    })()`);
    const toggleRestore = (enabled) => cdp.evaluate(`(async () => {
      const wait = async (predicate, label) => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const checkbox = document.getElementById('chk-restore-forwards');
      checkbox.checked = ${enabled ? 'true' : 'false'};
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      const id = ${JSON.stringify(connectionInteraction.connectionId)};
      await wait(() => {
        const profile = App.state.connections.find((item) => item.id === id);
        return !!profile && profile.restoreForwards === ${enabled ? 'true' : 'false'};
      }, 'profile restoreForwards=${enabled ? 'true' : 'false'}');
      return { calls: window.__srsRestoreCalls.slice(), disabled: checkbox.disabled, checked: checkbox.checked };
    })()`);
    const restoreConfigPath = findFile(dataRoot, 'config.json');
    if (!restoreConfigPath) throw new Error('Persisted config.json was not created before the restore toggle stage');
    const restoreOff = await toggleRestore(false);
    const restoreConfigOff = await waitForConfigValue(restoreConfigPath,
      (value) => value.connections.some((item) => item.id === connectionInteraction.connectionId
        && item.restoreForwards === false), 'restoreForwards=false write-through');
    const restoreOn = await toggleRestore(true);
    const restoreConfigOn = await waitForConfigValue(restoreConfigPath,
      (value) => value.connections.some((item) => item.id === connectionInteraction.connectionId
        && item.restoreForwards === true), 'restoreForwards=true write-through');
    const restoreConfigFlag = (value) => value.connections
      .find((item) => item.id === connectionInteraction.connectionId)?.restoreForwards;
    result.restoreControlInteraction = { ...restoreControlInteraction, off: restoreOff, on: restoreOn,
      configAfterOff: restoreConfigFlag(restoreConfigOff), configAfterOn: restoreConfigFlag(restoreConfigOn) };
    result.checks.restoreForwardsToggleEnabled = [restoreControlInteraction.english,
      restoreControlInteraction.chinese, restoreControlInteraction.englishAgain]
      .every((item) => item.disabled === false && !/B3/.test(item.title) && !/B3/.test(item.hint)
        && item.title.trim().length > 0 && item.hint.trim().length > 0)
      && restoreControlInteraction.chinese.hint !== restoreControlInteraction.english.hint
      && restoreControlInteraction.initialChecked === true
      && restoreOff.calls.some((call) => call.enabled === false && call.ok === true)
      && restoreOn.calls.some((call) => call.enabled === true && call.ok === true)
      && result.restoreControlInteraction.configAfterOff === false
      && result.restoreControlInteraction.configAfterOn === true;

    // Remote (-R): the form creates a bindPort=0 definition, the backend asks
    // the fixture server to bind an ephemeral port, and the acceptance process
    // reaches that live port over real TCP. Echo proves the whole chain
    // (server listener -> forwarded-tcpip -> client dial to the echo fixture).
    const remoteForwardInteraction = await cdp.evaluate(`(async () => {
      const echoPort = ${fixture.endpoint.echoPort};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('.tab[data-tab="ports"]').click();
      // The local batch stage left a group filter selected; a new row in
      // another group would not be rendered (and its row button unreachable)
      // until the filter is back to "all".
      const groupFilter = document.getElementById('fwd-group-filter');
      groupFilter.value = '__all__';
      groupFilter.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-add-forward').click();
      const modal = document.getElementById('modal');
      [...modal.querySelectorAll('.radio-row label')].find((label) => /^Remote/.test(label.textContent.trim())).click();
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      textInputs[0].value = '127.0.0.1';
      textInputs[1].value = '127.0.0.1';
      const numberInputs = [...modal.querySelectorAll('input[type="number"]')];
      numberInputs[0].value = '0';
      numberInputs[1].value = String(echoPort);
      textInputs[2].value = 'b145-remote-group';
      [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Forward').click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'remote forward modal close');
      await wait(() => App.state.forwards.some((forward) => forward.type === 'remote' && forward.status === 'active'),
        'remote forward active');
      const view = App.state.forwards.find((item) => item.type === 'remote' && item.status === 'active');
      const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(view.id) + '"]');
      return { view, addrText: row ? row.querySelector('.fwd-addr').textContent : null };
    })()`);
    result.remoteForward = { id: remoteForwardInteraction.view.id, type: remoteForwardInteraction.view.type,
      bindHost: remoteForwardInteraction.view.bindHost, bindPort: remoteForwardInteraction.view.bindPort,
      configuredBindPort: remoteForwardInteraction.view.configuredBindPort,
      destHost: remoteForwardInteraction.view.destHost, destPort: remoteForwardInteraction.view.destPort,
      group: remoteForwardInteraction.view.group, status: remoteForwardInteraction.view.status,
      addrText: remoteForwardInteraction.addrText };
    result.remoteForwardEcho = await echoThrough(remoteForwardInteraction.view.bindPort);
    result.remoteForwardTraffic = await forwardTrafficSample(cdp, connectionInteraction.connectionId,
      remoteForwardInteraction.view.id);
    result.checks.remoteForwardUiAndEcho = remoteForwardInteraction.view.type === 'remote'
      && remoteForwardInteraction.view.status === 'active'
      && remoteForwardInteraction.view.configuredBindPort === 0
      && Number.isInteger(remoteForwardInteraction.view.bindPort) && remoteForwardInteraction.view.bindPort > 0
      && remoteForwardInteraction.view.bindPort !== fixture.endpoint.echoPort
      && remoteForwardInteraction.view.destPort === fixture.endpoint.echoPort
      && remoteForwardInteraction.addrText === '127.0.0.1:' + remoteForwardInteraction.view.bindPort
      && result.remoteForwardEcho === 'poc\n'
      && !!result.remoteForwardTraffic && result.remoteForwardTraffic.bytesUp >= 4
      && result.remoteForwardTraffic.bytesDown >= 4;

    // Dynamic (-D): a real SOCKS5 listener created through the form. The
    // acceptance process speaks the unauthenticated handshake against the
    // fixture echo service and must receive its own bytes back.
    const dynamicForwardInteraction = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('.tab[data-tab="ports"]').click();
      const groupFilter = document.getElementById('fwd-group-filter');
      groupFilter.value = '__all__';
      groupFilter.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-add-forward').click();
      const modal = document.getElementById('modal');
      [...modal.querySelectorAll('.radio-row label')].find((label) => /^Dynamic/.test(label.textContent.trim())).click();
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      const numberInputs = [...modal.querySelectorAll('input[type="number"]')];
      const destRowHidden = numberInputs[1].closest('.field-row').hidden;
      textInputs[0].value = '127.0.0.1';
      numberInputs[0].value = '0';
      textInputs[2].value = 'b145-dynamic-group';
      [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Forward').click();
      // A rejected definition leaves the modal open with the backend message in
      // .form-error; record that text and close the dialog so the remaining
      // stages can still run. The check itself still demands a live listener.
      const submitDeadline = Date.now() + 8000;
      while (Date.now() < submitDeadline && !document.getElementById('modal-overlay').hidden) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const modalClosed = document.getElementById('modal-overlay').hidden;
      const errLine = (modal.querySelector('.form-error')?.textContent || '').trim();
      if (!modalClosed) {
        const cancel = [...modal.querySelectorAll('.modal-foot button')]
          .find((button) => !button.classList.contains('primary'));
        if (cancel) cancel.click();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      let view = null;
      if (modalClosed) {
        await wait(() => App.state.forwards.some((forward) => forward.type === 'dynamic' && forward.status === 'active'),
          'dynamic forward active');
        view = App.state.forwards.find((item) => item.type === 'dynamic' && item.status === 'active');
      }
      const row = view ? document.querySelector('#ports-body tr[data-fid="' + CSS.escape(view.id) + '"]') : null;
      return { view, modalClosed, errLine, destRowHidden,
        addrText: row ? row.querySelector('.fwd-addr').textContent : null,
        overlayHidden: document.getElementById('modal-overlay').hidden };
    })()`);
    const dynamicView = dynamicForwardInteraction.view;
    result.dynamicForward = { created: !!dynamicView, modalClosed: dynamicForwardInteraction.modalClosed,
      errLine: dynamicForwardInteraction.errLine, overlayHidden: dynamicForwardInteraction.overlayHidden,
      id: dynamicView?.id || null, type: dynamicView?.type || null,
      bindHost: dynamicView?.bindHost || null, bindPort: dynamicView?.bindPort || null,
      configuredBindPort: dynamicView?.configuredBindPort ?? null,
      group: dynamicView?.group || null, status: dynamicView?.status || null,
      destRowHidden: dynamicForwardInteraction.destRowHidden, addrText: dynamicForwardInteraction.addrText };
    result.dynamicSocks = dynamicView
      ? await socks5Echo(dynamicView.bindPort, '127.0.0.1', fixture.endpoint.echoPort) : null;
    result.dynamicForwardTraffic = dynamicView
      ? await forwardTrafficSample(cdp, connectionInteraction.connectionId, dynamicView.id) : null;
    result.checks.dynamicSocksUiProxy = !!dynamicView && dynamicView.type === 'dynamic'
      && dynamicView.status === 'active'
      && dynamicView.configuredBindPort === 0
      && Number.isInteger(dynamicView.bindPort) && dynamicView.bindPort > 0
      && dynamicForwardInteraction.destRowHidden === true
      && dynamicForwardInteraction.addrText === '127.0.0.1:' + dynamicView.bindPort
      && result.dynamicSocks?.method === 0x00 && result.dynamicSocks?.replyCode === 0x00
      && result.dynamicSocks?.echo === 'poc\n'
      && !!result.dynamicForwardTraffic && result.dynamicForwardTraffic.bytesUp >= 4
      && result.dynamicForwardTraffic.bytesDown >= 4;

    // Stopping through the UI row must release the real listener: the live
    // port is refused and can be bound again. Both kinds share tunnel_stop, so
    // one check covers the remote listener and the SOCKS5 listener.
    const stopReleaseInteraction = await cdp.evaluate(`(async () => {
      const connectionId = ${JSON.stringify(connectionInteraction.connectionId)};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const stopByRow = async (id) => {
        const groupFilter = document.getElementById('fwd-group-filter');
        if (groupFilter.value !== '__all__') {
          groupFilter.value = '__all__';
          groupFilter.dispatchEvent(new Event('change', { bubbles: true }));
        }
        await App.ports.refresh();
        const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(id) + '"]');
        if (!row) throw new Error('Forward row missing for stop: ' + id);
        row.querySelector('.fwd-actions button').click();
        await wait(() => (App.state.forwards.find((item) => item.id === id) || {}).status === 'stopped',
          'forward stopped: ' + id);
        const view = (await window.api.forward.list(connectionId)).find((item) => item.id === id);
        return view ? { id: view.id, type: view.type, status: view.status,
          bindPort: view.bindPort, configuredBindPort: view.configuredBindPort } : null;
      };
      const remote = await stopByRow(${JSON.stringify(remoteForwardInteraction.view.id)});
      const dynamicId = ${JSON.stringify(dynamicForwardInteraction.view?.id || '')};
      const dynamic = dynamicId ? await stopByRow(dynamicId) : null;
      return { remote, dynamic };
    })()`);
    const stoppedRemotePort = remoteForwardInteraction.view.bindPort;
    const stoppedDynamicPort = dynamicForwardInteraction.view?.bindPort || null;
    const remoteStopProbe = await probeClosed(stoppedRemotePort);
    const remoteStopRebind = await rebindTcp(stoppedRemotePort)
      .catch((error) => ({ rebound: false, error: String(error) }));
    const dynamicStopProbe = stoppedDynamicPort
      ? await probeClosed(stoppedDynamicPort)
      : { connected: null, error: null, blocked: 'dynamic forward was not created' };
    const dynamicStopRebind = stoppedDynamicPort
      ? await rebindTcp(stoppedDynamicPort).catch((error) => ({ rebound: false, error: String(error) }))
      : { rebound: false, blocked: 'dynamic forward was not created' };
    result.forwardStopRelease = { remote: { stopped: stopReleaseInteraction.remote, livePort: stoppedRemotePort,
      probe: remoteStopProbe, rebind: remoteStopRebind },
    dynamic: { stopped: stopReleaseInteraction.dynamic, livePort: stoppedDynamicPort,
      probe: dynamicStopProbe, rebind: dynamicStopRebind, blocked: !stoppedDynamicPort } };
    result.checks.remoteForwardStopReleasesPort = stopReleaseInteraction.remote?.status === 'stopped'
      && stopReleaseInteraction.dynamic?.status === 'stopped'
      && remoteStopProbe.connected === false && remoteStopProbe.error?.code === 'ECONNREFUSED'
      && remoteStopRebind.rebound === true && remoteStopRebind.port === stoppedRemotePort
      && !!stoppedDynamicPort
      && dynamicStopProbe.connected === false && dynamicStopProbe.error?.code === 'ECONNREFUSED'
      && dynamicStopRebind.rebound === true && dynamicStopRebind.port === stoppedDynamicPort;

    // Persisted definitions can bind a local or remote network interface. The
    // ports table must warn on those rows before the forward is ever started,
    // with the localized tooltip, while a loopback definition stays clean. A
    // temporary profile keeps the main connection's definitions (and the
    // restart stages below) intact; only connection_save/forwards_save run, so
    // no listener is created for these exposed definitions.
    let exposureInteraction;
    try {
      exposureInteraction = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 15000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const mainId = ${JSON.stringify(connectionInteraction.connectionId)};
        const originalLang = getLang();
        const ids = { dynamic: 'b3-exposed-dynamic', remote: 'b3-exposed-remote',
          loopback: 'b3-loopback-dynamic' };
        const definitions = [
          { id: ids.dynamic, type: 'dynamic', bindHost: '0.0.0.0', bindPort: 1080, group: '' },
          { id: ids.remote, type: 'remote', bindHost: '0.0.0.0', bindPort: 9000,
            destHost: '127.0.0.1', destPort: 80, group: '' },
          { id: ids.loopback, type: 'dynamic', bindHost: '127.0.0.1', bindPort: 1081, group: '' },
        ];
        const out = { created: false, tempId: null, failure: null, cleanupErrors: [],
          zh: null, en: null, cleanup: {}, restored: {} };
        let tempId = null;
        let forwardsCleared = false;
        try {
          const saved = await invoke('connection_save', { input: {
            name: 'b3-exposed-probe-' + Date.now(), host: '127.0.0.1', port: 22, username: 'b3-probe',
            authType: 'password', hostKeyPolicy: 'tofu',
          } });
          tempId = saved.id;
          out.tempId = tempId;
          await invoke('forwards_save', { id: tempId, forwards: definitions });
          out.created = true;
          App.ui.forwardGroupFilter = '__all__';
          App.state.activeId = tempId;
          await App.ports.refresh(tempId);
          document.querySelector('.tab[data-tab="ports"]').click();
          await wait(() => !!document.querySelector('#ports-body tr[data-fid="' + CSS.escape(ids.dynamic) + '"]'),
            'exposed forward rows rendered');
          const snapshot = (lang) => {
            const rows = {};
            for (const definition of definitions) {
              const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(definition.id) + '"]');
              const badge = row ? row.querySelector('.fwd-exposed') : null;
              const view = App.state.forwards.find((item) => item.id === definition.id) || {};
              rows[definition.id] = {
                exists: !!row,
                addr: row && row.querySelector('.fwd-addr') ? row.querySelector('.fwd-addr').textContent : null,
                status: view.status || null,
                exposed: !!badge,
                title: badge ? badge.getAttribute('title') : null,
                ariaLabel: badge ? badge.getAttribute('aria-label') : null,
              };
            }
            return { lang, rows, rowCount: document.querySelectorAll('#ports-body tr[data-fid]').length };
          };
          document.querySelector('#lang-switch [data-lang="zh"]').click();
          await new Promise((resolve) => setTimeout(resolve, 200));
          out.zh = snapshot('zh');
          document.querySelector('#lang-switch [data-lang="en"]').click();
          await new Promise((resolve) => setTimeout(resolve, 200));
          out.en = snapshot('en');
        } catch (error) {
          out.failure = String(error && error.stack ? error.stack : error);
        } finally {
          try {
            if (tempId) {
              // Clear the definitions first so a refused connection delete
              // cannot leave bind definitions that a restore would start.
              await invoke('forwards_save', { id: tempId, forwards: [] });
              forwardsCleared = true;
              await invoke('connection_delete', { id: tempId });
              await App.connections.refresh();
              const remaining = await invoke('connections_list');
              out.cleanup.profileGone = !remaining.some((item) => item.id === tempId);
            }
          } catch (error) {
            out.cleanupErrors.push(String(error && error.stack ? error.stack : error));
          }
          out.cleanup.forwardsCleared = forwardsCleared;
          out.cleanup.connectionDeleted = out.cleanup.profileGone === true;
          try {
            await App.setLang(originalLang);
          } catch (error) {
            out.cleanupErrors.push('setLang: ' + String(error));
          }
          try {
            App.state.activeId = mainId;
            await App.ports.refresh(mainId);
            out.restored = { activeId: App.state.activeId,
              forwardIds: App.state.forwards.map((item) => item.id), lang: getLang() };
          } catch (error) {
            out.cleanupErrors.push('restore active: ' + String(error));
          }
        }
        return out;
      })()`);
    } catch (error) {
      exposureInteraction = { created: false, failure: String(error && error.stack ? error.stack : error) };
    }
    result.forwardExposureWarnings = {
      tempId: exposureInteraction.tempId || null,
      created: exposureInteraction.created === true,
      failure: exposureInteraction.failure || null,
      cleanup: exposureInteraction.cleanup, cleanupErrors: exposureInteraction.cleanupErrors,
      restored: exposureInteraction.restored, zh: exposureInteraction.zh, en: exposureInteraction.en,
    };
    const exposureExpected = {
      zh: { dynamic: 'SOCKS5 未认证，将对网络开放', network: '监听地址将对局域网/远端网络开放' },
      en: { dynamic: 'SOCKS5 is unauthenticated and exposed to the network',
        network: 'Listen address is exposed to the local or remote network' },
    };
    const exposureRowsOk = (lang) => {
      const snapshot = exposureInteraction[lang];
      if (!snapshot || snapshot.rowCount !== 3) return false;
      const expected = exposureExpected[lang];
      const dynamic = snapshot.rows['b3-exposed-dynamic'] || {};
      const remote = snapshot.rows['b3-exposed-remote'] || {};
      const loopback = snapshot.rows['b3-loopback-dynamic'] || {};
      return dynamic.exposed === true && dynamic.title === expected.dynamic
        && dynamic.ariaLabel === expected.dynamic && dynamic.addr === '0.0.0.0:1080'
        && dynamic.status === 'stopped'
        && remote.exposed === true && remote.title === expected.network
        && remote.ariaLabel === expected.network && remote.addr === '0.0.0.0:9000'
        && remote.status === 'stopped'
        && loopback.exposed === false && loopback.title === null && loopback.ariaLabel === null
        && loopback.addr === '127.0.0.1:1081' && loopback.status === 'stopped';
    };
    result.checks.forwardExposureWarnings = !exposureInteraction.failure
      && exposureInteraction.created === true
      && exposureInteraction.cleanup?.forwardsCleared === true
      && exposureInteraction.cleanup?.profileGone === true
      && exposureInteraction.restored?.activeId === connectionInteraction.connectionId
      && Array.isArray(exposureInteraction.restored?.forwardIds)
      && exposureInteraction.restored.forwardIds.includes(forwardInteraction.forward.id)
      && exposureRowsOk('zh') && exposureRowsOk('en');
    result.forwardEcho = await echoThrough(forwardInteraction.forward.bindPort);
    result.checks.localForwardEcho = result.forwardEcho === 'poc\n';
    let traffic = null;
    const trafficDeadline = Date.now() + 5000;
    while (Date.now() < trafficDeadline) {
      traffic = await cdp.evaluate(`(async () => {
        const forwards = await window.api.forward.list(${JSON.stringify(connectionInteraction.connectionId)});
        const forward = forwards.find((item) => item.id === ${JSON.stringify(forwardInteraction.forward.id)});
        return forward ? { bytesUp: forward.bytesUp, bytesDown: forward.bytesDown, connections: forward.connections } : null;
      })()`);
      if (traffic && traffic.bytesUp >= 4 && traffic.bytesDown >= 4) break;
      await sleep(100);
    }
    result.forwardTraffic = traffic;
    result.checks.liveForwardTraffic = !!traffic && traffic.bytesUp >= 4 && traffic.bytesDown >= 4;
    result.persistentForwardTraffic = await persistentForwardTraffic(forwardInteraction.forward.bindPort,
      ['persist-1\n', 'persist-22\n', 'persist-333\n'], cdp, connectionInteraction.connectionId,
      forwardInteraction.forward.id);
    result.checks.persistentForwardTrafficBeforeClose = result.persistentForwardTraffic.socketOpenAtEnd
      && result.persistentForwardTraffic.rounds.length === 3
      && result.persistentForwardTraffic.rounds.every((round, index, rounds) => round.socketOpen
        && round.forward.status === 'active' && round.session.state === 'connected'
        && (index === 0 || (round.forward.bytesUp > rounds[index - 1].forward.bytesUp
          && round.forward.bytesDown > rounds[index - 1].forward.bytesDown)));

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

    const miniInteraction = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.getElementById('btn-mini').click();
      await wait(() => App.ui.mini && !document.getElementById('mini').hidden, 'mini enter');
      document.getElementById('mini-pin').click();
      await wait(async () => (await window.api.window.state()).pinned === false, 'mini unpin');
      const miniState = await window.api.window.state();
      const miniSize = { width: window.innerWidth, height: window.innerHeight };
      document.getElementById('mini-expand').click();
      await wait(() => !App.ui.mini && document.getElementById('mini').hidden, 'mini exit');
      const fullState = await window.api.window.state();
      return { miniState, miniSize, fullState };
    })()`);
    result.miniInteraction = miniInteraction;
    result.checks.miniWindowRoundTrip = miniInteraction.miniState.mini === true
      && miniInteraction.miniSize.width === 360 && miniInteraction.miniSize.height === 540
      && miniInteraction.fullState.mini === false;

    const keyFormInteraction = await cdp.evaluate(`(async () => {
      const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
      const privateKey = ${JSON.stringify(fixture.endpoint.userPrivateKey)};
      const wait = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.getElementById('btn-add-conn').click();
      const modal = document.getElementById('modal');
      [...modal.querySelectorAll('.radio-row label')].find((label) => label.textContent.trim() === 'Private key').click();
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      const values = ['B145 UI key', endpoint.host, endpoint.username, '', ''];
      textInputs.forEach((input, index) => { if (values[index] !== undefined) input.value = values[index]; });
      modal.querySelector('input[type="number"]').value = String(endpoint.port);
      modal.querySelector('textarea').value = privateKey;
      [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save').click();
      await wait(() => document.getElementById('modal-overlay').hidden, 'key connection modal close');
      await wait(() => App.state.connections.some((item) => item.name === 'B145 UI key'), 'key profile saved');
      const profile = App.state.connections.find((item) => item.name === 'B145 UI key');
      return { profile };
    })()`);
    result.keyFormInteraction = { profile: keyFormInteraction.profile };
    result.checks.privateKeyFormPersistsReference = keyFormInteraction.profile.authType === 'key'
      && keyFormInteraction.profile.hasPrivateKey === true
      && !JSON.stringify(keyFormInteraction.profile).includes('BEGIN OPENSSH PRIVATE KEY');

    await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('settings_set', { key: 'autoStart', value: true })`);
    result.autoStartEnabled = autoStartValue();
    result.checks.autoStartRegistryEnabled = result.autoStartEnabled.exists === true
      && result.autoStartEnabled.value.includes(exe);
    await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke('settings_set', { key: 'autoStart', value: false })`);
    result.autoStartDisabled = autoStartValue();
    result.checks.autoStartRegistryDisabled = result.autoStartDisabled.exists === false;

    const configPath = findFile(dataRoot, 'config.json');
    if (!configPath) throw new Error('Persisted config.json was not created');
    const configText = fs.readFileSync(configPath, 'utf8');
    const persistedConfig = JSON.parse(configText);
    result.persistence = { configPath, bytes: Buffer.byteLength(configText),
      containsPassword: configText.includes('testpass'), containsPrivateKey: configText.includes('BEGIN OPENSSH PRIVATE KEY'),
      connectionCount: (configText.match(/"authType"/g) || []).length,
      configuredHomeDir: persistedConfig.connections.find((item) => item.id === connectionInteraction.connectionId)?.homeDir || null,
      forwardCount: persistedConfig.connections.find((item) => item.id === connectionInteraction.connectionId)?.forwards?.length ?? null };
    result.checks.secretsNotPersistedInConfig = !result.persistence.containsPassword && !result.persistence.containsPrivateKey;

    // --- 20 MiB SFTP read cap: the 9 MiB fixture is rejected by the 8 MiB
    // default text limit with a structured ETOOLARGE (code plus size/maxBytes
    // details and a localized message), but must be read in full when maxBytes
    // asks for 20 MiB.
    const largeRead = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(connectionInteraction.connectionId)};
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const path = '/large-9mib.bin';
      const maxBytes = 20 * 1024 * 1024;
      let defaultError = null;
      try {
        await invoke('sftp_read', { connectionId: id, path });
      } catch (error) {
        const details = App.errFrom(error);
        defaultError = {
          code: App.errCode(error),
          message: details.message,
          size: details.size,
          maxBytes: details.maxBytes,
          localized: App.errMsg(error),
        };
      }
      const started = performance.now();
      const result = await invoke('sftp_read', { connectionId: id, path, maxBytes });
      return { maxBytes, bytes: result.bytes, base64Length: result.base64.length,
        headBase64: result.base64.slice(0, 64), tailBase64: result.base64.slice(-64),
        elapsedMs: Math.round(performance.now() - started), defaultError };
    })()`);
    result.largeRead = largeRead;
    result.checks.sftpRead20MiBMaxBytes = largeRead.bytes === largeBytes
      && largeRead.base64Length === Math.ceil(largeBytes / 3) * 4
      && largeRead.headBase64 === largeHeadBase64 && largeRead.tailBase64 === largeTailBase64
      && !!largeRead.defaultError
      && largeRead.defaultError.code === 'ETOOLARGE'
      && largeRead.defaultError.maxBytes === 8388608
      && largeRead.defaultError.size === 9437184
      && /8388608|8(?:\.0+)?\s*MiB/i.test(largeRead.defaultError.localized || '')
      && largeRead.defaultError.localized !== largeRead.defaultError.message;

    // --- Save conflict: open through the UI, change the server file behind the
    // editor's back, then save without force. The first save must surface the
    // conflict dialog; Cancel must keep the external content; Overwrite must
    // replace the server file with the editor content.
    const conflictPath = path.join(fixture.endpoint.root, 'conflict.txt');
    const conflictUiContent = 'edited only in the Tauri UI\n';
    const conflictExternalContent = `edited directly on the fixture server ${Date.now()}\n`;
    const conflictOpen = await cdp.evaluate(`(async () => {
      const wait = async (predicate, label, timeout = 15000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.getElementById('btn-refresh').click();
      await wait(() => document.querySelector('.tree-node[data-path="/conflict.txt"]'), 'conflict tree row');
      document.querySelector('.tree-node[data-path="/conflict.txt"]').click();
      await wait(() => App.state.openFile && App.state.openFile.path === '/conflict.txt', 'conflict.txt open');
      const editor = document.getElementById('editor');
      editor.value = ${JSON.stringify(conflictUiContent)};
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return { path: App.state.openFile.path, content: App.state.openFile.content,
        mtime: App.state.openFile.mtime, dirty: App.state.openFile.dirty };
    })()`);
    const conflictOpenDiskMtimeMs = fs.statSync(conflictPath).mtimeMs;
    fs.writeFileSync(conflictPath, conflictExternalContent);
    const conflictBumpedTime = new Date(Date.now() + 5000);
    fs.utimesSync(conflictPath, conflictBumpedTime, conflictBumpedTime);
    const conflictHelpers = `
      const wait = async (predicate, label, timeout = 15000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const overlay = document.getElementById('modal-overlay');
      const modal = document.getElementById('modal');
      const dialogTitle = () => (modal.querySelector('.modal-head') || {}).textContent || '';
      const dialogButtons = () => [...modal.querySelectorAll('.modal-foot button')];`;
    const conflictCancel = await cdp.evaluate(`(async () => {
      ${conflictHelpers}
      document.getElementById('btn-save').click();
      await wait(() => !overlay.hidden && /File changed/.test(dialogTitle()), 'save conflict dialog');
      const snapshot = { title: dialogTitle(), labels: dialogButtons().map((button) => button.textContent.trim()),
        message: ((modal.querySelector('.modal-body') || {}).textContent || '').trim() };
      const cancel = dialogButtons().find((button) => button.textContent.trim() === 'Cancel');
      if (!cancel) throw new Error('Conflict Cancel button missing: ' + snapshot.labels.join(','));
      cancel.click();
      await wait(() => overlay.hidden, 'conflict dialog close');
      const server = await window.api.fs.read(${JSON.stringify(connectionInteraction.connectionId)}, '/conflict.txt');
      return { snapshot, dialogClosed: overlay.hidden, dirty: App.state.openFile.dirty,
        editorValue: document.getElementById('editor').value,
        openFileContent: App.state.openFile.content, serverContent: server.content };
    })()`);
    const conflictDiskAfterCancel = fs.readFileSync(conflictPath, 'utf8');
    const conflictOverwrite = await cdp.evaluate(`(async () => {
      ${conflictHelpers}
      document.getElementById('btn-save').click();
      await wait(() => !overlay.hidden && /File changed/.test(dialogTitle()), 'second save conflict dialog');
      const overwrite = dialogButtons().find((button) => button.textContent.trim() === 'Overwrite');
      if (!overwrite) throw new Error('Conflict Overwrite button missing');
      overwrite.click();
      await wait(() => overlay.hidden && App.state.openFile && App.state.openFile.dirty === false, 'forced conflict save');
      const server = await window.api.fs.read(${JSON.stringify(connectionInteraction.connectionId)}, '/conflict.txt');
      return { dialogClosed: overlay.hidden, dirty: App.state.openFile.dirty,
        editorValue: document.getElementById('editor').value,
        openFileContent: App.state.openFile.content, serverContent: server.content, serverSize: server.size,
        mtime: App.state.openFile.mtime };
    })()`);
    const conflictDiskAfterOverwrite = fs.readFileSync(conflictPath, 'utf8');
    result.conflict = { path: conflictPath, initial: conflictInitial, uiContent: conflictUiContent,
      externalContent: conflictExternalContent, open: conflictOpen, cancel: conflictCancel,
      diskAfterCancel: conflictDiskAfterCancel, overwrite: conflictOverwrite,
      diskAfterOverwrite: conflictDiskAfterOverwrite };
    result.checks.saveConflictDialogAndCancelPreservesRemote = conflictOpen.content === conflictInitial
      && conflictOpen.mtime === Math.floor(conflictOpenDiskMtimeMs / 1000) * 1000
      && conflictCancel.snapshot.title === 'File changed'
      && conflictCancel.snapshot.labels.includes('Cancel') && conflictCancel.snapshot.labels.includes('Overwrite')
      && /modified by another process/.test(conflictCancel.snapshot.message)
      && conflictCancel.dialogClosed === true && conflictCancel.dirty === true
      && conflictCancel.editorValue === conflictUiContent
      && conflictCancel.serverContent === conflictExternalContent
      && conflictDiskAfterCancel === conflictExternalContent;
    result.checks.saveConflictOverwriteWritesUiContent = conflictOverwrite.dialogClosed === true
      && conflictOverwrite.dirty === false
      && conflictOverwrite.openFileContent === conflictUiContent
      && conflictOverwrite.serverContent === conflictUiContent
      && conflictOverwrite.serverSize === Buffer.byteLength(conflictUiContent)
      && conflictDiskAfterOverwrite === conflictUiContent;

    // --- RSA private key login through the real connection form. The fixture
    // only accepts its own RSA key with an rsa-sha2-256/512 signature and
    // rejects the legacy ssh-rsa/SHA-1 path, so a connected SFTP tree proves
    // the RSA key path did not fall back to SHA-1.
    const rsaAttempt = await cdp.evaluate(`(async () => {
      const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
      const privateKey = ${JSON.stringify(fixture.endpoint.rsaUserPrivateKey)};
      const wait = async (predicate, label, timeout = 25000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const attempt = { name: 'B145 RSA UI', formOpened: false, buttonLabels: [], saveError: null,
        connectError: null, profile: null, sessionState: null, sessionStatus: null, cwd: null, treePaths: [] };
      document.getElementById('btn-add-conn').click();
      const modal = document.getElementById('modal');
      const keyRadio = [...modal.querySelectorAll('.radio-row label')].find((label) => label.textContent.trim() === 'Private key');
      if (!keyRadio) { attempt.saveError = 'Private key auth option missing'; return attempt; }
      keyRadio.click();
      const textInputs = [...modal.querySelectorAll('input[type="text"]')];
      [attempt.name, endpoint.host, endpoint.username, '', ''].forEach((value, index) => {
        if (textInputs[index]) textInputs[index].value = value;
      });
      modal.querySelector('input[type="number"]').value = String(endpoint.port);
      modal.querySelector('textarea').value = privateKey;
      attempt.formOpened = true;
      attempt.buttonLabels = [...modal.querySelectorAll('button')].map((button) => button.textContent.trim());
      const saveConnect = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save & connect');
      if (!saveConnect) { attempt.saveError = 'Save & connect button missing'; return attempt; }
      saveConnect.click();
      // Either the form closes (profile saved) or the inline error line fills
      // in; a failing save must not abort the remaining checks.
      const saveDeadline = Date.now() + 20000;
      while (Date.now() < saveDeadline) {
        if (document.getElementById('modal-overlay').hidden) break;
        const errorNode = modal.querySelector('.form-error');
        if (errorNode && errorNode.textContent.trim()) { attempt.saveError = errorNode.textContent.trim(); break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!attempt.saveError && !document.getElementById('modal-overlay').hidden) {
        attempt.saveError = 'Save & connect did not close the form within 20s';
      }
      if (attempt.saveError) return attempt;
      try {
        await wait(() => App.state.connections.some((item) => item.name === attempt.name), 'RSA profile saved');
        const profile = App.state.connections.find((item) => item.name === attempt.name);
        attempt.profile = { id: profile.id, authType: profile.authType, hasPrivateKey: profile.hasPrivateKey,
          hasPassword: profile.hasPassword, hasPassphrase: profile.hasPassphrase,
          leaksKeyMaterial: /PRIVATE KEY/.test(JSON.stringify(profile)) };
        await wait(() => App.state.activeId === profile.id && App.state.sessions[profile.id]?.state === 'connected', 'RSA session connected');
        await wait(() => App.state.cwd === '/' && document.querySelector('.tree-node[data-path="/hello.txt"]'), 'RSA file tree');
        const sessions = await window.api.session.status();
        // Switching the active session can clear and re-render the tree while
        // the session status is awaited, so only sample after it settles.
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'RSA file tree settled');
        attempt.sessionState = App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null;
        attempt.sessionStatus = sessions.find((item) => item.id === profile.id) || null;
        attempt.cwd = App.state.cwd;
        attempt.treePaths = [...document.querySelectorAll('#tree .tree-node')].map((node) => node.dataset.path);
      } catch (error) {
        attempt.connectError = String(error && error.message ? error.message : error);
      }
      return attempt;
    })()`);
    // Captured before cleanup: on success this shows the RSA session's file
    // tree (the fixture rejects legacy SHA-1 RSA signatures), on failure it
    // keeps the form's credential error visible as evidence.
    const rsaScreenshot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const rsaScreenshotPath = path.join(evidenceDir, 'window-rsa-login.png');
    fs.writeFileSync(rsaScreenshotPath, Buffer.from(rsaScreenshot.data, 'base64'));
    const rsaCleanup = await cdp.evaluate(`(async () => {
      const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
      const name = ${JSON.stringify('B145 RSA UI')};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const overlay = document.getElementById('modal-overlay');
      if (overlay && !overlay.hidden) {
        const cancel = [...document.querySelectorAll('#modal .modal-foot button')].find((button) => button.textContent.trim() === 'Cancel');
        if (cancel) cancel.click();
        await wait(() => overlay.hidden, 'RSA form close');
      }
      // A failed credential save can leave the committed profile behind (the
      // store re-commits recomputed credential flags); remove it so the
      // two-connection assertions after the restart stay meaningful.
      const leftovers = (await window.api.connections.list()).filter((item) => item.name === name);
      const cleanupErrors = [];
      for (const item of leftovers) {
        try { await window.api.connections.delete(item.id); }
        catch (error) { cleanupErrors.push(String(error && error.message ? error.message : error)); }
      }
      await App.connections.refresh();
      const remaining = await window.api.connections.list();
      const sessions = await window.api.session.status();
      if (App.state.activeId !== passwordId && App.state.sessions[passwordId]?.state === 'connected') {
        try { await App.connections.setActive(passwordId); } catch (error) { cleanupErrors.push(String(error)); }
      }
      return { leftoverIds: leftovers.map((item) => item.id), cleanupErrors, remaining: remaining.length,
        sessions: sessions.map((item) => ({ id: item.id, state: item.state })), activeId: App.state.activeId };
    })()`);
    const configAfterRsa = fs.readFileSync(configPath, 'utf8');
    result.rsaLogin = { attempt: rsaAttempt, screenshot: rsaScreenshotPath,
      screenshotSha256: sha256(rsaScreenshotPath), cleanup: rsaCleanup,
      configContainsRsaKey: /PRIVATE KEY/.test(configAfterRsa),
      configContainsRsaProfileName: configAfterRsa.includes('B145 RSA UI') };
    result.checks.rsaPrivateKeyUiLogin = !rsaAttempt.saveError && !rsaAttempt.connectError
      && rsaAttempt.sessionState === 'connected'
      && rsaAttempt.sessionStatus?.state === 'connected'
      && rsaAttempt.profile?.authType === 'key' && rsaAttempt.profile?.hasPrivateKey === true
      && rsaAttempt.profile?.hasPassword === false && rsaAttempt.profile?.hasPassphrase === false
      && rsaAttempt.profile?.leaksKeyMaterial === false
      && rsaAttempt.cwd === '/' && rsaAttempt.treePaths.includes('/hello.txt')
      && rsaCleanup.remaining === 2
      && rsaCleanup.sessions.length === 2
      && !rsaCleanup.sessions.some((item) => item.id === rsaAttempt.profile?.id)
      && rsaCleanup.sessions.find((item) => item.id === connectionInteraction.connectionId)?.state === 'connected'
      && !/PRIVATE KEY/.test(configAfterRsa) && !configAfterRsa.includes('B145 RSA UI');

    // --- F1/F2/F3/F4/F5 acceptance: directory-tree descent, edit-and-reconnect
    // against a second fixture port, server-side close/reconnect, explicit
    // credential clearing, and the B2 hint after repeated language switches.
    // Each stage records its own evidence so one product failure cannot hide
    // the rest of the suite.
    const newCoverage = { startedAt: new Date().toISOString() };
    result.newCoverage = newCoverage;
    const targetSwitchName = `B146 target switch ${Date.now()}`;
    const clearPasswordName = `B146 clear password ${Date.now()}`;
    const keyPathName = `B146 key path ${Date.now()}`;
    tempKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-accept-key-'));
    const tempKeyPath = path.join(tempKeyDir, 'fixture-user-key');
    fs.writeFileSync(tempKeyPath, fixture.endpoint.userPrivateKey);
    newCoverage.tempKeyPath = tempKeyPath;
    let targetProfileId = null;
    let clearPasswordProfileId = null;
    let keyPathProfileId = null;

    // F1: roots and directories must expand/list instead of opening as files.
    try {
      const f1 = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const input = document.getElementById('path-input');
        input.value = '/';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && document.querySelector('.tree-node[data-path="/workspace"]'), 'root tree with workspace');
        const workspaceNode = document.querySelector('.tree-node[data-path="/workspace"]');
        const stat = await window.api.fs.stat(passwordId, '/workspace');
        const entries = (await window.api.fs.list(passwordId, '/')).entries;
        const entry = entries.find((item) => item.path === '/workspace') || null;
        const openBefore = App.state.openFile ? App.state.openFile.path : null;
        const toasts = [];
        const originalToast = App.toast;
        App.toast = (message, options = {}) => {
          toasts.push({ message: String(message), type: options.type || 'info' });
          return originalToast(message, options);
        };
        try {
          workspaceNode.click();
          await wait(() => {
            const list = workspaceNode.parentElement.querySelector('ul');
            return list && !list.hidden && !!list.querySelector('.tree-node[data-path="/workspace/project"]');
          }, 'workspace children');
          const workspaceList = workspaceNode.parentElement.querySelector('ul');
          const projectNode = workspaceList.querySelector('.tree-node[data-path="/workspace/project"]');
          const workspaceChildren = [...workspaceList.children]
            .map((li) => li.querySelector('.tree-node')).filter(Boolean).map((node) => node.dataset.path);
          projectNode.click();
          await wait(() => {
            const list = projectNode.parentElement.querySelector('ul');
            return list && !list.hidden && !!list.querySelector('.tree-node[data-path="/workspace/project/nested-note.txt"]');
          }, 'project children');
          const projectList = projectNode.parentElement.querySelector('ul');
          const projectChildren = [...projectList.children]
            .map((li) => li.querySelector('.tree-node')).filter(Boolean).map((node) => node.dataset.path);
          return {
            cwd: App.state.cwd,
            workspace: { exists: !!workspaceNode, statType: stat.type, listType: entry ? entry.type : null,
              hasTwisty: !!workspaceNode.querySelector('.twisty'),
              twistyOpen: workspaceNode.querySelector('.twisty').classList.contains('open') },
            workspaceChildren, projectChildren,
            openBefore, openAfter: App.state.openFile ? App.state.openFile.path : null,
            selected: App.state.selected, toasts,
          };
        } finally { App.toast = originalToast; }
      })()`);
      newCoverage.f1 = f1;
    } catch (error) {
      newCoverage.f1Error = String(error && error.stack ? error.stack : error);
    }
    const f1 = newCoverage.f1;
    result.checks.f1DirectoryTreeExpandAndDescend = !!f1 && f1.cwd === '/'
      && f1.workspace.exists === true && f1.workspace.statType === 'dir' && f1.workspace.listType === 'dir'
      && f1.workspace.hasTwisty === true && f1.workspace.twistyOpen === true
      && f1.workspaceChildren.includes('/workspace/project')
      && f1.projectChildren.includes('/workspace/project/nested-note.txt')
      && f1.openBefore === f1.openAfter
      && f1.toasts.every((toast) => toast.type !== 'error' && toast.type !== 'warn');

    // F2/F3: both stages depend on the same throwaway profile, so they share a
    // try block; the follow-up cleanup below always runs.
    try {
      const f2Create = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const first = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
        const secondPort = ${fixture.endpoint ? secondFixture.endpoint.port : 0};
        const firstMarker = ${JSON.stringify('/first-target-marker.txt')};
        const secondMarker = ${JSON.stringify('/second-target-marker.txt')};
        const overlay = document.getElementById('modal-overlay');
        document.getElementById('btn-add-conn').click();
        const modal = document.getElementById('modal');
        const textInputs = [...modal.querySelectorAll('input[type="text"]')];
        [name, first.host, first.username, '', ''].forEach((value, index) => {
          if (textInputs[index]) textInputs[index].value = value;
        });
        modal.querySelector('input[type="number"]').value = String(first.port);
        modal.querySelector('input[type="password"]').value = 'testpass';
        const saveConnect = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save & connect');
        if (!saveConnect) throw new Error('Save & connect button missing');
        // "Save & connect" marks the session connected before setActive() has
        // finished the first file-tree load. This target and the connection
        // already on screen share the same fixture root, so the marker alone
        // can already be visible while the target tree is still loading. Track
        // init() completion so the sample below reads the finished target tree
        // instead of a transient loading state. The assertions themselves are
        // unchanged; only the sample timing is synchronized.
        const originalInit = App.files.init;
        const initIds = [];
        App.files.init = async (...args) => {
          try { return await originalInit.apply(App.files, args); }
          finally { initIds.push(args[0]); }
        };
        saveConnect.click();
        await wait(() => overlay.hidden, 'target profile modal close');
        await wait(() => App.state.connections.some((item) => item.name === name), 'target profile saved');
        const profile = App.state.connections.find((item) => item.name === name);
        await wait(() => App.state.activeId === profile.id && App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected', 'target session connected');
        await wait(() => initIds.includes(profile.id), 'target file tree init completed');
        App.files.init = originalInit;
        await wait(() => document.querySelector('.tree-node[data-path="' + CSS.escape(firstMarker) + '"]'), 'first fixture tree');
        const sessionStatus = await window.api.session.status();
        const created = { profileId: profile.id, profilePort: profile.port, activeId: App.state.activeId,
          session: sessionStatus.find((item) => item.id === profile.id) || null,
          cwd: App.state.cwd,
          treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path),
          hasFirstMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(firstMarker) + '"]'),
          hasSecondMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(secondMarker) + '"]') };
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('Target profile row missing for edit');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'target edit modal');
        const editModal = document.getElementById('modal');
        const portInput = editModal.querySelector('input[type="number"]');
        const portBefore = portInput.value;
        portInput.value = String(secondPort);
        const editSave = [...editModal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save & connect');
        if (!editSave) throw new Error('Edit Save & connect button missing');
        editSave.click();
        await wait(() => overlay.hidden, 'target edit modal close');
        await wait(() => {
          const current = App.state.connections.find((item) => item.id === profile.id);
          return current && current.port === secondPort;
        }, 'edited port persisted');
        await wait(() => document.querySelector('.tree-node[data-path="' + CSS.escape(secondMarker) + '"]'), 'second fixture tree');
        await wait(() => App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected', 'rebuilt session connected');
        const switchedProfile = App.state.connections.find((item) => item.id === profile.id);
        const switchedStatus = await window.api.session.status();
        return { created, portBefore, switched: { profilePort: switchedProfile.port, activeId: App.state.activeId,
          session: switchedStatus.find((item) => item.id === profile.id) || null,
          cwd: App.state.cwd,
          treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path),
          hasFirstMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(firstMarker) + '"]'),
          hasSecondMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(secondMarker) + '"]') } };
      })()`);
      targetProfileId = f2Create.created.profileId;
      newCoverage.f2Create = f2Create;

      const f2Click = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const targetId = ${JSON.stringify(targetSwitchName)};
        const profile = App.state.connections.find((item) => item.name === targetId);
        if (!profile) throw new Error('Target profile missing before click check');
        await App.connections.setActive(passwordId, { force: true });
        await wait(() => App.state.activeId === passwordId, 'main session active');
        const activeSessionsBefore = await window.api.settings.get('activeSessions', []);
        let connectCalls = 0;
        let disconnectCalls = 0;
        const realConnect = window.api.session.connect;
        const realDisconnect = window.api.session.disconnect;
        window.api.session.connect = (...args) => { connectCalls += 1; return realConnect.apply(null, args); };
        window.api.session.disconnect = (...args) => { disconnectCalls += 1; return realDisconnect.apply(null, args); };
        try {
          const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
          if (!row) throw new Error('Target profile row missing');
          row.click();
          await wait(() => App.state.activeId === profile.id, 'target activated by plain click');
          await new Promise((resolve) => setTimeout(resolve, 1500));
          await wait(() => document.querySelector('.tree-node[data-path="/second-target-marker.txt"]'), 'target tree after plain click');
          const status = await window.api.session.status();
          return { activeSessionsBefore, connectCalls, disconnectCalls, activeId: App.state.activeId,
            session: status.find((item) => item.id === profile.id) || null,
            hasSecondMarker: !!document.querySelector('.tree-node[data-path="/second-target-marker.txt"]'),
            treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path) };
        } finally {
          window.api.session.connect = realConnect;
          window.api.session.disconnect = realDisconnect;
        }
      })()`);
      newCoverage.f2Click = f2Click;
      if (!targetProfileId) targetProfileId = await cdp.evaluate(`(async () => {
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        return profile ? profile.id : null;
      })()`);

      result.checks.f2SaveConnectRebuildsSessionTarget = !!targetProfileId
        && f2Create.created.profilePort === fixture.endpoint.port
        && f2Create.created.session?.state === 'connected'
        && f2Create.created.hasFirstMarker === true && f2Create.created.hasSecondMarker === false
        && Number(f2Create.portBefore) === fixture.endpoint.port
        && f2Create.switched.profilePort === secondFixture.endpoint.port
        && f2Create.switched.session?.state === 'connected'
        && f2Create.switched.hasSecondMarker === true && f2Create.switched.hasFirstMarker === false;
      result.checks.f2PlainClickKeepsConnectedSession = !!f2Click
        && f2Click.activeSessionsBefore.includes(targetProfileId)
        && f2Click.connectCalls === 0 && f2Click.disconnectCalls === 0
        && f2Click.activeId === targetProfileId
        && f2Click.session?.state === 'connected'
        && f2Click.hasSecondMarker === true;

      // F3a: server-side close. The fixture ends the authenticated client and
      // the app must reap the stale handle on the next status poll.
      secondFixture.send('disconnect');
      const f3Close = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(targetSwitchName)};
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const profile = (await window.api.connections.list()).find((item) => item.name === id);
        if (!profile) throw new Error('Target profile disappeared before close check');
        const activeBefore = await window.api.settings.get('activeSessions', []);
        let observed = null;
        await wait(async () => {
          const statuses = await window.api.session.status();
          const active = await window.api.settings.get('activeSessions', []);
          observed = { session: statuses.find((item) => item.id === profile.id) || null, activeSessions: active,
            uiState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null };
          return observed.session && observed.session.state === 'disconnected' && !active.includes(profile.id);
        }, 'server close -> disconnected');
        await wait(() => App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'disconnected', 'ui disconnected');
        return { profileId: profile.id, activeBefore, observed,
          uiState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null };
      })()`);
      newCoverage.f3Close = f3Close;

      const f3UiReconnect = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(targetSwitchName)};
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const profile = (await window.api.connections.list()).find((item) => item.name === id);
        if (!profile) throw new Error('Target profile missing before UI reconnect');
        // Clicking the row of the *active* disconnected connection short-circuits
        // in onItemClick, so switch the workspace away first and then use the
        // normal sidebar reconnect path.
        await App.connections.setActive(passwordId, { force: true });
        await wait(() => App.state.activeId === passwordId, 'main active before sidebar reconnect');
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('Target row missing before UI reconnect');
        row.click();
        await wait(() => App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected', 'ui reconnect connected');
        await wait(() => document.querySelector('.tree-node[data-path="/second-target-marker.txt"]'), 'ui reconnect tree');
        const statuses = await window.api.session.status();
        const active = await window.api.settings.get('activeSessions', []);
        return { profileId: profile.id, session: statuses.find((item) => item.id === profile.id) || null,
          activeSessions: active, activeId: App.state.activeId,
          hasSecondMarker: !!document.querySelector('.tree-node[data-path="/second-target-marker.txt"]'),
          uiState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null };
      })()`);
      newCoverage.f3UiReconnect = f3UiReconnect;

      // F3b: the "Reconnect now" handler calls api.session.reconnect, which
      // tears down any dead handle and authenticates again.
      secondFixture.send('disconnect');
      const f3ApiReconnect = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === id);
        if (!profile) throw new Error('Target profile missing before API reconnect');
        let observed = null;
        await wait(async () => {
          const statuses = await window.api.session.status();
          const active = await window.api.settings.get('activeSessions', []);
          observed = { session: statuses.find((item) => item.id === profile.id) || null, activeSessions: active };
          return observed.session && observed.session.state === 'disconnected' && !active.includes(profile.id);
        }, 'second server close -> disconnected');
        await wait(() => App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'disconnected', 'ui second disconnected');
        const returned = await window.api.session.reconnect(profile.id);
        const statuses = await window.api.session.status();
        const active = await window.api.settings.get('activeSessions', []);
        const entries = (await window.api.fs.list(profile.id, '/')).entries;
        return { profileId: profile.id, observed, returned,
          session: statuses.find((item) => item.id === profile.id) || null, activeSessions: active,
          hasSecondMarker: entries.some((entry) => entry.path === '/second-target-marker.txt') };
      })()`);
      newCoverage.f3ApiReconnect = f3ApiReconnect;

      result.checks.f3ServerCloseMarksDisconnectedAndDeactivates = !!f3Close
        && f3Close.activeBefore.includes(targetProfileId)
        && f3Close.observed.session?.state === 'disconnected'
        && !f3Close.observed.activeSessions.includes(targetProfileId)
        && f3Close.uiState === 'disconnected';
      result.checks.f3ReconnectRestoresConnected = !!f3UiReconnect && !!f3ApiReconnect
        && f3UiReconnect.session?.state === 'connected'
        && f3UiReconnect.uiState === 'connected'
        && f3UiReconnect.activeSessions.includes(targetProfileId)
        && f3UiReconnect.hasSecondMarker === true
        && f3ApiReconnect.observed.session?.state === 'disconnected'
        && !f3ApiReconnect.observed.activeSessions.includes(targetProfileId)
        && f3ApiReconnect.returned === targetProfileId
        && f3ApiReconnect.session?.state === 'connected'
        && f3ApiReconnect.activeSessions.includes(targetProfileId)
        && f3ApiReconnect.hasSecondMarker === true;
    } catch (error) {
      newCoverage.f2f3Error = String(error && error.stack ? error.stack : error);
      result.checks.f2SaveConnectRebuildsSessionTarget = result.checks.f2SaveConnectRebuildsSessionTarget || false;
      result.checks.f2PlainClickKeepsConnectedSession = result.checks.f2PlainClickKeepsConnectedSession || false;
      result.checks.f3ServerCloseMarksDisconnectedAndDeactivates = result.checks.f3ServerCloseMarksDisconnectedAndDeactivates || false;
      result.checks.f3ReconnectRestoresConnected = result.checks.f3ReconnectRestoresConnected || false;
    }

    // F4a: clearing a saved password removes the credential and leaves the
    // profile unable to reconnect without a new password.
    try {
      const f4PasswordSave = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(clearPasswordName)};
        const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
        const overlay = document.getElementById('modal-overlay');
        document.getElementById('btn-add-conn').click();
        const modal = document.getElementById('modal');
        const textInputs = [...modal.querySelectorAll('input[type="text"]')];
        [name, endpoint.host, endpoint.username, '', ''].forEach((value, index) => {
          if (textInputs[index]) textInputs[index].value = value;
        });
        modal.querySelector('input[type="number"]').value = String(endpoint.port);
        modal.querySelector('input[type="password"]').value = 'testpass';
        [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save & connect').click();
        await wait(() => overlay.hidden, 'clear-password profile modal close');
        await wait(() => App.state.connections.some((item) => item.name === name), 'clear-password profile saved');
        const profile = App.state.connections.find((item) => item.name === name);
        await wait(() => App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected', 'clear-password session connected');
        const secretName = 'srs-tauri:connection:' + profile.id + ':password';
        const credentialBefore = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('Clear-password row missing');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'clear-password edit modal');
        const editModal = document.getElementById('modal');
        const clearLabel = [...editModal.querySelectorAll('label.check-row')]
          .find((label) => /Clear saved password|清除已保存的密码/i.test(label.textContent));
        const clearInput = clearLabel ? clearLabel.querySelector('input[type="checkbox"]') : null;
        const passwordInput = editModal.querySelector('input[type="password"]');
        if (!clearInput) throw new Error('Clear saved password checkbox missing');
        const rowState = { present: true, label: clearLabel.textContent.trim(),
          passwordPlaceholder: passwordInput ? passwordInput.placeholder : null };
        clearInput.click();
        const checked = { checked: clearInput.checked, passwordDisabled: passwordInput.disabled,
          passwordValue: passwordInput.value };
        const save = [...editModal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save');
        if (!save) throw new Error('Edit Save button missing');
        save.click();
        await wait(() => overlay.hidden, 'clear-password save close');
        await wait(async () => {
          const current = (await window.api.connections.list()).find((item) => item.id === profile.id);
          return current && current.has_password === false;
        }, 'has_password false after clear');
        const current = (await window.api.connections.list()).find((item) => item.id === profile.id);
        const credentialAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        return { profileId: profile.id, profileName: name, credentialName: secretName,
          before: { hasPassword: profile.has_password, credential: credentialBefore },
          rowState, checked,
          after: { hasPassword: current.has_password, hasPassphrase: current.has_passphrase,
            hasPrivateKey: current.has_private_key, authType: current.authType },
          credentialAfter };
      })()`);
      clearPasswordProfileId = f4PasswordSave.profileId;
      newCoverage.f4PasswordSave = f4PasswordSave;
      const configAfterClear = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const configProfile = configAfterClear.connections.find((item) => item.id === clearPasswordProfileId);
      newCoverage.f4PasswordConfig = { hasPassword: configProfile?.hasPassword ?? null,
        passwordField: configProfile ? Object.prototype.hasOwnProperty.call(configProfile, 'password') : null };
      const f4PasswordReconnect = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(clearPasswordProfileId)};
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const credentialName = ${JSON.stringify(f4PasswordSave.credentialName)};
        await window.api.session.disconnect(id);
        const statusAfterDisconnect = await window.api.session.status();
        let reconnectError = null;
        try {
          await window.api.session.connect(id);
        } catch (error) {
          let code = null;
          if (error && typeof error.code === 'string') code = error.code;
          else {
            try { code = JSON.parse(String(error && error.message)).code || null; } catch { code = null; }
          }
          reconnectError = { code, message: error && error.message != null ? String(error.message) : String(error) };
        }
        const statusAfterAttempt = await window.api.session.status();
        const credentialStill = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: credentialName });
        await App.connections.setActive(passwordId, { force: true });
        await window.api.connections.delete(id);
        await App.connections.refresh();
        const remaining = (await window.api.connections.list()).map((item) => item.id);
        return { reconnectError, credentialStill, remaining,
          afterDisconnect: statusAfterDisconnect.find((item) => item.id === id) || null,
          afterAttempt: statusAfterAttempt.find((item) => item.id === id) || null };
      })()`);
      newCoverage.f4PasswordReconnect = f4PasswordReconnect;
      result.checks.f4ClearSavedPassword = f4PasswordSave.before.hasPassword === true
        && f4PasswordSave.before.credential === true
        && f4PasswordSave.rowState.present === true
        && /Clear saved password|清除已保存的密码/i.test(f4PasswordSave.rowState.label)
        && f4PasswordSave.checked.checked === true && f4PasswordSave.checked.passwordDisabled === true
        && f4PasswordSave.checked.passwordValue === ''
        && f4PasswordSave.after.hasPassword === false
        && f4PasswordSave.credentialAfter === false
        && newCoverage.f4PasswordConfig.hasPassword === false
        && newCoverage.f4PasswordConfig.passwordField === false
        && f4PasswordReconnect.afterDisconnect?.state === 'disconnected'
        && f4PasswordReconnect.afterAttempt?.state === 'disconnected'
        && f4PasswordReconnect.credentialStill === false
        && f4PasswordReconnect.reconnectError?.code === 'validation'
        && /Password .*required/i.test(f4PasswordReconnect.reconnectError?.message || '')
        && !f4PasswordReconnect.remaining.includes(clearPasswordProfileId);
    } catch (error) {
      newCoverage.f4PasswordError = String(error && error.stack ? error.stack : error);
      result.checks.f4ClearSavedPassword = false;
    }

    // F4b: a stored inline key must be dropped when the user saves a key file
    // path instead; the path itself then authenticates.
    try {
      const f4KeySave = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(keyPathName)};
        const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
        const privateKey = ${JSON.stringify(fixture.endpoint.userPrivateKey)};
        const keyPath = ${JSON.stringify(tempKeyPath)};
        const overlay = document.getElementById('modal-overlay');
        document.getElementById('btn-add-conn').click();
        const modal = document.getElementById('modal');
        const keyRadio = [...modal.querySelectorAll('.radio-row label')].find((label) => label.textContent.trim() === 'Private key');
        if (!keyRadio) throw new Error('Private key auth option missing');
        keyRadio.click();
        const textInputs = [...modal.querySelectorAll('input[type="text"]')];
        [name, endpoint.host, endpoint.username, '', ''].forEach((value, index) => {
          if (textInputs[index]) textInputs[index].value = value;
        });
        modal.querySelector('input[type="number"]').value = String(endpoint.port);
        modal.querySelector('textarea').value = privateKey;
        [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save').click();
        await wait(() => overlay.hidden, 'inline-key modal close');
        await wait(() => App.state.connections.some((item) => item.name === name), 'inline-key profile saved');
        let profile = (await window.api.connections.list()).find((item) => item.name === name);
        const secretName = 'srs-tauri:connection:' + profile.id + ':privateKey';
        const credentialBefore = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        const before = { profileId: profile.id, hasPrivateKey: profile.has_private_key,
          hasPassword: profile.has_password, credential: credentialBefore, privateKeyPath: profile.privateKeyPath };
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('Inline-key row missing');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'inline-key edit modal');
        const editModal = document.getElementById('modal');
        const editTexts = [...editModal.querySelectorAll('input[type="text"]')];
        editTexts[4].value = keyPath;
        editModal.querySelector('textarea').value = '';
        [...editModal.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save').click();
        await wait(() => overlay.hidden, 'key-path save close');
        await wait(async () => {
          const current = (await window.api.connections.list()).find((item) => item.id === profile.id);
          return current && current.privateKeyPath === keyPath && current.has_private_key === false;
        }, 'key path saved without inline key');
        profile = (await window.api.connections.list()).find((item) => item.id === profile.id);
        const credentialAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        return { profileId: profile.id, profileName: name, secretName, before,
          after: { hasPrivateKey: profile.has_private_key, hasPassword: profile.has_password,
            privateKeyPath: profile.privateKeyPath, authType: profile.authType },
          credentialAfter };
      })()`);
      keyPathProfileId = f4KeySave.profileId;
      newCoverage.f4KeySave = f4KeySave;
      const configAfterKeyPath = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const keyConfigProfile = configAfterKeyPath.connections.find((item) => item.id === keyPathProfileId);
      newCoverage.f4KeyConfig = { hasPrivateKey: keyConfigProfile?.hasPrivateKey ?? null,
        privateKeyPath: keyConfigProfile?.privateKeyPath ?? null,
        containsInlineKey: /PRIVATE KEY/.test(JSON.stringify(keyConfigProfile || {})) };
      const f4KeyConnect = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(keyPathProfileId)};
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const returned = await window.api.session.connect(id);
        const statuses = await window.api.session.status();
        const entries = (await window.api.fs.list(id, '/')).entries;
        await window.api.session.disconnect(id);
        await window.api.connections.delete(id);
        await App.connections.refresh();
        const remaining = (await window.api.connections.list()).map((item) => item.id);
        return { returned, session: statuses.find((item) => item.id === id) || null,
          hasFirstMarker: entries.some((entry) => entry.path === '/first-target-marker.txt'), remaining };
      })()`);
      newCoverage.f4KeyConnect = f4KeyConnect;
      result.checks.f4InlineKeyClearedWhenPathSaved = f4KeySave.before.hasPrivateKey === true
        && f4KeySave.before.credential === true
        && f4KeySave.after.hasPrivateKey === false
        && f4KeySave.after.authType === 'key'
        && f4KeySave.after.privateKeyPath === tempKeyPath
        && f4KeySave.credentialAfter === false
        && newCoverage.f4KeyConfig.hasPrivateKey === false
        && newCoverage.f4KeyConfig.privateKeyPath === tempKeyPath
        && newCoverage.f4KeyConfig.containsInlineKey === false
        && f4KeyConnect.returned === keyPathProfileId
        && f4KeyConnect.session?.state === 'connected'
        && f4KeyConnect.hasFirstMarker === true
        && !f4KeyConnect.remaining.includes(keyPathProfileId);
    } catch (error) {
      newCoverage.f4KeyError = String(error && error.stack ? error.stack : error);
      result.checks.f4InlineKeyClearedWhenPathSaved = false;
    }

    // F5: the file-toolbar titles must track the active language exactly. After
    // every switch each title has to equal the current language's base text,
    // with no leftover base text from the previous language and no B2 suffix.
    try {
      const f5 = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 10000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const ids = ['btn-new-dir', 'btn-upload', 'btn-download', 'btn-rename', 'btn-delete'];
        const snapshot = () => ids.map((id) => {
          const button = document.getElementById(id);
          const key = button ? button.dataset.i18nTitle : null;
          const base = key ? t(key) : '';
          const title = button ? button.title : '';
          return { id, key, disabled: button ? button.disabled : null, base, title,
            exact: !!base && title === base,
            b2Count: (title.match(/B2/g) || []).length };
        });
        const startSnap = snapshot();
        const startLang = getLang();
        const snapshots = [];
        for (const lang of ['zh', 'en']) {
          document.querySelector('#lang-switch [data-lang="' + lang + '"]').click();
          await wait(() => getLang() === lang, 'f5 switch ' + lang);
          await new Promise((resolve) => setTimeout(resolve, 250));
          snapshots.push({ lang, items: snapshot() });
        }
        return { startLang, startSnap, snapshots, endLang: getLang() };
      })()`);
      newCoverage.f5 = f5;
      result.checks.f5FileTitlesMatchCurrentLanguage = !!f5
        && f5.startLang === 'en'
        && f5.startSnap.length === 5
        && f5.snapshots.length === 2
        && f5.snapshots[0].lang === 'zh' && f5.snapshots[1].lang === 'en'
        && f5.endLang === 'en'
        && f5.snapshots.every((snapshot) => snapshot.items.length === 5
          && snapshot.items.every((item) => !!item.base && item.exact === true
            && item.b2Count === 0 && item.disabled === false))
        // Every title differs between zh and en, so "no old-language residue"
        // is observable: an unchanged title cannot match both bases.
        && f5.snapshots[0].items.every((item, index) => item.base !== f5.snapshots[1].items[index].base
          && item.title !== f5.snapshots[1].items[index].base
          && f5.snapshots[1].items[index].title !== item.base)
        // The switch away from the starting (en) titles must not leave the
        // starting language's text behind either.
        && f5.startSnap.every((item, index) => f5.snapshots[0].items[index].title !== item.base);
    } catch (error) {
      newCoverage.f5Error = String(error && error.stack ? error.stack : error);
      result.checks.f5FileTitlesMatchCurrentLanguage = false;
    }

    // F6: a fixture-side close leaves the same profile active. Clicking that
    // row in the sidebar must rebuild the transport instead of short-circuiting
    // as "already open"; a following click on the rebuilt, connected row must
    // stay a no-op and never call session.connect/disconnect again.
    const f6RowMarkerName = 'f6-active-row-refresh.txt';
    try {
      const f6Pre = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F6 target profile missing');
        const statuses = await window.api.session.status();
        const live = statuses.find((item) => item.id === profile.id);
        if (!live || live.state !== 'connected') await window.api.session.connect(profile.id);
        App.connections.setState(profile.id, 'connected');
        await App.connections.setActive(profile.id, { force: true });
        await wait(() => App.state.activeId === profile.id
          && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected',
          'f6 precondition');
        return { profileId: profile.id, activeId: App.state.activeId,
          uiState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null };
      })()`);
      newCoverage.f6Pre = f6Pre;
      secondFixture.send('disconnect');
      const f6Dropped = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F6 target profile missing after drop');
        await wait(async () => {
          const statuses = await window.api.session.status();
          const live = statuses.find((item) => item.id === profile.id);
          return !!live && live.state === 'disconnected'
            && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'disconnected';
        }, 'f6 fixture close -> disconnected');
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        return { profileId: profile.id, activeId: App.state.activeId,
          uiState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null,
          rowActive: !!row && row.classList.contains('active'),
          bannerHidden: document.getElementById('conn-reconnect').hidden,
          activeInSettings: (await window.api.settings.get('activeSessions', [])).includes(profile.id) };
      })()`);
      newCoverage.f6Dropped = f6Dropped;
      // Created only after the drop, so the pre-drop tree cannot satisfy the
      // post-click assertion and only a real reload can surface this node.
      fs.writeFileSync(path.join(secondFixture.endpoint.root, f6RowMarkerName), 'f6 active-row refresh\n');
      const f6Click = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const marker = ${JSON.stringify(`/${f6RowMarkerName}`)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F6 target profile missing before click');
        const profileId = profile.id;
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profileId) + '"]');
        if (!row) throw new Error('F6 active row missing');
        const rowWasActive = row.classList.contains('active');
        let connectCalls = 0;
        let disconnectCalls = 0;
        const realConnect = window.api.session.connect;
        const realDisconnect = window.api.session.disconnect;
        window.api.session.connect = (...args) => { connectCalls += 1; return realConnect.apply(null, args); };
        window.api.session.disconnect = (...args) => { disconnectCalls += 1; return realDisconnect.apply(null, args); };
        try {
          const activeBefore = App.state.activeId;
          row.click();
          await wait(() => !!App.state.sessions[profileId] && App.state.sessions[profileId].state === 'connected',
            'f6 active-row rebuild connected');
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'), 'f6 rebuilt tree');
          const statuses = await window.api.session.status();
          const afterRebuild = { rowWasActive, activeBefore, connectCalls, disconnectCalls,
            activeId: App.state.activeId,
            uiState: App.state.sessions[profileId] ? App.state.sessions[profileId].state : null,
            hasMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'),
            activeInSettings: (await window.api.settings.get('activeSessions', [])).includes(profileId),
            backend: statuses.find((item) => item.id === profileId) || null };
          const rowAgain = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profileId) + '"]');
          if (!rowAgain) throw new Error('F6 row missing before second click');
          rowAgain.click();
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const statusesSecond = await window.api.session.status();
          const secondClick = { connectCalls, disconnectCalls, activeId: App.state.activeId,
            rowActive: rowAgain.classList.contains('active'),
            uiState: App.state.sessions[profileId] ? App.state.sessions[profileId].state : null,
            backend: statusesSecond.find((item) => item.id === profileId) || null };
          return { profileId, afterRebuild, secondClick };
        } finally {
          window.api.session.connect = realConnect;
          window.api.session.disconnect = realDisconnect;
        }
      })()`);
      newCoverage.f6Click = f6Click;
      result.checks.f6ActiveDisconnectedClickRebuilds = !!f6Pre && !!f6Dropped && !!f6Click
        && f6Pre.activeId === targetProfileId
        && f6Dropped.activeId === targetProfileId
        && f6Dropped.uiState === 'disconnected'
        && f6Dropped.rowActive === true
        && f6Dropped.bannerHidden === false
        && f6Click.afterRebuild.rowWasActive === true
        && f6Click.afterRebuild.activeBefore === targetProfileId
        && f6Click.afterRebuild.connectCalls >= 1
        && f6Click.afterRebuild.activeId === targetProfileId
        && f6Click.afterRebuild.uiState === 'connected'
        && f6Click.afterRebuild.backend?.state === 'connected'
        && f6Click.afterRebuild.hasMarker === true
        && f6Click.afterRebuild.activeInSettings === true
        && f6Click.secondClick.connectCalls === f6Click.afterRebuild.connectCalls
        && f6Click.secondClick.disconnectCalls === f6Click.afterRebuild.disconnectCalls
        && f6Click.secondClick.uiState === 'connected'
        && f6Click.secondClick.backend?.state === 'connected'
        && f6Click.secondClick.activeId === targetProfileId;
    } catch (error) {
      newCoverage.f6Error = String(error && error.stack ? error.stack : error);
      result.checks.f6ActiveDisconnectedClickRebuilds = false;
    }

    // F7: the manual reconnect banner must appear for the active dropped
    // session, and #btn-reconnect-now must restore the transport, hide the
    // banner and refresh both the file tree and the forwards panel.
    const f7MarkerName = 'f7-manual-reconnect-refresh.txt';
    try {
      const f7Pre = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F7 target profile missing');
        const statuses = await window.api.session.status();
        const live = statuses.find((item) => item.id === profile.id);
        if (!live || live.state !== 'connected') await window.api.session.connect(profile.id);
        App.connections.setState(profile.id, 'connected');
        await App.connections.setActive(profile.id, { force: true });
        await wait(() => App.state.activeId === profile.id
          && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected',
          'f7 precondition');
        return { profileId: profile.id, activeId: App.state.activeId,
          bannerHidden: document.getElementById('conn-reconnect').hidden };
      })()`);
      newCoverage.f7Pre = f7Pre;
      secondFixture.send('disconnect');
      const f7Banner = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F7 target profile missing after drop');
        await wait(async () => {
          const statuses = await window.api.session.status();
          const live = statuses.find((item) => item.id === profile.id);
          return !!live && live.state === 'disconnected'
            && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'disconnected';
        }, 'f7 fixture close -> disconnected');
        await wait(() => document.getElementById('conn-reconnect').hidden === false, 'f7 banner shown');
        const banner = document.getElementById('conn-reconnect');
        const button = document.getElementById('btn-reconnect-now');
        return { profileId: profile.id, activeId: App.state.activeId, lang: getLang(),
          expectedText: t('reconnect.disconnected'),
          banner: { hidden: banner.hidden, state: banner.dataset.state || null },
          text: document.getElementById('reconnect-text').textContent,
          button: { disabled: button.disabled, text: button.textContent.trim() },
          activeInSettings: (await window.api.settings.get('activeSessions', [])).includes(profile.id) };
      })()`);
      newCoverage.f7Banner = f7Banner;
      fs.writeFileSync(path.join(secondFixture.endpoint.root, f7MarkerName), 'f7 manual reconnect refresh\n');
      const f7Retry = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const marker = ${JSON.stringify(`/${f7MarkerName}`)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F7 target profile missing before retry');
        const profileId = profile.id;
        const banner = document.getElementById('conn-reconnect');
        let loadRootCalls = 0;
        let portsRefreshCalls = 0;
        const realLoadRoot = App.files.loadRoot;
        const realPortsRefresh = App.ports.refresh;
        App.files.loadRoot = async function (...args) { loadRootCalls += 1; return realLoadRoot.apply(App.files, args); };
        App.ports.refresh = async function (...args) { portsRefreshCalls += 1; return realPortsRefresh.apply(App.ports, args); };
        try {
          const forwardsBefore = (App.state.forwards || []).length;
          document.getElementById('btn-reconnect-now').click();
          await wait(() => !!App.state.sessions[profileId] && App.state.sessions[profileId].state === 'connected',
            'f7 manual retry connected');
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'), 'f7 refreshed tree');
          await wait(() => banner.hidden === true, 'f7 banner hidden');
          await new Promise((resolve) => setTimeout(resolve, 500));
          const statuses = await window.api.session.status();
          return { profileId, bannerHidden: banner.hidden, loadRootCalls, portsRefreshCalls,
            forwardsBefore, forwardsAfter: (App.state.forwards || []).length,
            activeId: App.state.activeId,
            uiState: App.state.sessions[profileId] ? App.state.sessions[profileId].state : null,
            hasMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'),
            activeInSettings: (await window.api.settings.get('activeSessions', [])).includes(profileId),
            backend: statuses.find((item) => item.id === profileId) || null };
        } finally {
          App.files.loadRoot = realLoadRoot;
          App.ports.refresh = realPortsRefresh;
        }
      })()`);
      newCoverage.f7Retry = f7Retry;
      result.checks.f7ReconnectBannerManualRetry = !!f7Banner && !!f7Retry
        && f7Banner.activeId === targetProfileId
        && f7Banner.banner.hidden === false
        && f7Banner.banner.state === 'failed'
        && !!f7Banner.expectedText && f7Banner.expectedText.length > 0
        && f7Banner.expectedText !== 'reconnect.disconnected'
        && f7Banner.text === f7Banner.expectedText
        && f7Banner.button.disabled === false
        && f7Retry.activeId === targetProfileId
        && f7Retry.bannerHidden === true
        && f7Retry.loadRootCalls >= 1
        && f7Retry.portsRefreshCalls >= 1
        && f7Retry.uiState === 'connected'
        && f7Retry.backend?.state === 'connected'
        && f7Retry.hasMarker === true
        && f7Retry.activeInSettings === true;
    } catch (error) {
      newCoverage.f7Error = String(error && error.stack ? error.stack : error);
      result.checks.f7ReconnectBannerManualRetry = false;
    }

    // F8: on top of F5, switching zh -> en and back must leave each title
    // strictly equal to the new language's base text, never the other
    // language's text and never a B2 suffix, in both directions.
    try {
      const f8 = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 10000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const ids = ['btn-new-dir', 'btn-upload', 'btn-download', 'btn-rename', 'btn-delete'];
        const snapshot = () => ids.map((id) => {
          const button = document.getElementById(id);
          const key = button ? button.dataset.i18nTitle : null;
          const base = key ? t(key) : '';
          const title = button ? button.title : '';
          return { id, key, base, title, disabled: button ? button.disabled : null,
            b2Count: (title.match(/B2/g) || []).length,
            exact: !!base && title === base };
        });
        const startLang = getLang();
        const snapshots = [];
        for (const lang of ['zh', 'en']) {
          document.querySelector('#lang-switch [data-lang="' + lang + '"]').click();
          await wait(() => getLang() === lang, 'f8 switch ' + lang);
          await new Promise((resolve) => setTimeout(resolve, 250));
          snapshots.push({ lang, items: snapshot() });
        }
        return { startLang, endLang: getLang(), snapshots };
      })()`);
      newCoverage.f8 = f8;
      result.checks.f8FileTitleLocaleStrictAcrossSwitches = !!f8
        && f8.startLang === 'en'
        && f8.endLang === 'en'
        && f8.snapshots.length === 2
        && f8.snapshots[0].lang === 'zh' && f8.snapshots[1].lang === 'en'
        && f8.snapshots.every((snapshot) => snapshot.items.length === 5
          && snapshot.items.every((item) => item.disabled === false
            && !!item.base && item.exact === true && item.b2Count === 0))
        && f8.snapshots[0].items.every((item, index) => item.base !== f8.snapshots[1].items[index].base
          && item.title !== f8.snapshots[1].items[index].base
          && f8.snapshots[1].items[index].title !== item.base);
    } catch (error) {
      newCoverage.f8Error = String(error && error.stack ? error.stack : error);
      result.checks.f8FileTitleLocaleStrictAcrossSwitches = false;
    }

    // F9a/F9b: browsing a private-key FILE loads its content into the form and
    // saves it as an inline credential (no file path is persisted). Reopening
    // the profile and saving it verbatim must keep that inline key; only
    // editing the key path to a different full path may drop it, after which
    // the path itself has to authenticate.
    const browseKeyName = `B147 browse key ${Date.now()}`;
    const deleteDisconnectedName = `B147 delete disconnected ${Date.now()}`;
    const deleteReapedName = `B147 delete reaped ${Date.now()}`;
    const changedKeyPath = path.join(tempKeyDir, 'changed-user-key');
    fs.writeFileSync(changedKeyPath, fixture.endpoint.userPrivateKey);
    newCoverage.changedKeyPath = changedKeyPath;
    newCoverage.browsedKeyFile = tempKeyPath;
    let browseKeyProfileId = null;
    let deleteDisconnectedId = null;
    let deleteReapedId = null;
    try {
      await cdp.send('DOM.enable');
      const f9Form = await cdp.evaluate(`(async () => {
        const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
        const name = ${JSON.stringify(browseKeyName)};
        document.getElementById('btn-add-conn').click();
        const modal = document.getElementById('modal');
        const keyRadio = [...modal.querySelectorAll('.radio-row label')].find((label) => label.textContent.trim() === 'Private key');
        if (!keyRadio) throw new Error('Private key auth option missing for the browse check');
        keyRadio.click();
        const textInputs = [...modal.querySelectorAll('input[type="text"]')];
        [name, endpoint.host, endpoint.username, '', ''].forEach((value, index) => {
          if (textInputs[index]) textInputs[index].value = value;
        });
        modal.querySelector('input[type="number"]').value = String(endpoint.port);
        const fileInput = modal.querySelector('input[type="file"]');
        const browseButton = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === t('conn.browse'));
        return { hasFileInput: !!fileInput, hasBrowseButton: !!browseButton,
          browseLabel: browseButton ? browseButton.textContent.trim() : null,
          keyRadioChecked: keyRadio.classList.contains('checked') };
      })()`);
      newCoverage.f9Form = f9Form;
      // Real file selection through the browser's file-input plumbing instead
      // of writing .value, so the page's own change handler reads the file.
      const f9Document = await cdp.send('DOM.getDocument', { depth: 1 });
      const f9Node = await cdp.send('DOM.querySelector', {
        nodeId: f9Document.root.nodeId, selector: '#modal input[type="file"]',
      });
      if (!f9Node.nodeId) throw new Error('Private key file input not found in the connection form');
      await cdp.send('DOM.setFileInputFiles', { files: [tempKeyPath], nodeId: f9Node.nodeId });
      const f9Browse = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 15000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const modal = document.getElementById('modal');
        await wait(() => {
          const area = modal.querySelector('textarea');
          return !!area && area.value.includes('PRIVATE KEY');
        }, 'browsed key content in the form');
        const textarea = modal.querySelector('textarea');
        const fileInput = modal.querySelector('input[type="file"]');
        const hint = fileInput ? fileInput.nextElementSibling : null;
        const keyPathInput = [...modal.querySelectorAll('input[type="text"]')][4];
        return { characters: textarea.value.length,
          hasKeyHeader: textarea.value.includes('BEGIN OPENSSH PRIVATE KEY'),
          hint: hint ? hint.textContent : null,
          expectedHint: t('conn.browse.loaded', { name: ${JSON.stringify(path.basename(tempKeyPath))} }),
          keyPathValue: keyPathInput ? keyPathInput.value : null,
          selectedFileName: fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0].name : null,
          selectedFileSize: fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0].size : null };
      })()`);
      newCoverage.f9Browse = f9Browse;
      const f9Saved = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(browseKeyName)};
        const overlay = document.getElementById('modal-overlay');
        const modal = document.getElementById('modal');
        const saveButton = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === t('conn.save'));
        if (!saveButton) throw new Error('Save button missing in the browse-key form');
        saveButton.click();
        await wait(() => overlay.hidden, 'browse key save close');
        await wait(() => App.state.connections.some((item) => item.name === name), 'browse key profile saved');
        const profile = App.state.connections.find((item) => item.name === name);
        const secretName = 'srs-tauri:connection:' + profile.id + ':privateKey';
        return { profileId: profile.id, profileName: name, secretName,
          authType: profile.authType, hasPrivateKey: profile.has_private_key,
          hasPassword: profile.has_password, hasPassphrase: profile.has_passphrase,
          privateKeyPath: profile.privateKeyPath,
          credential: await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName }),
          leaksKeyMaterial: JSON.stringify(profile).includes('PRIVATE KEY') };
      })()`);
      browseKeyProfileId = f9Saved.profileId;
      newCoverage.f9Saved = f9Saved;
      const configAfterBrowse = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const browseConfig = configAfterBrowse.connections.find((item) => item.id === browseKeyProfileId);
      newCoverage.f9Config = { hasPrivateKey: browseConfig?.hasPrivateKey ?? null,
        privateKeyPath: browseConfig?.privateKeyPath ?? null,
        containsInlineKey: /PRIVATE KEY/.test(JSON.stringify(browseConfig || {})) };
      const f9Connect = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(f9Saved.profileId)};
        const returned = await window.api.session.connect(id);
        const statuses = await window.api.session.status();
        const entries = (await window.api.fs.list(id, '/')).entries;
        return { returned, session: statuses.find((item) => item.id === id) || null,
          hasFirstMarker: entries.some((entry) => entry.path === '/first-target-marker.txt') };
      })()`);
      newCoverage.f9Connect = f9Connect;
      const f9Resave = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(f9Saved.profileId)};
        const secretName = ${JSON.stringify(f9Saved.secretName)};
        const overlay = document.getElementById('modal-overlay');
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
        if (!row) throw new Error('Browse-key row missing before the unchanged resave');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'browse key edit modal');
        const modal = document.getElementById('modal');
        const textarea = modal.querySelector('textarea');
        const keyPathInput = [...modal.querySelectorAll('input[type="text"]')][4];
        const clearRow = [...modal.querySelectorAll('label.check-row')]
          .find((label) => /Clear saved private-key content|清除已保存的私钥内容/i.test(label.textContent));
        const form = { clearRowPresent: !!clearRow, clearLabel: clearRow ? clearRow.textContent.trim() : null,
          textareaCharacters: textarea.value.length,
          keyPathValue: keyPathInput ? keyPathInput.value : null };
        const saveButton = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === t('conn.save'));
        if (!saveButton) throw new Error('Save button missing in the browse-key edit form');
        saveButton.click();
        await wait(() => overlay.hidden, 'unchanged resave close');
        await new Promise((resolve) => setTimeout(resolve, 300));
        const profile = (await window.api.connections.list()).find((item) => item.id === id);
        const credential = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        const reconnectReturned = await window.api.session.reconnect(id);
        const statuses = await window.api.session.status();
        const entries = (await window.api.fs.list(id, '/')).entries;
        return { form, after: { hasPrivateKey: profile.has_private_key, privateKeyPath: profile.privateKeyPath,
            authType: profile.authType, hasPassword: profile.has_password },
          credential, reconnectReturned,
          session: statuses.find((item) => item.id === id) || null,
          hasFirstMarker: entries.some((entry) => entry.path === '/first-target-marker.txt') };
      })()`);
      newCoverage.f9Resave = f9Resave;
      const configAfterResave = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const resaveConfig = configAfterResave.connections.find((item) => item.id === browseKeyProfileId);
      newCoverage.f9ResaveConfig = { hasPrivateKey: resaveConfig?.hasPrivateKey ?? null,
        privateKeyPath: resaveConfig?.privateKeyPath ?? null,
        containsInlineKey: /PRIVATE KEY/.test(JSON.stringify(resaveConfig || {})) };
      const f9Changed = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(f9Saved.profileId)};
        const secretName = ${JSON.stringify(f9Saved.secretName)};
        const nextPath = ${JSON.stringify(changedKeyPath)};
        const overlay = document.getElementById('modal-overlay');
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
        if (!row) throw new Error('Browse-key row missing before the changed-path save');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'changed key path edit modal');
        const modal = document.getElementById('modal');
        const keyPathInput = [...modal.querySelectorAll('input[type="text"]')][4];
        keyPathInput.value = nextPath;
        const saveButton = [...modal.querySelectorAll('button')].find((button) => button.textContent.trim() === t('conn.save'));
        if (!saveButton) throw new Error('Save button missing in the changed-path form');
        saveButton.click();
        await wait(() => overlay.hidden, 'changed key path save close');
        await wait(async () => {
          const current = (await window.api.connections.list()).find((item) => item.id === id);
          return !!current && current.privateKeyPath === nextPath && current.has_private_key === false;
        }, 'changed key path cleared the inline key');
        const profile = (await window.api.connections.list()).find((item) => item.id === id);
        const credential = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        const reconnectReturned = await window.api.session.reconnect(id);
        const statuses = await window.api.session.status();
        const entries = (await window.api.fs.list(id, '/')).entries;
        await window.api.session.disconnect(id);
        await window.api.connections.delete(id);
        await App.connections.refresh();
        return { after: { hasPrivateKey: profile.has_private_key, privateKeyPath: profile.privateKeyPath,
            authType: profile.authType },
          credential, reconnectReturned,
          session: statuses.find((item) => item.id === id) || null,
          hasFirstMarker: entries.some((entry) => entry.path === '/first-target-marker.txt'),
          remaining: (await window.api.connections.list()).map((item) => item.id),
          sessionAfterDelete: (await window.api.session.status()).find((item) => item.id === id) || null };
      })()`);
      newCoverage.f9Changed = f9Changed;
      const configAfterChanged = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const changedConfig = configAfterChanged.connections.find((item) => item.id === browseKeyProfileId);
      newCoverage.f9ChangedConfig = { present: !!changedConfig,
        hasPrivateKey: changedConfig?.hasPrivateKey ?? null,
        privateKeyPath: changedConfig?.privateKeyPath ?? null,
        containsInlineKey: /PRIVATE KEY/.test(JSON.stringify(changedConfig || {})) };
      result.checks.f9BrowseKeyFileResaveKeepsInlineKey = f9Form.hasFileInput === true
        && f9Form.hasBrowseButton === true && f9Form.keyRadioChecked === true
        && f9Browse.characters > 0 && f9Browse.hasKeyHeader === true
        && f9Browse.hint === f9Browse.expectedHint
        && f9Browse.selectedFileName === path.basename(tempKeyPath)
        && f9Browse.keyPathValue === ''
        && f9Saved.authType === 'key' && f9Saved.hasPrivateKey === true
        && f9Saved.hasPassword === false && f9Saved.hasPassphrase === false
        && f9Saved.privateKeyPath === '' && f9Saved.credential === true
        && f9Saved.leaksKeyMaterial === false
        && newCoverage.f9Config.hasPrivateKey === true
        && newCoverage.f9Config.privateKeyPath === ''
        && newCoverage.f9Config.containsInlineKey === false
        && f9Connect.session?.state === 'connected' && f9Connect.hasFirstMarker === true
        && f9Resave.form.clearRowPresent === true
        && f9Resave.form.textareaCharacters === 0
        && f9Resave.form.keyPathValue === ''
        && f9Resave.after.hasPrivateKey === true && f9Resave.after.authType === 'key'
        && f9Resave.after.privateKeyPath === ''
        && f9Resave.credential === true
        && newCoverage.f9ResaveConfig.hasPrivateKey === true
        && newCoverage.f9ResaveConfig.containsInlineKey === false
        && f9Resave.session?.state === 'connected' && f9Resave.hasFirstMarker === true;
      result.checks.f9ChangedKeyPathClearsInlineKey = f9Changed.after.hasPrivateKey === false
        && f9Changed.after.authType === 'key'
        && f9Changed.after.privateKeyPath === changedKeyPath
        && f9Changed.credential === false
        && newCoverage.f9ChangedConfig.present === false
        && newCoverage.f9ChangedConfig.containsInlineKey === false
        && f9Changed.session?.state === 'connected' && f9Changed.hasFirstMarker === true
        && !f9Changed.remaining.includes(browseKeyProfileId)
        && !f9Changed.sessionAfterDelete;
    } catch (error) {
      newCoverage.f9Error = String(error && error.stack ? error.stack : error);
      result.checks.f9BrowseKeyFileResaveKeepsInlineKey = false;
      result.checks.f9ChangedKeyPathClearsInlineKey = false;
    }

    // F10: a manual reconnect from the banner must lock the button, report the
    // in-flight state, and stay single-flight: repeated clicks may not start a
    // second session_connect. The bridge call is slowed by the harness (not by
    // the product) so the in-flight window is observable.
    const f10MarkerName = 'f10-manual-reconnect-single-flight.txt';
    try {
      const f10Pre = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F10 target profile missing');
        const statuses = await window.api.session.status();
        const live = statuses.find((item) => item.id === profile.id);
        if (!live || live.state !== 'connected') await window.api.session.connect(profile.id);
        App.connections.setState(profile.id, 'connected');
        await App.connections.setActive(profile.id, { force: true });
        await wait(() => App.state.activeId === profile.id
          && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'connected',
          'f10 precondition');
        return { profileId: profile.id, activeId: App.state.activeId,
          bannerHidden: document.getElementById('conn-reconnect').hidden };
      })()`);
      newCoverage.f10Pre = f10Pre;
      secondFixture.send('disconnect');
      const f10Dropped = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F10 target profile missing after drop');
        await wait(async () => {
          const statuses = await window.api.session.status();
          const live = statuses.find((item) => item.id === profile.id);
          return !!live && live.state === 'disconnected'
            && !!App.state.sessions[profile.id] && App.state.sessions[profile.id].state === 'disconnected';
        }, 'f10 fixture close -> disconnected');
        await wait(() => document.getElementById('conn-reconnect').hidden === false, 'f10 banner shown');
        const banner = document.getElementById('conn-reconnect');
        const button = document.getElementById('btn-reconnect-now');
        return { profileId: profile.id, activeId: App.state.activeId,
          sessionState: App.state.sessions[profile.id] ? App.state.sessions[profile.id].state : null,
          banner: { hidden: banner.hidden, state: banner.dataset.state || null },
          buttonDisabled: button.disabled };
      })()`);
      newCoverage.f10Dropped = f10Dropped;
      // Created only after the drop so the post-reconnect tree can prove the
      // workspace was really reloaded by the manual retry.
      fs.writeFileSync(path.join(secondFixture.endpoint.root, f10MarkerName), 'f10 single-flight reconnect\n');
      const f10Click = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 40000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(targetSwitchName)};
        const marker = ${JSON.stringify(`/${f10MarkerName}`)};
        const profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) throw new Error('F10 target profile missing before manual retry');
        const profileId = profile.id;
        const banner = document.getElementById('conn-reconnect');
        const button = document.getElementById('btn-reconnect-now');
        const expectedManualText = t('reconnect.manualConnecting');
        let reconnectCalls = 0;
        let connectCalls = 0;
        const realReconnect = window.api.session.reconnect;
        const realConnect = window.api.session.connect;
        window.api.session.reconnect = async (...args) => {
          reconnectCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 1500));
          return realReconnect.apply(null, args);
        };
        window.api.session.connect = (...args) => { connectCalls += 1; return realConnect.apply(null, args); };
        const sessionState = () => (App.state.sessions[profileId] ? App.state.sessions[profileId].state : null);
        try {
          const startedAt = Date.now();
          button.click();
          await wait(() => sessionState() === 'connecting', 'f10 in-flight connecting state', 5000);
          const inFlight = { disabled: button.disabled, bannerHidden: banner.hidden,
            bannerState: banner.dataset.state || null, sessionState: sessionState(),
            text: document.getElementById('reconnect-text').textContent,
            pending: App.connections.pending.has(profileId),
            reconnectCalls, connectCalls };
          // A disabled button swallows real clicks, so re-enable it to make the
          // second click reach the handler and prove the guard itself is what
          // prevents a parallel session_connect.
          button.disabled = false;
          button.click();
          await new Promise((resolve) => setTimeout(resolve, 400));
          const secondClick = { reconnectCalls, connectCalls, sessionState: sessionState(),
            text: document.getElementById('reconnect-text').textContent,
            bannerState: banner.dataset.state || null };
          button.click();
          await new Promise((resolve) => setTimeout(resolve, 200));
          const thirdClick = { reconnectCalls, connectCalls };
          await wait(() => sessionState() === 'connected', 'f10 manual reconnect connected');
          await wait(() => banner.hidden === true, 'f10 banner hidden after retry');
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'), 'f10 tree reloaded');
          await new Promise((resolve) => setTimeout(resolve, 300));
          const elapsedMs = Date.now() - startedAt;
          const statuses = await window.api.session.status();
          return { profileId, elapsedMs, inFlight, secondClick, thirdClick,
            reconnectCalls, connectCalls, expectedManualText,
            bannerHidden: banner.hidden, buttonDisabled: button.disabled,
            bannerState: banner.dataset.state || null,
            sessionState: sessionState(), activeId: App.state.activeId,
            pendingAfter: App.connections.pending.has(profileId),
            backend: statuses.find((item) => item.id === profileId) || null,
            hasMarker: !!document.querySelector('.tree-node[data-path="' + CSS.escape(marker) + '"]'),
            activeInSettings: (await window.api.settings.get('activeSessions', [])).includes(profileId) };
        } finally {
          window.api.session.reconnect = realReconnect;
          window.api.session.connect = realConnect;
        }
      })()`);
      newCoverage.f10Click = f10Click;
      result.checks.f10ManualReconnectSingleFlight = !!f10Pre && !!f10Dropped && !!f10Click
        && f10Pre.activeId === targetProfileId && f10Pre.bannerHidden === true
        && f10Dropped.activeId === targetProfileId
        && f10Dropped.sessionState === 'disconnected'
        && f10Dropped.banner.hidden === false && f10Dropped.banner.state === 'failed'
        && f10Dropped.buttonDisabled === false
        && f10Click.inFlight.sessionState === 'connecting'
        && f10Click.inFlight.disabled === true
        && f10Click.inFlight.bannerHidden === false
        && f10Click.inFlight.bannerState === 'connecting'
        && f10Click.inFlight.text === f10Click.expectedManualText
        && f10Click.inFlight.pending === true
        && f10Click.inFlight.reconnectCalls === 1 && f10Click.inFlight.connectCalls === 0
        && f10Click.secondClick.reconnectCalls === 1 && f10Click.secondClick.connectCalls === 0
        && f10Click.secondClick.sessionState === 'connecting'
        && f10Click.thirdClick.reconnectCalls === 1 && f10Click.thirdClick.connectCalls === 0
        && f10Click.reconnectCalls === 1 && f10Click.connectCalls === 1
        && f10Click.elapsedMs >= 1500
        && f10Click.sessionState === 'connected'
        && f10Click.bannerHidden === true
        && f10Click.buttonDisabled === false
        && f10Click.pendingAfter === false
        && f10Click.backend?.state === 'connected'
        && f10Click.hasMarker === true
        && f10Click.activeInSettings === true;
    } catch (error) {
      newCoverage.f10Error = String(error && error.stack ? error.stack : error);
      result.checks.f10ManualReconnectSingleFlight = false;
    }

    // F11: deleting a profile whose session is already gone (explicitly
    // disconnected, or reaped after the server closed it) must still clear the
    // configuration and credentials. The reaped case is proven to be the
    // "not found" path first, so the delete cannot rely on a live handle.
    let f11Evidence = null;
    try {
      thirdFixture = await startFixture();
      fs.writeFileSync(path.join(thirdFixture.endpoint.root, 'delete-reaped-marker.txt'), 'reaped delete marker\n');
      const f11Disconnected = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const endpoint = ${JSON.stringify({ host: fixture.endpoint.host, port: fixture.endpoint.port, username: fixture.endpoint.username })};
        const name = ${JSON.stringify(deleteDisconnectedName)};
        const created = await window.api.connections.save({ name, host: endpoint.host,
          port: endpoint.port, username: endpoint.username, authType: 'password', password: 'testpass' });
        const id = created.id;
        const connectReturned = await window.api.session.connect(id);
        const connectedStatus = (await window.api.session.status()).find((item) => item.id === id) || null;
        await window.api.session.disconnect(id);
        const afterDisconnect = (await window.api.session.status()).find((item) => item.id === id) || null;
        const codeOf = (error) => {
          if (error && typeof error.code === 'string') return error.code;
          const raw = error && error.message != null ? String(error.message) : '';
          try { return (JSON.parse(raw) || {}).code || null; } catch { return null; }
        };
        let secondDisconnect = { ok: false, code: null };
        try { await window.api.session.disconnect(id); secondDisconnect.ok = true; }
        catch (error) { secondDisconnect.code = codeOf(error); }
        await App.connections.refresh();
        const toasts = [];
        const originalToast = App.toast;
        App.toast = (message, options = {}) => {
          toasts.push({ message: String(message), type: options.type || 'info', title: options.title || null });
          return originalToast(message, options);
        };
        let deleteError = null;
        try {
          const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
          if (!row) throw new Error('Disconnected row missing before deletion');
          row.querySelector('.icon-btn.danger').click();
          await wait(() => !document.getElementById('modal-overlay').hidden, 'disconnected delete confirm open');
          const confirm = [...document.querySelectorAll('#modal .modal-foot button')]
            .find((button) => /^(Delete|删除)$/.test(button.textContent.trim()));
          if (!confirm) throw new Error('Delete confirmation button missing');
          confirm.click();
          await wait(() => !App.state.connections.some((item) => item.id === id), 'disconnected profile deleted');
        } catch (error) {
          deleteError = String(error && error.message ? error.message : error);
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
        App.toast = originalToast;
        const secretName = 'srs-tauri:connection:' + id + ':password';
        const credentialAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        return { id, secretName, connectReturned, connectedStatus, afterDisconnect, secondDisconnect,
          deleteError, toasts, credentialAfter,
          remaining: (await window.api.connections.list()).map((item) => item.id),
          sessionAfter: (await window.api.session.status()).find((item) => item.id === id) || null,
          uiStatePresent: !!App.state.sessions[id] };
      })()`);
      deleteDisconnectedId = f11Disconnected.id;
      const configAfterDisconnected = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      newCoverage.f11Disconnected = { ...f11Disconnected,
        configPresent: configAfterDisconnected.connections.some((item) => item.id === deleteDisconnectedId) };
      const f11ReapedConnect = await cdp.evaluate(`(async () => {
        const endpoint = ${JSON.stringify({ host: thirdFixture.endpoint.host, port: thirdFixture.endpoint.port, username: thirdFixture.endpoint.username })};
        const name = ${JSON.stringify(deleteReapedName)};
        const created = await window.api.connections.save({ name, host: endpoint.host,
          port: endpoint.port, username: endpoint.username, authType: 'password', password: 'testpass' });
        const returned = await window.api.session.connect(created.id);
        const status = (await window.api.session.status()).find((item) => item.id === created.id) || null;
        return { id: created.id, returned, status };
      })()`);
      deleteReapedId = f11ReapedConnect.id;
      newCoverage.f11ReapedConnect = f11ReapedConnect;
      thirdFixture.send('disconnect');
      const f11Reaped = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(f11ReapedConnect.id)};
        const name = ${JSON.stringify(deleteReapedName)};
        const codeOf = (error) => {
          if (error && typeof error.code === 'string') return error.code;
          const raw = error && error.message != null ? String(error.message) : '';
          try { return (JSON.parse(raw) || {}).code || null; } catch { return null; }
        };
        let reapedStatus = null;
        await wait(async () => {
          reapedStatus = (await window.api.session.status()).find((item) => item.id === id) || null;
          return !!reapedStatus && reapedStatus.state === 'disconnected';
        }, 'f11 reaped status');
        let directDisconnect = { ok: false, code: null };
        try { await window.api.session.disconnect(id); directDisconnect.ok = true; }
        catch (error) { directDisconnect.code = codeOf(error); }
        await App.connections.refresh();
        const toasts = [];
        const originalToast = App.toast;
        App.toast = (message, options = {}) => {
          toasts.push({ message: String(message), type: options.type || 'info', title: options.title || null });
          return originalToast(message, options);
        };
        let deleteError = null;
        try {
          const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
          if (!row) throw new Error('Reaped row missing before deletion');
          row.querySelector('.icon-btn.danger').click();
          await wait(() => !document.getElementById('modal-overlay').hidden, 'reaped delete confirm open');
          const confirm = [...document.querySelectorAll('#modal .modal-foot button')]
            .find((button) => /^(Delete|删除)$/.test(button.textContent.trim()));
          if (!confirm) throw new Error('Delete confirmation button missing');
          confirm.click();
          await wait(() => !App.state.connections.some((item) => item.id === id), 'reaped profile deleted');
        } catch (error) {
          deleteError = String(error && error.message ? error.message : error);
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
        App.toast = originalToast;
        const secretName = 'srs-tauri:connection:' + id + ':password';
        const credentialAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        return { id, name, secretName, reapedStatus, directDisconnect, deleteError, toasts, credentialAfter,
          remaining: (await window.api.connections.list()).map((item) => item.id),
          sessionAfter: (await window.api.session.status()).find((item) => item.id === id) || null,
          uiStatePresent: !!App.state.sessions[id] };
      })()`);
      const configAfterReaped = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      newCoverage.f11Reaped = { ...f11Reaped,
        configPresent: configAfterReaped.connections.some((item) => item.id === f11Reaped.id) };
      const noErrorToast = (toasts) => Array.isArray(toasts)
        && !toasts.some((toast) => toast.type === 'error')
        && toasts.some((toast) => toast.type === 'success');
      result.checks.f11DeleteClearsDisconnectedAndReapedSessions =
        f11Disconnected.connectReturned === f11Disconnected.id
        && f11Disconnected.connectedStatus?.state === 'connected'
        && f11Disconnected.afterDisconnect?.state === 'disconnected'
        && f11Disconnected.secondDisconnect.ok === false
        && f11Disconnected.secondDisconnect.code === 'not_found'
        && !f11Disconnected.deleteError
        && noErrorToast(f11Disconnected.toasts)
        && f11Disconnected.credentialAfter === false
        && newCoverage.f11Disconnected.configPresent === false
        && !f11Disconnected.remaining.includes(f11Disconnected.id)
        && f11Disconnected.sessionAfter === null
        && f11Disconnected.uiStatePresent === false
        && f11ReapedConnect.returned === f11ReapedConnect.id
        && f11ReapedConnect.status?.state === 'connected'
        && f11Reaped.reapedStatus?.state === 'disconnected'
        && f11Reaped.directDisconnect.ok === false
        && f11Reaped.directDisconnect.code === 'not_found'
        && !f11Reaped.deleteError
        && noErrorToast(f11Reaped.toasts)
        && f11Reaped.credentialAfter === false
        && newCoverage.f11Reaped.configPresent === false
        && !f11Reaped.remaining.includes(f11Reaped.id)
        && f11Reaped.sessionAfter === null
        && f11Reaped.uiStatePresent === false;
      f11Evidence = { disconnected: newCoverage.f11Disconnected, reaped: newCoverage.f11Reaped };
    } catch (error) {
      newCoverage.f11Error = String(error && error.stack ? error.stack : error);
      result.checks.f11DeleteClearsDisconnectedAndReapedSessions = false;
    }
    result.f11Evidence = f11Evidence;
    newCoverage.browseKeyProfileId = browseKeyProfileId;
    newCoverage.deleteProfileIds = { disconnected: deleteDisconnectedId, reaped: deleteReapedId };

    // Remove every throwaway profile even if a stage above failed, and leave
    // the main session active for the restart/screenshot checks.
    try {
      const cleanupTemps = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 10000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const overlay = document.getElementById('modal-overlay');
        if (overlay && !overlay.hidden) {
          const cancel = [...document.querySelectorAll('#modal .modal-foot button')]
            .find((button) => /^(Cancel|取消)$/.test(button.textContent.trim()));
          if (cancel) cancel.click();
          await wait(() => overlay.hidden, 'cleanup modal close');
        }
        const prefixes = ${JSON.stringify([targetSwitchName, clearPasswordName, keyPathName, browseKeyName, deleteDisconnectedName, deleteReapedName])};
        const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
        const removed = [];
        const cleanupErrors = [];
        const list = await window.api.connections.list();
        for (const item of list) {
          if (!prefixes.some((prefix) => item.name.startsWith(prefix))) continue;
          try { await window.api.session.disconnect(item.id); } catch { /* already gone */ }
          try { await window.api.connections.delete(item.id); removed.push(item.id); }
          catch (error) { cleanupErrors.push(String(error && error.message ? error.message : error)); }
        }
        await App.connections.refresh();
        if (App.state.sessions[passwordId] && App.state.sessions[passwordId].state === 'connected') {
          try { await App.connections.setActive(passwordId, { force: true }); }
          catch (error) { cleanupErrors.push(String(error && error.message ? error.message : error)); }
        }
        const remaining = (await window.api.connections.list()).map((item) => ({ id: item.id, name: item.name }));
        const sessions = await window.api.session.status();
        return { removed, remaining, cleanupErrors, activeId: App.state.activeId,
          sessions: sessions.map((item) => ({ id: item.id, state: item.state })) };
      })()`);
      newCoverage.cleanup = cleanupTemps;
      const removedIds = new Set([...(cleanupTemps.removed || [])]);
      if (clearPasswordProfileId) removedIds.add(clearPasswordProfileId);
      if (keyPathProfileId) removedIds.add(keyPathProfileId);
      if (targetProfileId) removedIds.add(targetProfileId);
      if (browseKeyProfileId) removedIds.add(browseKeyProfileId);
      if (deleteDisconnectedId) removedIds.add(deleteDisconnectedId);
      if (deleteReapedId) removedIds.add(deleteReapedId);
      newCoverage.profileIds = [...removedIds];
    } catch (error) {
      newCoverage.cleanupError = String(error && error.stack ? error.stack : error);
    }
    // ---- B2 real-interaction acceptance -------------------------------------
    // Directory maintenance, chunked upload, download, symlink removal and the
    // exec tab are all driven through the real UI. Every result is also checked
    // against the fixture root on disk (or the per-run download directory), so a
    // UI-only illusion cannot satisfy any of these checks.
    const b2 = { startedAt: new Date().toISOString() };
    newCoverage.b2 = b2;
    const mainId = connectionInteraction.connectionId;
    const b2Stamp = Date.now();
    const fsPathOf = (remote) => path.join(fixture.endpoint.root, ...String(remote).split('/').filter(Boolean));
    const lstatOrNull = (remote) => { try { return fs.lstatSync(fsPathOf(remote)); } catch { return null; } };
    const readOrNull = (remote) => { try { return fs.readFileSync(fsPathOf(remote)); } catch { return null; } };

    // A) Directory maintenance through the toolbar: create (nested), rename,
    // then delete one empty and one non-empty directory.
    const dirA = `/b2-dir-${b2Stamp}`;
    const dirAName = `b2-dir-${b2Stamp}`;
    const dirARenamedName = `${dirAName}-renamed`;
    const dirARenamed = `/${dirARenamedName}`;
    const dirB = `${dirA}/nested`;
    const dirC = `${dirB}/deep`;
    const notePath = `${dirC}/note.txt`;
    const emptyDirName = `b2-empty-${b2Stamp}`;
    const emptyDir = `/${emptyDirName}`;
    const dirMain = { dirA, dirARenamed, dirB, dirC, notePath, emptyDir };
    b2.directory = dirMain;
    try {
      await cdp.send('DOM.enable');
      const createPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const status = await window.api.session.status();
        const mainId = ${JSON.stringify(mainId)};
        const live = status.find((item) => item.id === mainId);
        if (!live || live.state !== 'connected') throw new Error('Main fixture session is not connected');
        if (App.state.activeId !== mainId || !App.state.sessions[mainId]
          || App.state.sessions[mainId].state !== 'connected') {
          await App.connections.setActive(mainId, { force: true });
        }
        await wait(() => App.state.activeId === mainId, 'main session active');
        document.querySelector('.tab[data-tab="files"]').click();
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'files root');
        const footButtons = () => [...document.querySelectorAll('#modal .modal-foot button')];
        const titles = [];
        const promptFor = async (value, label) => {
          await wait(() => !document.getElementById('modal-overlay').hidden, label + ' modal');
          const modal = document.getElementById('modal');
          titles.push(modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '');
          const input = modal.querySelector('input[type="text"]');
          if (!input) throw new Error(label + ' prompt input missing');
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const buttons = footButtons();
          if (buttons.length !== 2) throw new Error(label + ' prompt button count: ' + buttons.length);
          buttons[1].click();
          await wait(() => document.getElementById('modal-overlay').hidden, label + ' modal close');
        };
        const newFolder = async (name, parent, label) => {
          document.getElementById('btn-new-dir').click();
          await promptFor(name, label);
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(parent + '/' + name) + '"]'), label + ' tree node');
        };
        const navigate = async (target) => {
          pathInput.value = target;
          pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await wait(() => App.state.cwd === target, 'cwd ' + target);
        };
        document.getElementById('btn-new-dir').click();
        await promptFor(${JSON.stringify(dirAName)}, 'create root folder');
        await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(dirA)}) + '"]'), 'root folder node');
        await navigate(${JSON.stringify(dirA)});
        await newFolder('nested', ${JSON.stringify(dirA)}, 'create nested folder');
        await navigate(${JSON.stringify(dirB)});
        await newFolder('deep', ${JSON.stringify(dirB)}, 'create deep folder');
        await navigate(${JSON.stringify(dirC)});
        document.getElementById('btn-new-file').click();
        await promptFor('note.txt', 'create note file');
        await wait(() => App.state.openFile && App.state.openFile.path === ${JSON.stringify(notePath)}, 'note file open');
        const noteOpened = { path: App.state.openFile.path, content: App.state.openFile.content, dirty: App.state.openFile.dirty };
        document.getElementById('btn-close-file').click();
        await wait(() => App.state.openFile === null, 'note file closed');
        await navigate('/');
        const dirRow = document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(dirA)}) + '"]');
        if (!dirRow) throw new Error('Root folder row missing before rename');
        dirRow.click();
        await wait(() => App.state.selectedEntry && App.state.selectedEntry.path === ${JSON.stringify(dirA)}, 'root folder selected');
        document.getElementById('btn-rename').click();
        await wait(() => !document.getElementById('modal-overlay').hidden, 'rename modal');
        const renameInput = document.querySelector('#modal input[type="text"]');
        if (!renameInput) throw new Error('Rename prompt input missing');
        const renamePrefill = renameInput.value;
        renameInput.value = ${JSON.stringify(dirARenamedName)};
        renameInput.dispatchEvent(new Event('input', { bubbles: true }));
        titles.push(document.querySelector('#modal .modal-head').textContent);
        footButtons()[1].click();
        await wait(() => document.getElementById('modal-overlay').hidden, 'rename modal close');
        await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(dirARenamed)}) + '"]')
          && !document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(dirA)}) + '"]'), 'renamed tree node');
        return { cwd: App.state.cwd, promptTitles: titles, renamePrefill, noteOpened,
          treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path),
          selectedAfterRename: App.state.selectedEntry };
      })()`);
      dirMain.create = createPhase;
      // The folder tree was renamed after the file was written, so the note now
      // lives under the renamed directory; the pre-rename path must be gone.
      const renamedNotePath = `${dirARenamed}/nested/deep/note.txt`;
      dirMain.renamedNotePath = renamedNotePath;
      dirMain.diskAfterCreate = {
        originalGone: lstatOrNull(dirA) === null,
        renamedIsDir: !!lstatOrNull(dirARenamed) && lstatOrNull(dirARenamed).isDirectory(),
        noteExists: !!lstatOrNull(renamedNotePath),
        noteSize: lstatOrNull(renamedNotePath) ? lstatOrNull(renamedNotePath).size : null,
        preRenameNoteGone: lstatOrNull(notePath) === null,
      };
      const deletePhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const selectRow = async (path) => {
          // A rename schedules a tree refresh; the row can be briefly absent
          // between the wait in the create phase and this selection.
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(path) + '"]'),
            'tree row present ' + path);
          const row = document.querySelector('.tree-node[data-path="' + CSS.escape(path) + '"]');
          if (!row) throw new Error('Tree row missing: ' + path);
          row.click();
          await wait(() => App.state.selectedEntry && App.state.selectedEntry.path === path, 'selected ' + path);
        };
        const confirmDelete = async (label) => {
          await wait(() => !document.getElementById('modal-overlay').hidden, label + ' delete modal');
          const modal = document.getElementById('modal');
          const title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
          const message = modal.querySelector('.modal-body') ? modal.querySelector('.modal-body').textContent : '';
          const buttons = [...modal.querySelectorAll('.modal-foot button')];
          if (buttons.length !== 2) throw new Error(label + ' confirm button count: ' + buttons.length);
          const okButton = buttons[buttons.length - 1];
          const okIsDanger = okButton.classList.contains('danger');
          okButton.click();
          await wait(() => document.getElementById('modal-overlay').hidden, label + ' delete modal close');
          return { title, message, okIsDanger };
        };
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/', 'root cwd before delete');
        const toasts = [];
        const originalToast = App.toast;
        App.toast = (message, options = {}) => {
          toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return originalToast(message, options);
        };
        try {
          document.getElementById('btn-new-dir').click();
          await wait(() => !document.getElementById('modal-overlay').hidden, 'empty folder modal');
          const input = document.querySelector('#modal input[type="text"]');
          input.value = ${JSON.stringify(emptyDirName)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          [...document.querySelectorAll('#modal .modal-foot button')][1].click();
          await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(emptyDir)}) + '"]'), 'empty folder node');
          await selectRow(${JSON.stringify(emptyDir)});
          document.getElementById('btn-delete').click();
          const emptyConfirm = await confirmDelete('empty dir');
          await wait(() => !document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(emptyDir)}) + '"]'), 'empty folder node gone');
          await selectRow(${JSON.stringify(dirARenamed)});
          document.getElementById('btn-delete').click();
          const treeConfirm = await confirmDelete('non-empty dir');
          await wait(() => !document.querySelector('.tree-node[data-path="' + CSS.escape(${JSON.stringify(dirARenamed)}) + '"]'), 'tree folder node gone');
          return { emptyConfirm, treeConfirm, toasts,
            expectedRemoveTitle: t('remove.title'),
            expectedDirHint: t('remove.dirPart'),
            expectedRemoved: t('toast.removed'),
            treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path) };
        } finally { App.toast = originalToast; }
      })()`);
      dirMain.delete = deletePhase;
      dirMain.diskAfterDelete = {
        emptyGone: lstatOrNull(emptyDir) === null,
        treeGone: lstatOrNull(dirARenamed) === null,
        nestedGone: lstatOrNull(`${dirARenamed}/nested`) === null,
        noteGone: lstatOrNull(`${dirARenamed}/nested/deep/note.txt`) === null,
        preRenameNoteGone: lstatOrNull(notePath) === null,
      };
      const created = dirMain.create || {};
      const deleted = dirMain.delete || {};
      const diskCreate = dirMain.diskAfterCreate;
      const diskDelete = dirMain.diskAfterDelete;
      result.checks.directoryMaintenanceRoundTrip = !!createPhase && !!deletePhase
        && created.cwd === '/'
        && created.renamePrefill === dirAName
        && created.noteOpened.path === notePath && created.noteOpened.content === ''
        && created.noteOpened.dirty === false
        && created.treePaths.includes(dirARenamed)
        && !created.treePaths.includes(dirA)
        && diskCreate.originalGone === true
        && diskCreate.renamedIsDir === true && diskCreate.noteExists === true && diskCreate.noteSize === 0
        && diskCreate.preRenameNoteGone === true
        && deleted.emptyConfirm.title === deleted.expectedRemoveTitle
        && deleted.emptyConfirm.message.includes(emptyDirName)
        && deleted.emptyConfirm.okIsDanger === true
        && deleted.treeConfirm.title === deleted.expectedRemoveTitle
        && deleted.treeConfirm.message.includes(dirARenamedName)
        && deleted.treeConfirm.message.includes(deleted.expectedDirHint.trim())
        && diskDelete.emptyGone === true && diskDelete.treeGone === true
        && diskDelete.nestedGone === true && diskDelete.noteGone === true
        && !deleted.treePaths.includes(dirARenamed)
        && deleted.toasts.every((toast) => toast.type !== 'error')
        && deleted.toasts.some((toast) => toast.message === deleted.expectedRemoved);
    } catch (error) {
      dirMain.error = String(error && error.stack ? error.stack : error);
      result.checks.directoryMaintenanceRoundTrip = false;
    }

    // B) Chunked upload through the hidden file input: three files of different
    // sizes (one above 1 MiB) are pushed by CDP into #upload-input, then the
    // same remote name is uploaded again to force the overwrite confirmation
    // (cancel keeps the old bytes, confirm replaces them).
    const uploadSmallName = `b2-upload-small-${b2Stamp}.txt`;
    const uploadMediumName = `b2-upload-medium-${b2Stamp}.bin`;
    const uploadLargeName = `b2-upload-large-${b2Stamp}.bin`;
    const smallA = Buffer.from(`b2 upload first revision ${b2Stamp}\n`);
    const smallB = Buffer.from(`b2 upload second revision ${b2Stamp} ${'x'.repeat(96)}\n`);
    const mediumContent = deterministicBytes(200 * 1024, 17);
    const largeContent = deterministicBytes(Math.floor(1.25 * 1024 * 1024), 29);
    const upload = { names: { small: uploadSmallName, medium: uploadMediumName, large: uploadLargeName },
      sizes: { smallA: smallA.length, smallB: smallB.length, medium: mediumContent.length, large: largeContent.length },
      smallShaA: sha256Buffer(smallA), smallShaB: sha256Buffer(smallB),
      mediumSha: sha256Buffer(mediumContent), largeSha: sha256Buffer(largeContent) };
    b2.upload = upload;
    try {
      tempUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-accept-upload-'));
      const sourceDir = (label, name, content) => {
        const dir = path.join(tempUploadDir, label);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, name);
        fs.writeFileSync(file, content);
        return file;
      };
      const uploadFirst = sourceDir('a', uploadSmallName, smallA);
      const uploadCancel = sourceDir('b', uploadSmallName, smallB);
      const uploadConfirm = sourceDir('c', uploadSmallName, smallB);
      const uploadMedium = sourceDir('a', uploadMediumName, mediumContent);
      const uploadLarge = sourceDir('a', uploadLargeName, largeContent);
      upload.sources = { first: uploadFirst, cancel: uploadCancel, confirm: uploadConfirm,
        medium: uploadMedium, large: uploadLarge, dir: tempUploadDir };
      const selectFileInput = async (files) => {
        const documentNode = await cdp.send('DOM.getDocument', { depth: 1 });
        const node = await cdp.send('DOM.querySelector', { nodeId: documentNode.root.nodeId, selector: '#upload-input' });
        if (!node.nodeId) throw new Error('#upload-input was not found in the file toolbar');
        await cdp.send('DOM.setFileInputFiles', { files, nodeId: node.nodeId });
      };

      const uploadSetup = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        document.querySelector('.tab[data-tab="files"]').click();
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'files root before upload');
        window.__srsB2Upload = { toasts: [], samples: [], originalToast: App.toast, timer: null };
        App.toast = (message, options = {}) => {
          window.__srsB2Upload.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2Upload.originalToast(message, options);
        };
        window.__srsB2Upload.timer = setInterval(() => {
          const wrap = document.getElementById('upload-progress');
          const text = document.getElementById('upload-progress-text');
          const bar = document.getElementById('upload-progress-bar');
          window.__srsB2Upload.samples.push({ hidden: wrap ? wrap.hidden : null,
            text: text ? text.textContent : null, value: bar ? Number(bar.value) : null });
        }, 10);
        return { cwd: App.state.cwd, uploading: App.files._uploading };
      })()`);
      upload.setup = uploadSetup;
      await selectFileInput([uploadFirst, uploadMedium, uploadLarge]);
      const uploadDone = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const names = ${JSON.stringify([uploadSmallName, uploadMediumName, uploadLargeName])};
        try {
          await wait(() => !App.files._uploading
            && window.__srsB2Upload.toasts.some((toast) => toast.type === 'success'), 'multi-file upload');
          await wait(() => names.every((name) => !!document.querySelector('.tree-node[data-path="/' + CSS.escape(name) + '"]')), 'uploaded tree entries');
        } finally {
          const state = window.__srsB2Upload;
          clearInterval(state.timer);
          App.toast = state.originalToast;
        }
        const state = window.__srsB2Upload;
        return { toasts: state.toasts,
          progressSeen: state.samples.some((sample) => sample.hidden === false && !!sample.text && /%/.test(sample.text)),
          progressNamed: state.samples.some((sample) => sample.hidden === false && !!sample.text
            && sample.text.includes(${JSON.stringify(uploadSmallName)})),
          progressMax: state.samples.reduce((max, sample) => Math.max(max, sample.value || 0), 0),
          progressFinished: state.samples.some((sample) => sample.hidden === false && sample.value === 100),
          sampleCount: state.samples.length,
          samples: state.samples.filter((sample, index) => index % 10 === 0).slice(0, 24),
          treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((node) => node.dataset.path),
          progressHiddenAfter: document.getElementById('upload-progress').hidden,
          expectedDone: t('upload.done', { n: 3 }),
          uploading: App.files._uploading };
      })()`);
      upload.done = uploadDone;
      const uploadSmall = readOrNull(`/${uploadSmallName}`);
      const uploadMediumRemote = readOrNull(`/${uploadMediumName}`);
      const uploadLargeRemote = readOrNull(`/${uploadLargeName}`);
      upload.disk = {
        small: uploadSmall ? { size: uploadSmall.length, sha256: sha256Buffer(uploadSmall) } : null,
        medium: uploadMediumRemote ? { size: uploadMediumRemote.length, sha256: sha256Buffer(uploadMediumRemote) } : null,
        large: uploadLargeRemote ? { size: uploadLargeRemote.length, sha256: sha256Buffer(uploadLargeRemote) } : null,
        partFiles: fs.readdirSync(fixture.endpoint.root).filter((name) => name.endsWith('.part')),
      };
      await cdp.evaluate(`(async () => {
        window.__srsB2Overwrite = { toasts: [], originalToast: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsB2Overwrite.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2Overwrite.originalToast(message, options);
        };
        return true;
      })()`);
      await selectFileInput([uploadCancel]);
      const uploadCancelPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        let title = '';
        let message = '';
        try {
          await wait(() => !document.getElementById('modal-overlay').hidden, 'upload overwrite confirm');
          const modal = document.getElementById('modal');
          title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
          message = modal.querySelector('.modal-body') ? modal.querySelector('.modal-body').textContent : '';
          const buttons = [...modal.querySelectorAll('.modal-foot button')];
          if (buttons.length !== 2) throw new Error('upload overwrite button count: ' + buttons.length);
          const cancel = buttons.find((button) => /^(Cancel|取消)$/.test(button.textContent.trim()));
          if (!cancel) throw new Error('upload overwrite cancel button missing');
          cancel.click();
          await wait(() => document.getElementById('modal-overlay').hidden, 'upload overwrite closed');
          await wait(() => !App.files._uploading, 'upload cancelled');
        } finally {
          App.toast = window.__srsB2Overwrite.originalToast;
        }
        const state = window.__srsB2Overwrite;
        return { title, message, toasts: state.toasts,
          expectedTitle: t('upload.conflict.title'),
          expectedPartial: t('upload.partial', { ok: 0, failed: 0, skipped: 1 }) };
      })()`);
      upload.cancelPhase = uploadCancelPhase;
      upload.diskAfterCancel = (() => {
        const file = readOrNull(`/${uploadSmallName}`);
        return file ? { size: file.length, sha256: sha256Buffer(file) } : null;
      })();

      await cdp.evaluate(`(async () => {
        window.__srsB2OverwriteConfirm = { toasts: [], originalToast: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsB2OverwriteConfirm.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2OverwriteConfirm.originalToast(message, options);
        };
        return true;
      })()`);
      await selectFileInput([uploadConfirm]);
      const uploadConfirmPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        let title = '';
        try {
          await wait(() => !document.getElementById('modal-overlay').hidden, 'upload overwrite confirm (accept)');
          const modal = document.getElementById('modal');
          title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
          const buttons = [...modal.querySelectorAll('.modal-foot button')];
          const ok = buttons.find((button) => button.classList.contains('danger')) || buttons[buttons.length - 1];
          if (!ok) throw new Error('upload overwrite accept button missing');
          ok.click();
          await wait(() => document.getElementById('modal-overlay').hidden, 'upload overwrite accept closed');
          await wait(() => !App.files._uploading
            && window.__srsB2OverwriteConfirm.toasts.some((toast) => toast.type === 'success'), 'upload overwrite finished');
        } finally {
          App.toast = window.__srsB2OverwriteConfirm.originalToast;
        }
        return { title, toasts: window.__srsB2OverwriteConfirm.toasts,
          expectedDone: t('upload.done', { n: 1 }) };
      })()`);
      upload.confirmPhase = uploadConfirmPhase;
      upload.diskAfterConfirm = (() => {
        const file = readOrNull(`/${uploadSmallName}`);
        return file ? { size: file.length, sha256: sha256Buffer(file) } : null;
      })();
      upload.partFilesAfter = fs.readdirSync(fixture.endpoint.root).filter((name) => name.endsWith('.part'));
      result.checks.uploadViaFileInput = !!uploadDone && !!uploadCancelPhase && !!uploadConfirmPhase
        && upload.setup.cwd === '/'
        && uploadDone.uploading === false && uploadDone.progressHiddenAfter === true
        && uploadDone.progressSeen === true && uploadDone.progressNamed === true
        && uploadDone.progressMax >= 1
        && uploadDone.sampleCount > 0
        && uploadDone.toasts.some((toast) => toast.type === 'success' && toast.message === uploadDone.expectedDone)
        && uploadDone.toasts.every((toast) => toast.type !== 'error')
        && [uploadSmallName, uploadMediumName, uploadLargeName].every((name) => uploadDone.treePaths.includes(`/${name}`))
        && upload.disk.small && upload.disk.small.size === smallA.length && upload.disk.small.sha256 === upload.smallShaA
        && upload.disk.medium && upload.disk.medium.size === mediumContent.length && upload.disk.medium.sha256 === upload.mediumSha
        && upload.disk.large && upload.disk.large.size === largeContent.length && upload.disk.large.sha256 === upload.largeSha
        && upload.disk.large.size > 1024 * 1024
        && upload.disk.partFiles.length === 0
        // Cancel keeps the first revision untouched.
        && uploadCancelPhase.title === uploadCancelPhase.expectedTitle
        && uploadCancelPhase.message.includes(uploadSmallName)
        && upload.diskAfterCancel && upload.diskAfterCancel.sha256 === upload.smallShaA
        && uploadCancelPhase.toasts.some((toast) => toast.message === uploadCancelPhase.expectedPartial)
        && uploadCancelPhase.toasts.every((toast) => toast.type !== 'success')
        // Confirm replaces the bytes with the second revision.
        && uploadConfirmPhase.title === uploadCancelPhase.expectedTitle
        && upload.diskAfterConfirm && upload.diskAfterConfirm.size === smallB.length
        && upload.diskAfterConfirm.sha256 === upload.smallShaB
        && uploadConfirmPhase.toasts.some((toast) => toast.type === 'success' && toast.message === uploadConfirmPhase.expectedDone)
        && upload.partFilesAfter.length === 0;
    } catch (error) {
      upload.error = String(error && error.stack ? error.stack : error);
      result.checks.uploadViaFileInput = false;
    }

    // C) Download into SRS_DOWNLOAD_DIR: the backend writes the remote bytes
    // into this run's evidence tree and the UI reports that path. A second
    // download of the same name must ask before overwriting: cancel keeps the
    // tampered local copy, confirm restores the remote bytes.
    const downloadName = `b2-download-${b2Stamp}.txt`;
    const downloadRemote = `/${downloadName}`;
    const downloadContent = Buffer.from(Array.from({ length: 1400 }, (_, i) => `download line ${i} ${'d'.repeat(40)}`).join('\n') + '\n');
    const downloadLocal = path.join(downloadDir, downloadName);
    const download = { remotePath: downloadRemote, localPath: downloadLocal, dir: downloadDir,
      remoteBytes: downloadContent.length, remoteSha256: sha256Buffer(downloadContent) };
    b2.download = download;
    try {
      fs.writeFileSync(fsPathOf(downloadRemote), downloadContent);
      const downloadPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const remote = ${JSON.stringify(downloadRemote)};
        const name = ${JSON.stringify(downloadName)};
        document.querySelector('.tab[data-tab="files"]').click();
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'files root before download');
        document.getElementById('btn-refresh').click();
        await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(remote) + '"]'), 'download fixture listed');
        const row = document.querySelector('.tree-node[data-path="' + CSS.escape(remote) + '"]');
        App.files.select({ path: remote, name, type: 'file' }, row);
        const dirInfo = await window.api.fs.downloadDir();
        window.__srsB2Download = { toasts: [], originalToast: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsB2Download.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2Download.originalToast(message, options);
        };
        let title = '';
        let message = '';
        let toasts = [];
        try {
          document.getElementById('btn-download').click();
          await wait(() => window.__srsB2Download.toasts.some((toast) => toast.type === 'success'), 'download success toast');
        } finally {
          App.toast = window.__srsB2Download.originalToast;
          toasts = window.__srsB2Download.toasts;
        }
        return { toasts, dir: dirInfo.dir, statusRight: document.getElementById('status-right').textContent,
          statusText: document.getElementById('status-text').textContent,
          expectedDirStatus: t('download.dir', { dir: dirInfo.dir }),
          expectedTitle: t('toast.downloaded.title', { size: fmtBytes(${downloadContent.length}) }),
          localPathReported: toasts.filter((toast) => toast.type === 'success').map((toast) => toast.message) };
      })()`);
      download.first = downloadPhase;
      const localAfterFirst = fs.existsSync(downloadLocal) ? fs.readFileSync(downloadLocal) : null;
      download.diskAfterFirst = localAfterFirst ? { size: localAfterFirst.length, sha256: sha256Buffer(localAfterFirst) } : null;

      // Tamper with the local copy so the cancel/confirm paths are observable.
      const tampered = Buffer.from(`tampered local copy ${b2Stamp}\n`);
      fs.writeFileSync(downloadLocal, tampered);
      const cancelPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        window.__srsB2DownloadCancel = { toasts: [], originalToast: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsB2DownloadCancel.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2DownloadCancel.originalToast(message, options);
        };
        let title = '';
        let message = '';
        try {
          document.getElementById('btn-download').click();
          await wait(() => !document.getElementById('modal-overlay').hidden, 'download overwrite confirm');
          const modal = document.getElementById('modal');
          title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
          message = modal.querySelector('.modal-body') ? modal.querySelector('.modal-body').textContent : '';
          const buttons = [...modal.querySelectorAll('.modal-foot button')];
          if (buttons.length !== 2) throw new Error('download overwrite button count: ' + buttons.length);
          const cancel = buttons.find((button) => /^(Cancel|取消)$/.test(button.textContent.trim()));
          if (!cancel) throw new Error('download overwrite cancel button missing');
          cancel.click();
          await wait(() => document.getElementById('modal-overlay').hidden, 'download overwrite closed');
          await new Promise((resolve) => setTimeout(resolve, 500));
        } finally {
          App.toast = window.__srsB2DownloadCancel.originalToast;
        }
        return { title, message, toasts: window.__srsB2DownloadCancel.toasts,
          expectedTitle: t('download.conflict.title'),
          statusRight: document.getElementById('status-right').textContent,
          statusText: document.getElementById('status-text').textContent };
      })()`);
      download.cancelPhase = cancelPhase;
      const localAfterCancel = fs.readFileSync(downloadLocal);
      download.diskAfterCancel = { size: localAfterCancel.length, sha256: sha256Buffer(localAfterCancel) };
      download.tamperedSha256 = sha256Buffer(tampered);

      const confirmPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        window.__srsB2DownloadConfirm = { toasts: [], originalToast: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsB2DownloadConfirm.toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return window.__srsB2DownloadConfirm.originalToast(message, options);
        };
        let title = '';
        try {
          document.getElementById('btn-download').click();
          await wait(() => !document.getElementById('modal-overlay').hidden, 'download overwrite confirm (accept)');
          const modal = document.getElementById('modal');
          title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
          const buttons = [...modal.querySelectorAll('.modal-foot button')];
          const ok = buttons.find((button) => button.classList.contains('danger')) || buttons[buttons.length - 1];
          if (!ok) throw new Error('download overwrite accept button missing');
          ok.click();
          await wait(() => document.getElementById('modal-overlay').hidden, 'download overwrite accept closed');
          await wait(() => window.__srsB2DownloadConfirm.toasts.some((toast) => toast.type === 'success'), 'download overwrite success');
        } finally {
          App.toast = window.__srsB2DownloadConfirm.originalToast;
        }
        return { title, toasts: window.__srsB2DownloadConfirm.toasts,
          expectedTitle: t('download.conflict.title') };
      })()`);
      download.confirmPhase = confirmPhase;
      const localAfterConfirm = fs.readFileSync(downloadLocal);
      download.diskAfterConfirm = { size: localAfterConfirm.length, sha256: sha256Buffer(localAfterConfirm) };
      download.partFiles = fs.existsSync(downloadDir)
        ? fs.readdirSync(downloadDir).filter((name) => name.endsWith('.part')) : [];
      const downloadSuccess = download.first.toasts.find((toast) => toast.type === 'success') || null;
      result.checks.downloadWritesLocalFile = !!downloadPhase && !!cancelPhase && !!confirmPhase
        && download.first.dir === downloadDir
        && download.first.statusRight === download.first.expectedDirStatus
        && !!downloadSuccess
        && downloadSuccess.message.includes(downloadDir)
        && downloadSuccess.message.endsWith(downloadName)
        && downloadSuccess.title === download.first.expectedTitle
        && download.diskAfterFirst && download.diskAfterFirst.size === downloadContent.length
        && download.diskAfterFirst.sha256 === download.remoteSha256
        && cancelPhase.title === cancelPhase.expectedTitle
        && cancelPhase.message.includes(downloadName)
        && download.diskAfterCancel.sha256 === download.tamperedSha256
        && cancelPhase.toasts.length === 0
        && confirmPhase.title === confirmPhase.expectedTitle
        && confirmPhase.toasts.some((toast) => toast.type === 'success')
        && download.diskAfterConfirm.size === downloadContent.length
        && download.diskAfterConfirm.sha256 === download.remoteSha256
        && download.partFiles.length === 0;
    } catch (error) {
      download.error = String(error && error.stack ? error.stack : error);
      result.checks.downloadWritesLocalFile = false;
    }

    // D) Symlink removal: the fixture control channel creates the link on the
    // server side (a junction on Windows, so no symlink privilege is needed).
    // Deleting it through the toolbar must unlink only the link; the target
    // directory and the file inside it have to survive.
    const linkTargetDir = `/b2-symlink-target-${b2Stamp}`;
    const linkTargetFile = `${linkTargetDir}/inside.txt`;
    const linkPath = `/b2-symlink-${b2Stamp}`;
    const linkTargetContent = Buffer.from(`symlink target payload ${b2Stamp}\n`);
    const symlink = { targetDir: linkTargetDir, targetFile: linkTargetFile, link: linkPath,
      targetSha256: sha256Buffer(linkTargetContent) };
    b2.symlink = symlink;
    try {
      fs.mkdirSync(fsPathOf(linkTargetDir), { recursive: true });
      fs.writeFileSync(fsPathOf(linkTargetFile), linkTargetContent);
      fixture.send(`symlink ${linkTargetDir} ${linkPath}`);
      const linkDeadline = Date.now() + 10000;
      while (lstatOrNull(linkPath) === null && Date.now() < linkDeadline) await sleep(100);
      symlink.createdOnDisk = !!lstatOrNull(linkPath) && lstatOrNull(linkPath).isSymbolicLink();
      if (!symlink.createdOnDisk) throw new Error(`Fixture could not create the symlink ${linkPath}`);
      const symlinkPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 25000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const link = ${JSON.stringify(linkPath)};
        document.querySelector('.tab[data-tab="files"]').click();
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'files root before symlink');
        document.getElementById('btn-refresh').click();
        await wait(() => !!document.querySelector('.tree-node[data-path="' + CSS.escape(link) + '"]'), 'symlink tree entry');
        const entries = (await window.api.fs.list(${JSON.stringify(mainId)}, '/')).entries;
        const entry = entries.find((item) => item.path === link) || null;
        const node = document.querySelector('.tree-node[data-path="' + CSS.escape(link) + '"]');
        const iconNode = node ? node.querySelector('.ticon') : null;
        App.files.select(entry, node);
        await wait(() => App.state.selectedEntry && App.state.selectedEntry.path === link, 'symlink selected');
        document.getElementById('btn-delete').click();
        await wait(() => !document.getElementById('modal-overlay').hidden, 'symlink delete confirm');
        const modal = document.getElementById('modal');
        const title = modal.querySelector('.modal-head') ? modal.querySelector('.modal-head').textContent : '';
        const message = modal.querySelector('.modal-body') ? modal.querySelector('.modal-body').textContent : '';
        const buttons = [...modal.querySelectorAll('.modal-foot button')];
        if (buttons.length !== 2) throw new Error('symlink delete button count: ' + buttons.length);
        buttons[buttons.length - 1].click();
        await wait(() => document.getElementById('modal-overlay').hidden, 'symlink delete closed');
        await wait(() => !document.querySelector('.tree-node[data-path="' + CSS.escape(link) + '"]'), 'symlink node gone');
        return { entryType: entry ? entry.type : null, iconClass: iconNode ? iconNode.className : null,
          title, message, expectedTitle: t('remove.title'),
          expectedHint: t('files.symlink.removeHint').trim(),
          treePaths: [...document.querySelectorAll('#tree > li > .tree-node')].map((item) => item.dataset.path),
          deletedToastExpected: t('toast.removed') };
      })()`);
      symlink.ui = symlinkPhase;
      symlink.diskAfterDelete = {
        linkGone: lstatOrNull(linkPath) === null,
        targetDirExists: !!lstatOrNull(linkTargetDir) && lstatOrNull(linkTargetDir).isDirectory(),
        targetFile: readOrNull(linkTargetFile) ? sha256Buffer(readOrNull(linkTargetFile)) : null,
      };
      result.checks.symlinkRemoveKeepsTarget = symlink.createdOnDisk === true
        && symlinkPhase.entryType === 'symlink'
        && /(^|\s)link(\s|$)/.test(symlinkPhase.iconClass || '')
        && symlinkPhase.title === symlinkPhase.expectedTitle
        && symlinkPhase.message.includes(symlinkPhase.expectedHint)
        && !symlinkPhase.treePaths.includes(linkPath)
        && symlink.diskAfterDelete.linkGone === true
        && symlink.diskAfterDelete.targetDirExists === true
        && symlink.diskAfterDelete.targetFile === symlink.targetSha256;
    } catch (error) {
      symlink.error = String(error && error.stack ? error.stack : error);
      result.checks.symlinkRemoveKeepsTarget = false;
    }

// E) Terminal tabs: each host owns up to 8 PTY shells. The stage drives the
    // real tab bar (create/switch/close/limit), per-host isolation, reconnect
    // rebuild with lazy PTYs, per-tab exit/reopen, a >4 KiB burst on two tabs,
    // a server-rejected PTY, and a close/disconnect racing a delayed open.
    const terminalTokenA1 = `b2-tab-a1-${b2Stamp}`;
    const terminalTokenA2 = `b2-tab-a2-${b2Stamp}`;
    const terminalTokenB1 = `b2-tab-b1-${b2Stamp}`;
    const terminalTokenB2 = `b2-tab-b2-${b2Stamp}`;
    const terminalTokenB3 = `b2-tab-b3-${b2Stamp}`;
    const terminalSecondHostName = `B2 terminal second host ${b2Stamp}`;
    const terminal = { tokens: { a1: terminalTokenA1, a2: terminalTokenA2,
      b1: terminalTokenB1, b2: terminalTokenB2, b3: terminalTokenB3 },
      secondHostName: terminalSecondHostName };
    b2.terminal = terminal;
    try {
      // Shared page helpers: xterm buffer text, pane access, tab clicks, and
      // error-code unwrapping for direct backend calls.
      await cdp.evaluate(`(() => {
        window.__srsTermRead = (pane) => {
          const buffer = pane.term.buffer.active;
          const lines = [];
          for (let index = 0; index < buffer.length; index += 1) {
            const line = buffer.getLine(index);
            if (line) lines.push(line.translateToString(true));
          }
          return lines.join('\\n');
        };
        window.__srsPane = (localId) => App.terminal.panes.get(localId) || null;
        window.__srsRead = (localId) => {
          const pane = window.__srsPane(localId);
          return pane && pane.term ? window.__srsTermRead(pane) : '';
        };
        window.__srsTab = (localId) => document.querySelector('.terminal-tab[data-terminal-id="' + CSS.escape(localId) + '"]');
        window.__srsClickTab = (localId) => {
          const tab = window.__srsTab(localId);
          if (!tab) throw new Error('tab missing: ' + localId);
          tab.click();
          return true;
        };
        window.__srsCloseTab = (localId) => {
          const tab = window.__srsTab(localId);
          if (!tab) throw new Error('tab missing: ' + localId);
          const close = tab.querySelector('.terminal-tab-close');
          if (!close) throw new Error('tab close button missing: ' + localId);
          close.click();
          return true;
        };
        window.__srsTabLabels = () => Array.from(document.querySelectorAll('#terminal-tab-list .terminal-tab'))
          .map((tab) => tab.querySelector('.terminal-tab-label').textContent.trim());
        window.__srsCodeOf = (error) => (App.errCode ? App.errCode(error)
          : (error && typeof error.code === 'string' ? error.code : null));
        return true;
      })()`);

      // 1) First visit: one tab opens its shell automatically.
      const beforeFirst = (await fixture.request('terminal-state', 'terminal-state')).terminal;
      const firstOpen = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 90000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        const live = (await window.api.session.status()).find((item) => item.id === id);
        if (!live || live.state !== 'connected') {
          await window.api.session.connect(id);
          App.connections.setState(id, 'connected');
        }
        if (App.state.activeId !== id || document.getElementById('workspace').hidden) {
          await App.connections.setActive(id, { force: true });
        }
        await wait(() => App.state.activeId === id && App.state.sessions[id]
          && App.state.sessions[id].state === 'connected', 'first host active');
        document.querySelector('.tab[data-tab="terminal"]').click();
        await wait(() => !document.getElementById('view-terminal').hidden, 'terminal tab visible');
        await wait(() => {
          const host = App.terminal.hosts.get(id);
          const pane = host && host.activeId ? App.terminal.panes.get(host.activeId) : null;
          return !!host && host.ids.length === 1 && !!pane && pane.status === 'ready'
            && !!pane.backendId && !!pane.term;
        }, 'first terminal ready');
        const host = App.terminal.hosts.get(id);
        const pane = App.terminal.panes.get(host.activeId);
        await wait(() => window.__srsRead(pane.localId).includes('Test shell ready'), 'first prompt');
        const screen = pane.el.querySelector('.xterm-screen');
        const rect = screen ? screen.getBoundingClientRect() : { width: 0, height: 0 };
        // Ctrl+N/Ctrl+M belong to the focused terminal, not the app shortcuts.
        const miniBefore = App.ui.mini;
        const fire = (key, code, keyCode) => {
          const event = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ctrlKey: true });
          Object.defineProperty(event, 'keyCode', { get: () => keyCode });
          Object.defineProperty(event, 'which', { get: () => keyCode });
          pane.term.textarea.dispatchEvent(event);
        };
        fire('n', 'KeyN', 78);
        fire('m', 'KeyM', 77);
        const shortcuts = { miniBefore, miniAfter: App.ui.mini,
          overlayHidden: document.getElementById('modal-overlay').hidden,
          activeId: App.state.activeId };
        return { connectionId: id, localId: pane.localId, tabCount: host.ids.length,
          shortcuts,
          activeIndex: host.ids.indexOf(host.activeId), labels: window.__srsTabLabels(),
          expectedLabel: t('terminal.tab', { n: 1 }), status: pane.status,
          backendId: pane.backendId, cols: pane.cols, rows: pane.rows,
          screenWidth: Math.round(rect.width), screenHeight: Math.round(rect.height),
          domRows: (pane.el.querySelectorAll('.xterm-rows > div') || []).length,
          emptyHidden: document.getElementById('terminal-empty').hidden,
          addDisabled: document.getElementById('btn-terminal-new').disabled,
          hintHidden: document.getElementById('terminal-limit-hint').hidden,
          text: window.__srsRead(pane.localId) };
      })()`);
      terminal.first = firstOpen;
      const afterFirst = await waitFixture(fixture,
        // Connecting now opens the first terminal automatically, so the shell
        // this check waited for may already exist before the tab is clicked.
        (state) => state.shells === Math.max(beforeFirst.shells, 1),
        'first terminal shell');
      result.checks.terminalOwnsShortcuts = firstOpen.shortcuts.overlayHidden === true
        && firstOpen.shortcuts.miniAfter === firstOpen.shortcuts.miniBefore
        && firstOpen.shortcuts.activeId === mainId;
      result.checks.terminalTabsCreate = firstOpen.tabCount === 1 && firstOpen.activeIndex === 0
        && firstOpen.labels.length === 1 && firstOpen.labels[0] === firstOpen.expectedLabel
        && firstOpen.status === 'ready' && !!firstOpen.backendId
        && firstOpen.screenWidth > 0 && firstOpen.screenHeight > 0 && firstOpen.domRows > 0
        && firstOpen.emptyHidden === true && firstOpen.addDisabled === false && firstOpen.hintHidden === true
        && firstOpen.text.includes('Test shell ready');

      // 2) "+" adds a second independent shell; tabs keep their own scrollback.
      const beforeSecond = (await fixture.request('terminal-state', 'terminal-state')).terminal;
      const secondOpen = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        document.getElementById('btn-terminal-new').click();
        const host = () => App.terminal.hosts.get(id);
        await wait(() => host().ids.length === 2, 'second tab created');
        const localId = host().ids[1];
        await wait(() => {
          const pane = App.terminal.panes.get(localId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'second tab ready');
        return { localId, ids: [...host().ids], activeId: host().activeId,
          labels: window.__srsTabLabels() };
      })()`);
      terminal.second = secondOpen;
      const afterSecond = await waitFixture(fixture,
        (state) => state.count === beforeSecond.count + 1 && state.shells === beforeSecond.shells + 1,
        'second terminal shell');
      await terminalInput(cdp, firstOpen.localId, `echo ${terminalTokenA1}\r`);
      await terminalInput(cdp, secondOpen.localId, `echo ${terminalTokenA2}\r`);
      const tabEchoes = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const firstId = ${JSON.stringify(firstOpen.localId)};
        const secondId = ${JSON.stringify(secondOpen.localId)};
        await wait(() => window.__srsRead(firstId).includes(${JSON.stringify(terminalTokenA1)}), 'first tab echo');
        await wait(() => window.__srsRead(secondId).includes(${JSON.stringify(terminalTokenA2)}), 'second tab echo');
        window.__srsClickTab(firstId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const afterFirstClick = { firstHidden: window.__srsPane(firstId).el.hidden,
          secondHidden: window.__srsPane(secondId).el.hidden,
          firstText: window.__srsRead(firstId) };
        window.__srsClickTab(secondId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const afterSecondClick = { firstHidden: window.__srsPane(firstId).el.hidden,
          secondHidden: window.__srsPane(secondId).el.hidden,
          secondText: window.__srsRead(secondId) };
        window.__srsPane(secondId).term.paste('\\u0003');
        await wait(() => window.__srsRead(secondId).includes('^C'), 'ctrl+c prompt');
        return { afterFirstClick, afterSecondClick,
          ctrlC: window.__srsRead(secondId).includes('^C'),
          activeId: App.terminal.hosts.get(${JSON.stringify(mainId)}).activeId };
      })()`);
      terminal.tabEchoes = tabEchoes;
      result.checks.terminalTabsCreate = result.checks.terminalTabsCreate
        && secondOpen.ids.length === 2 && secondOpen.activeId === secondOpen.localId
        && secondOpen.labels.length === 2
        && tabEchoes.afterFirstClick.firstHidden === false && tabEchoes.afterFirstClick.secondHidden === true
        && tabEchoes.afterSecondClick.firstHidden === true && tabEchoes.afterSecondClick.secondHidden === false
        && tabEchoes.afterFirstClick.firstText.includes(terminalTokenA1)
        && tabEchoes.afterSecondClick.secondText.includes(terminalTokenA2)
        && tabEchoes.ctrlC === true;
      result.checks.terminalCtrlC = tabEchoes.ctrlC === true;
      const tabsShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const tabsShotPath = path.join(evidenceDir, 'window-terminal-tabs.png');
      fs.writeFileSync(tabsShotPath, Buffer.from(tabsShot.data, 'base64'));
      terminal.tabsScreenshot = tabsShotPath;

      // 3) Close rules: non-active stays put, active falls right then left, the
      // last tab leaves the empty state, and the empty-state button reopens one.
      const beforeThird = (await fixture.request('terminal-state', 'terminal-state')).terminal;
      const thirdOpen = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        document.getElementById('btn-terminal-new').click();
        const host = () => App.terminal.hosts.get(id);
        await wait(() => host().ids.length === 3, 'third tab created');
        const localId = host().ids[2];
        await wait(() => {
          const pane = App.terminal.panes.get(localId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'third tab ready');
        return { localId, ids: [...host().ids], activeId: host().activeId };
      })()`);
      terminal.third = thirdOpen;
      await waitFixture(fixture, (state) => state.shells === beforeThird.shells + 1, 'third shell');
      const closeState = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        const host = () => App.terminal.hosts.get(id);
        const firstId = ${JSON.stringify(firstOpen.localId)};
        const secondId = ${JSON.stringify(secondOpen.localId)};
        const thirdId = ${JSON.stringify(thirdOpen.localId)};
        // Close a non-active tab: active and remaining order are untouched.
        window.__srsCloseTab(firstId);
        await wait(() => host().ids.length === 2 && !App.terminal.panes.has(firstId), 'first tab closed');
        const afterNonActive = { ids: [...host().ids], activeId: host().activeId,
          labels: window.__srsTabLabels() };
        // Close the active tab with a right neighbour: the right one wins.
        window.__srsClickTab(secondId);
        await wait(() => host().activeId === secondId, 'second tab active');
        window.__srsCloseTab(secondId);
        await wait(() => host().ids.length === 1 && !App.terminal.panes.has(secondId), 'second tab closed');
        const afterActiveRight = { ids: [...host().ids], activeId: host().activeId };
        // Close the last tab: empty state with its own create button.
        window.__srsCloseTab(thirdId);
        await wait(() => host().ids.length === 0, 'last tab closed');
        const empty = { ids: [...host().ids], activeId: host().activeId,
          emptyHidden: document.getElementById('terminal-empty').hidden,
          emptyNewHidden: document.getElementById('btn-terminal-empty-new').hidden,
          tabLabels: window.__srsTabLabels(),
          addDisabled: document.getElementById('btn-terminal-new').disabled };
        return { afterNonActive, afterActiveRight, empty };
      })()`);
      const emptyShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const emptyShotPath = path.join(evidenceDir, 'window-terminal-empty.png');
      fs.writeFileSync(emptyShotPath, Buffer.from(emptyShot.data, 'base64'));
      const restoredState = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        const host = () => App.terminal.hosts.get(id);
        document.getElementById('btn-terminal-empty-new').click();
        await wait(() => host().ids.length === 1, 'empty-state new tab');
        const restoredId = host().ids[0];
        await wait(() => {
          const pane = App.terminal.panes.get(restoredId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'empty-state terminal ready');
        const restored = { localId: restoredId, activeId: host().activeId,
          labels: window.__srsTabLabels(), status: App.terminal.panes.get(restoredId).status };
        // Close the active with no right neighbour: the left tab wins.
        document.getElementById('btn-terminal-new').click();
        await wait(() => host().ids.length === 2, 'left-fallback second tab');
        const extraId = host().ids[1];
        await wait(() => {
          const pane = App.terminal.panes.get(extraId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'left-fallback second ready');
        window.__srsCloseTab(extraId);
        await wait(() => host().ids.length === 1 && host().activeId === restoredId, 'left fallback active');
        const leftFallback = { ids: [...host().ids], activeId: host().activeId,
          expected: restoredId };
        return { restored, leftFallback };
      })()`);
      const closePhase = { ...closeState, restored: restoredState.restored,
        leftFallback: restoredState.leftFallback, emptyScreenshot: emptyShotPath };
      terminal.close = closePhase;
      result.checks.terminalTabClose = closePhase.afterNonActive.ids.length === 2
        && !closePhase.afterNonActive.ids.includes(firstOpen.localId)
        && closePhase.afterNonActive.activeId === thirdOpen.localId
        && closePhase.afterActiveRight.ids.length === 1
        && closePhase.afterActiveRight.activeId === thirdOpen.localId
        && closePhase.leftFallback.ids.length === 1
        && closePhase.leftFallback.activeId === closePhase.restored.localId
        && closePhase.empty.ids.length === 0 && closePhase.empty.activeId === null
        && closePhase.empty.emptyHidden === false && closePhase.empty.emptyNewHidden === false
        && closePhase.empty.tabLabels.length === 0 && closePhase.empty.addDisabled === false
        && closePhase.restored.activeId === closePhase.restored.localId
        && closePhase.restored.labels.length === 1 && closePhase.restored.status === 'ready';

      // 4) Eight tabs: the + button disables with a hint, the ninth backend call
      // is rejected as validation, and closing one frees a slot.
      const limitPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 120000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(mainId)};
        const host = () => App.terminal.hosts.get(id);
        const add = document.getElementById('btn-terminal-new');
        const hint = document.getElementById('terminal-limit-hint');
        while (host().ids.length < 8) {
          const before = host().ids.length;
          add.click();
          await wait(() => host().ids.length === before + 1, 'tab ' + (before + 1));
        }
        await wait(() => host().ids.every((localId) => {
          const pane = App.terminal.panes.get(localId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }), 'all eight terminals ready');
        const atLimit = { count: host().ids.length, addDisabled: add.disabled,
          hintHidden: hint.hidden, hintText: hint.textContent,
          expectedHint: t('terminal.limit.hint', { max: 8 }) };
        // A disabled button cannot create a tab.
        add.click();
        await new Promise((resolve) => setTimeout(resolve, 200));
        const afterDisabledClick = host().ids.length;
        // The backend ceiling is independent of the renderer state.
        let ninth;
        try {
          const opened = await window.api.terminal.open(id, 80, 24, { onData: () => {}, onControl: () => {} });
          ninth = { ok: true, terminalId: opened.terminalId };
          try { await window.api.terminal.close(opened.terminalId); } catch { /* best effort */ }
        } catch (error) {
          ninth = { ok: false, code: window.__srsCodeOf(error),
            message: error && error.message ? String(error.message) : String(error) };
        }
        const afterNinth = { count: host().ids.length, panes: App.terminal.panes.size };
        // Close one tab, then the freed slot accepts a new shell.
        App.terminal.closeTerminal(host().activeId);
        await wait(() => host().ids.length === 7, 'slot freed');
        add.click();
        const newId = host().ids[7];
        await wait(() => {
          const pane = App.terminal.panes.get(newId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'replacement tab ready');
        const afterReopen = { count: host().ids.length, addDisabled: add.disabled,
          hintHidden: hint.hidden, newId, status: App.terminal.panes.get(newId).status,
          ids: [...host().ids] };
        return { atLimit, afterDisabledClick, ninth, afterNinth, afterReopen };
      })()`);
      terminal.limit = limitPhase;
      const afterLimit = await waitFixture(fixture,
        (state) => state.count >= 8 && state.shells === 8, 'eight live shells');
      result.checks.terminalTabLimit = limitPhase.atLimit.count === 8
        && limitPhase.atLimit.addDisabled === true && limitPhase.atLimit.hintHidden === false
        && limitPhase.atLimit.hintText === limitPhase.atLimit.expectedHint
        && limitPhase.afterDisabledClick === 8
        && limitPhase.ninth.ok === false && limitPhase.ninth.code === 'validation'
        && limitPhase.afterNinth.count === 8
        && limitPhase.afterReopen.count === 8 && limitPhase.afterReopen.status === 'ready'
        && limitPhase.afterReopen.addDisabled === true && limitPhase.afterReopen.hintHidden === false
        && afterLimit.shells === 8;
      const limitShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const limitShotPath = path.join(evidenceDir, 'window-terminal-limit.png');
      fs.writeFileSync(limitShotPath, Buffer.from(limitShot.data, 'base64'));
      terminal.limitScreenshot = limitShotPath;

      // 5) Per-host tab sets: host A keeps eight, host B gets its own with its
      // own remembered active tab.
      const beforeHostB = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const hostB = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const endpoint = ${JSON.stringify({ host: secondFixture.endpoint.host, port: secondFixture.endpoint.port, username: secondFixture.endpoint.username })};
        const name = ${JSON.stringify(terminalSecondHostName)};
        let profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) {
          profile = await window.api.connections.save({ name, host: endpoint.host, port: endpoint.port,
            username: endpoint.username, authType: 'password', password: 'testpass' });
        }
        await App.connections.refresh();
        const id = profile.id;
        const live = (await window.api.session.status()).find((item) => item.id === id);
        if (!live || live.state !== 'connected') await window.api.session.connect(id);
        App.connections.setState(id, 'connected');
        await App.connections.setActive(id, { force: true });
        await wait(() => App.state.activeId === id, 'host B active');
        await wait(() => {
          const host = App.terminal.hosts.get(id);
          const pane = host && host.activeId ? App.terminal.panes.get(host.activeId) : null;
          return !!host && host.ids.length === 1 && !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'host B first terminal');
        document.getElementById('btn-terminal-new').click();
        const host = () => App.terminal.hosts.get(id);
        await wait(() => host().ids.length === 2, 'host B second tab');
        const secondId = host().ids[1];
        await wait(() => {
          const pane = App.terminal.panes.get(secondId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'host B second terminal ready');
        return { id, localIds: [...host().ids], activeId: host().activeId, secondId,
          paneCount: App.terminal.panes.size, labels: window.__srsTabLabels() };
      })()`);
      terminal.hostB = hostB;
      const afterHostB = await waitFixture(secondFixture,
        (state) => state.count === beforeHostB.count + 2 && state.shells === beforeHostB.shells + 2,
        'host B shells');
      await terminalInput(cdp, hostB.localIds[0], `echo ${terminalTokenB1}\r`);
      await terminalInput(cdp, hostB.secondId, `echo ${terminalTokenB2}\r`);
      const hostSwitch = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const idA = ${JSON.stringify(mainId)};
        const idB = ${JSON.stringify(hostB.id)};
        const bFirst = ${JSON.stringify(hostB.localIds[0])};
        const bSecond = ${JSON.stringify(hostB.secondId)};
        await wait(() => window.__srsRead(bFirst).includes(${JSON.stringify(terminalTokenB1)}), 'B1 echo');
        await wait(() => window.__srsRead(bSecond).includes(${JSON.stringify(terminalTokenB2)}), 'B2 echo');
        const activeB = App.terminal.hosts.get(idB).activeId;
        await App.connections.setActive(idA, { force: true });
        await wait(() => App.state.activeId === idA, 'A active');
        const hostA = App.terminal.hosts.get(idA);
        const paneA = App.terminal.panes.get(hostA.activeId);
        const onA = { tabCount: hostA.ids.length, activeId: hostA.activeId,
          activeVisible: paneA ? paneA.el.hidden === false : false,
          bPanesHidden: [bFirst, bSecond].every((localId) => {
            const pane = App.terminal.panes.get(localId);
            return !pane || pane.el.hidden === true;
          }), labels: window.__srsTabLabels() };
        await App.connections.setActive(idB, { force: true });
        await wait(() => App.state.activeId === idB, 'B active again');
        const hostB = App.terminal.hosts.get(idB);
        const paneB = App.terminal.panes.get(hostB.activeId);
        const onB = { tabCount: hostB.ids.length, activeId: hostB.activeId,
          activeVisible: paneB ? paneB.el.hidden === false : false,
          b1Text: window.__srsRead(bFirst), b2Text: window.__srsRead(bSecond) };
        return { activeB, onA, onB };
      })()`);
      terminal.hostSwitch = hostSwitch;
      result.checks.terminalHostIsolation = afterHostB.shells === beforeHostB.shells + 2
        && hostB.labels.length === 2
        && hostSwitch.onA.tabCount === 8 && hostSwitch.onA.activeVisible === true
        && hostSwitch.onA.bPanesHidden === true
        && hostSwitch.onB.tabCount === 2 && hostSwitch.onB.activeId === hostB.secondId
        && hostSwitch.onB.activeVisible === true
        && hostSwitch.onB.b1Text.includes(terminalTokenB1)
        && hostSwitch.onB.b2Text.includes(terminalTokenB2);

// 5b) NEW-2: rebuilding a background host must not steal the visible
      // panes or the tab bar from the active host.
      const backgroundRebuild = await (async () => {
        const beforeB = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
        const setup = await cdp.evaluate(`(async () => {
          const wait = async (predicate, label, timeout = 40000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
              if (await predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Timed out: ' + label);
          };
          const idA = ${JSON.stringify(mainId)};
          const idB = ${JSON.stringify(hostB.id)};
          await App.connections.setActive(idA, { force: true });
          await wait(() => App.state.activeId === idA, 'host A active');
          const hostA = App.terminal.hosts.get(idA);
          const paneA = App.terminal.panes.get(hostA.activeId);
          // Background drop path (server close / poll), not the active-host
          // Disconnect button: A's status bar must keep showing its own session.
          await window.api.session.disconnect(idB);
          App.terminal.drop(idB);
          App.connections.setState(idB, 'disconnected');
          await wait(() => App.terminal.hosts.get(idB).ids.length === 0
            && App.state.sessions[idB] && App.state.sessions[idB].state === 'disconnected',
          'host B panes remembered');
          return { aTabCount: hostA.ids.length,
            aVisible: paneA ? paneA.el.hidden === false : false,
            aLabels: window.__srsTabLabels(),
            bLastCount: App.terminal.hosts.get(idB).lastCount,
            bLastActiveIndex: App.terminal.hosts.get(idB).lastActiveIndex };
        })()`);
        const rebuilt = await cdp.evaluate(`(async () => {
          const wait = async (predicate, label, timeout = 40000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
              if (await predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Timed out: ' + label);
          };
          const idA = ${JSON.stringify(mainId)};
          const idB = ${JSON.stringify(hostB.id)};
          await window.api.session.connect(idB);
          App.connections.setState(idB, 'connected');
          // Same entry point the status poll uses for an automatic reconnect.
          App.terminal.onSessionReady(idB);
          await wait(() => App.terminal.hosts.get(idB).ids.length === 2, 'host B tabs rebuilt');
          const hostB = App.terminal.hosts.get(idB);
          const hostA = App.terminal.hosts.get(idA);
          const paneA = App.terminal.panes.get(hostA.activeId);
          const bPanes = hostB.ids.map((localId) => App.terminal.panes.get(localId));
          return { activeId: App.state.activeId, aTabCount: hostA.ids.length,
            aVisible: paneA ? paneA.el.hidden === false : false,
            aLabels: window.__srsTabLabels(),
            bIds: [...hostB.ids], bActiveIndex: hostB.ids.indexOf(hostB.activeId),
            bHidden: bPanes.every((pane) => !pane || pane.el.hidden === true),
            bStatuses: bPanes.map((pane) => (pane ? pane.status : null)),
            bBackends: bPanes.map((pane) => (pane ? pane.backendId : null)) };
        })()`);
        const backgroundShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const backgroundShotPath = path.join(evidenceDir, 'window-terminal-background-rebuild.png');
        fs.writeFileSync(backgroundShotPath, Buffer.from(backgroundShot.data, 'base64'));
        terminal.backgroundScreenshot = backgroundShotPath;
        const afterSwitch = await cdp.evaluate(`(async () => {
          const wait = async (predicate, label, timeout = 60000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
              if (await predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Timed out: ' + label);
          };
          const idB = ${JSON.stringify(hostB.id)};
          await App.connections.setActive(idB, { force: true });
          await wait(() => App.state.activeId === idB, 'host B active');
          const hostB = App.terminal.hosts.get(idB);
          await wait(() => {
            const pane = App.terminal.panes.get(hostB.activeId);
            return !!pane && pane.status === 'ready' && !!pane.backendId;
          }, 'host B active terminal ready');
          return { bTabCount: hostB.ids.length, activeIndex: hostB.ids.indexOf(hostB.activeId),
            labels: window.__srsTabLabels(),
            status: App.terminal.panes.get(hostB.activeId).status };
        })()`);
        const after = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
        return { beforeB: { shells: beforeB.shells, channelCloses: beforeB.channelCloses },
          setup, rebuilt, afterSwitch, after: { shells: after.shells } };
      })();
      terminal.backgroundRebuild = backgroundRebuild;
      result.checks.terminalBackgroundRebuildIsolation = backgroundRebuild.setup.aTabCount === 8
        && backgroundRebuild.setup.aVisible === true
        && backgroundRebuild.setup.aLabels.length === 8
        && backgroundRebuild.setup.bLastCount === 2
        && backgroundRebuild.rebuilt.activeId === mainId
        && backgroundRebuild.rebuilt.aTabCount === 8
        && backgroundRebuild.rebuilt.aVisible === true
        && backgroundRebuild.rebuilt.aLabels.length === 8
        && backgroundRebuild.rebuilt.bIds.length === 2
        && backgroundRebuild.rebuilt.bActiveIndex === 1
        && backgroundRebuild.rebuilt.bHidden === true
        && backgroundRebuild.rebuilt.bStatuses.every((status) => status === 'idle')
        && backgroundRebuild.rebuilt.bBackends.every((backendId) => !backendId)
        && backgroundRebuild.beforeB.shells === 2
        && backgroundRebuild.after.shells === 1
        && backgroundRebuild.afterSwitch.bTabCount === 2
        && backgroundRebuild.afterSwitch.activeIndex === 1
        && backgroundRebuild.afterSwitch.labels.length === 2
        && backgroundRebuild.afterSwitch.status === 'ready';
      // 6) Reconnect restores the same tab count and active index, clears the
      // content, and only opens the selected tab's PTY (lazy background tabs).
      const beforeReconnect = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        document.getElementById('btn-terminal-new').click();
        const host = () => App.terminal.hosts.get(id);
        await wait(() => host().ids.length === 3, 'third host-B tab');
        const thirdId = host().ids[2];
        await wait(() => {
          const pane = App.terminal.panes.get(thirdId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'host B third ready');
        window.__srsClickTab(host().ids[1]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { ids: [...host().ids], activeIndex: host().ids.indexOf(host().activeId),
          activeId: host().activeId, thirdId };
      })()`);
      const shellsBeforeDrop = (await secondFixture.request('terminal-state', 'terminal-state')).terminal.shells;
      const dropped = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 40000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        const ids = ${JSON.stringify(beforeReconnect.ids)};
        await App.connections.disconnect(id);
        await wait(() => !ids.some((localId) => App.terminal.panes.has(localId)), 'host B panes dropped');
        const host = App.terminal.hosts.get(id);
        return { ids: [...host.ids], lastCount: host.lastCount,
          lastActiveIndex: host.lastActiveIndex, needsRestore: host.needsRestore,
          paneCount: App.terminal.panes.size };
      })()`);
      await waitFixture(secondFixture, (state) => state.shells === 0, 'host B shells closed on disconnect');
      const rebuilt = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        await App.connections.connect(id);
        const host = () => App.terminal.hosts.get(id);
        await wait(() => host().ids.length === 3, 'three tabs rebuilt');
        await wait(() => {
          const pane = App.terminal.panes.get(host().activeId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'active rebuild terminal ready');
        const ids = [...host().ids];
        const activeIndex = ids.indexOf(host().activeId);
        const activePane = App.terminal.panes.get(host().activeId);
        await wait(() => window.__srsRead(activePane.localId).includes('Test shell ready'), 'rebuilt prompt');
        return { ids, activeIndex, activeId: host().activeId,
          statuses: ids.map((localId) => {
            const pane = App.terminal.panes.get(localId);
            return { localId, status: pane ? pane.status : null, backendId: pane ? pane.backendId : null };
          }),
          activeText: window.__srsRead(activePane.localId),
          labels: window.__srsTabLabels() };
      })()`);
      const shellsAfterRebuild = await waitFixture(secondFixture,
        (state) => state.shells === 1, 'only the active tab opens');
      const lazy = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        const ids = [...host.ids];
        const result = [];
        for (const index of [0, 2]) {
          const localId = ids[index];
          window.__srsClickTab(localId);
          await wait(() => {
            const pane = App.terminal.panes.get(localId);
            return !!pane && pane.status === 'ready' && !!pane.backendId;
          }, 'lazy tab ' + index + ' ready');
          const token = index === 0 ? ${JSON.stringify(terminalTokenB1)} : ${JSON.stringify(terminalTokenB3)};
          window.__srsPane(localId).term.paste('echo ' + token + '\\r');
          await wait(() => window.__srsRead(localId).includes(token), 'lazy echo ' + index);
          result.push({ index, localId, backendId: App.terminal.panes.get(localId).backendId,
            text: window.__srsRead(localId) });
        }
        return { ids, result, activeId: host.activeId };
      })()`);
      terminal.reconnect = { beforeReconnect, shellsBeforeDrop, dropped, rebuilt, shellsAfterRebuild, lazy };
      const allCleared = rebuilt.statuses.every((entry) => entry.localId === rebuilt.activeId
        || entry.status === 'idle');
      result.checks.terminalReconnectRestore = dropped.ids.length === 0 && dropped.lastCount === 3
        && dropped.lastActiveIndex === 1 && dropped.needsRestore === true
        && rebuilt.ids.length === 3 && rebuilt.activeIndex === 1
        && rebuilt.labels.length === 3 && allCleared
        && !rebuilt.activeText.includes(terminalTokenB1) && !rebuilt.activeText.includes(terminalTokenB2)
        && !rebuilt.activeText.includes(terminalTokenB3) && rebuilt.activeText.includes('Test shell ready')
        && shellsAfterRebuild.shells === 1
        && lazy.result.length === 2
        && lazy.result.every((entry) => !entry.text.includes(terminalTokenB2))
        && lazy.result[0].text.includes(terminalTokenB1) && lazy.result[1].text.includes(terminalTokenB3)
        && lazy.result[0].backendId !== lazy.result[1].backendId;
      const restoredShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const restoredShotPath = path.join(evidenceDir, 'window-terminal-restored.png');
      fs.writeFileSync(restoredShotPath, Buffer.from(restoredShot.data, 'base64'));
      terminal.restoredScreenshot = restoredShotPath;

      // 7) One tab exits: its notice stays on that tab and Reopen reuses the
      // same position; sibling tabs keep running.
      const exitState = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        const targetId = host.activeId;
        const targetIndex = host.ids.indexOf(targetId);
        window.__srsPane(targetId).term.paste('exit\\r');
        await wait(() => {
          const pane = App.terminal.panes.get(targetId);
          return !!pane && pane.status === 'closed';
        }, 'tab exited');
        const pane = App.terminal.panes.get(targetId);
        const notice = pane.el.querySelector('.terminal-notice');
        const button = notice ? notice.querySelector('button') : null;
        const pressed = { index: targetIndex, localId: targetId, status: pane.status,
          backendId: pane.backendId,
          reason: pane.closeInfo ? pane.closeInfo.reason : null,
          exitCode: pane.exit ? pane.exit.code : null,
          noticeHidden: notice ? notice.hidden : null,
          noticeText: notice ? notice.textContent : '',
          buttonLabel: button ? button.textContent.trim() : null,
          expectedReopen: t('terminal.reopen'),
          expectedRemote: t('terminal.closed.remote'),
          siblings: host.ids.filter((localId) => localId !== targetId).map((localId) => ({
            localId, status: (App.terminal.panes.get(localId) || {}).status,
          })) };
        return { pressed };
      })()`);
      const closedShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const closedShotPath = path.join(evidenceDir, 'window-terminal-closed.png');
      fs.writeFileSync(closedShotPath, Buffer.from(closedShot.data, 'base64'));
      const reopenState = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 30000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        const targetId = ${JSON.stringify(exitState.pressed.localId)};
        const pane = App.terminal.panes.get(targetId);
        if (!pane) throw new Error('closed tab disappeared before reopen');
        const button = pane.el.querySelector('.terminal-notice button');
        if (!button) throw new Error('reopen button missing on the closed tab');
        button.click();
        await wait(() => {
          const current = App.terminal.panes.get(targetId);
          return !!current && current.status === 'ready' && !!current.backendId;
        }, 'reopened in place');
        await wait(() => window.__srsRead(targetId).includes('Test shell ready'), 'reopened prompt');
        window.__srsPane(targetId).term.paste('echo ' + ${JSON.stringify(`reopened-${b2Stamp}`)} + '\\r');
        await wait(() => window.__srsRead(targetId).includes(${JSON.stringify(`reopened-${b2Stamp}`)}), 'reopened echo');
        const after = { ids: [...host.ids], index: host.ids.indexOf(targetId), activeId: host.activeId,
          status: App.terminal.panes.get(targetId).status,
          backendId: App.terminal.panes.get(targetId).backendId,
          text: window.__srsRead(targetId),
          siblings: host.ids.filter((localId) => localId !== targetId).map((localId) => ({
            localId, status: (App.terminal.panes.get(localId) || {}).status,
          })) };
        return { after };
      })()`);
      const exitPhase = { ...exitState, ...{ after: reopenState.after },
        closedScreenshot: closedShotPath };
      terminal.exit = exitPhase;
      result.checks.terminalExitReopenPerTab = exitPhase.pressed.status === 'closed'
        && exitPhase.pressed.reason === 'remote' && exitPhase.pressed.exitCode === 0
        && exitPhase.pressed.noticeHidden === false
        && exitPhase.pressed.noticeText.includes(exitPhase.pressed.expectedRemote)
        && exitPhase.pressed.buttonLabel === exitPhase.pressed.expectedReopen
        && exitPhase.pressed.siblings.every((sibling) => sibling.status === 'ready')
        && exitPhase.after.ids.length === 3 && exitPhase.after.index === exitPhase.pressed.index
        && exitPhase.after.activeId === exitPhase.pressed.localId
        && exitPhase.after.status === 'ready'
        && exitPhase.after.backendId !== exitPhase.pressed.backendId
        && exitPhase.after.text.includes(`reopened-${b2Stamp}`)
        && exitPhase.after.siblings.every((sibling) => sibling.status === 'ready');

      // 8) A >4 KiB burst arrives intact on two tabs at once; each tab only
      // sees its own channel.
      const bigPhase = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        const ids = [...host.ids];
        const firstId = ids[0];
        const secondId = ids[2];
        for (const localId of [firstId, secondId]) {
          window.__srsClickTab(localId);
          await wait(() => {
            const pane = App.terminal.panes.get(localId);
            return !!pane && pane.status === 'ready';
          }, 'big tab ready');
        }
        window.__srsPane(firstId).term.paste('echo only-' + ${JSON.stringify(`one-${b2Stamp}`)} + '\\r');
        window.__srsPane(secondId).term.paste('echo only-' + ${JSON.stringify(`two-${b2Stamp}`)} + '\\r');
        await wait(() => window.__srsRead(firstId).includes(${JSON.stringify(`only-one-${b2Stamp}`)}), 'first isolated echo');
        await wait(() => window.__srsRead(secondId).includes(${JSON.stringify(`only-two-${b2Stamp}`)}), 'second isolated echo');
        window.__srsPane(firstId).term.paste('emit-big 8192\\r');
        window.__srsPane(secondId).term.paste('emit-big 8192\\r');
        await wait(() => {
          const text = window.__srsRead(firstId);
          return text.includes('SRS-BIG-START') && text.includes('SRS-BIG-END');
        }, 'first big burst');
        await wait(() => {
          const text = window.__srsRead(secondId);
          return text.includes('SRS-BIG-START') && text.includes('SRS-BIG-END');
        }, 'second big burst');
        const firstText = window.__srsRead(firstId);
        const secondText = window.__srsRead(secondId);

        // Per-tab resize: wait out the selection fit, resize one tab, then ask
        // that shell to report its own window size.
        window.__srsClickTab(firstId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        App.terminal.panes.get(firstId).term.resize(100, 30);
        await new Promise((resolve) => setTimeout(resolve, 120));
        App.terminal.panes.get(firstId).term.paste('resize\\r');
        await wait(() => window.__srsRead(firstId).includes('100x30'), 'first tab resize');
        window.__srsClickTab(secondId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        App.terminal.panes.get(secondId).term.resize(120, 40);
        await new Promise((resolve) => setTimeout(resolve, 120));
        App.terminal.panes.get(secondId).term.paste('resize\\r');
        await wait(() => window.__srsRead(secondId).includes('120x40'), 'second tab resize');
        const firstResizedText = window.__srsRead(firstId);
        const secondResizedText = window.__srsRead(secondId);
        return { firstId, secondId,
          firstHasStart: firstText.includes('SRS-BIG-START'), firstHasEnd: firstText.includes('SRS-BIG-END'),
          secondHasStart: secondText.includes('SRS-BIG-START'), secondHasEnd: secondText.includes('SRS-BIG-END'),
          firstXs: (firstText.match(/x/g) || []).length, secondXs: (secondText.match(/x/g) || []).length,
          firstLeaksSecond: firstText.includes(${JSON.stringify(`only-two-${b2Stamp}`)}),
          secondLeaksFirst: secondText.includes(${JSON.stringify(`only-one-${b2Stamp}`)}),
          resize: { firstHas: firstResizedText.includes('100x30'),
            secondHas: secondResizedText.includes('120x40'),
            firstLeaksSecondSize: firstResizedText.includes('120x40'),
            secondLeaksFirstSize: secondResizedText.includes('100x30') },
          statuses: [firstId, secondId].map((localId) => ({ localId, status: App.terminal.panes.get(localId).status })) };
      })()`);
      terminal.big = bigPhase;
      result.checks.terminalLargeOutput = bigPhase.firstHasStart && bigPhase.firstHasEnd
        && bigPhase.secondHasStart && bigPhase.secondHasEnd
        && bigPhase.firstXs >= 8000 && bigPhase.secondXs >= 8000
        && bigPhase.firstLeaksSecond === false && bigPhase.secondLeaksFirst === false
        && bigPhase.statuses.every((entry) => entry.status === 'ready');
      result.checks.terminalResizePerTab = bigPhase.resize.firstHas
        && bigPhase.resize.secondHas
        && bigPhase.resize.firstLeaksSecondSize === false
        && bigPhase.resize.secondLeaksFirstSize === false;

// 9) P3/NEW-1: the server rejects PTY/shell. The renderer keeps an
      // explicit error notice, and the backend must close the channel itself
      // (EOF + CHANNEL_CLOSE) instead of leaking it until the tab is closed.
      secondFixture.send('reject-pty on');
      await sleep(200);
      const rejectAttempts = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
        const record = await cdp.evaluate(`(async () => {
          const wait = async (predicate, label, timeout = 30000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
              if (await predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Timed out: ' + label);
          };
          const id = ${JSON.stringify(hostB.id)};
          document.getElementById('btn-terminal-new').click();
          const host = App.terminal.hosts.get(id);
          const localId = host.ids[host.ids.length - 1];
          await wait(() => {
            const pane = App.terminal.panes.get(localId);
            return !!pane && pane.status === 'closed';
          }, 'rejected tab settles');
          const pane = App.terminal.panes.get(localId);
          const notice = pane.el.querySelector('.terminal-notice');
          const button = notice ? notice.querySelector('button') : null;
          return { localId, tabCount: host.ids.length, status: pane.status,
            reason: pane.closeInfo ? pane.closeInfo.reason : null,
            errorMessage: pane.error ? (pane.error.message || '') : null,
            noticeHidden: notice ? notice.hidden : null,
            noticeText: notice ? notice.textContent : '',
            buttonLabel: button ? button.textContent.trim() : null,
            failedPrefix: t('terminal.failed', { message: '' }).trim(),
            expectedRejected: t('terminal.closed.rejected') };
        })()`);
        if (attempt === 0) {
          const rejectedErrorShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          const rejectedErrorShotPath = path.join(evidenceDir, 'window-terminal-rejected-error.png');
          fs.writeFileSync(rejectedErrorShotPath, Buffer.from(rejectedErrorShot.data, 'base64'));
          terminal.rejectedErrorScreenshot = rejectedErrorShotPath;
        }
        const closedChannel = await waitFixture(secondFixture,
          (state) => state.channelCloses === before.channelCloses + 1,
          `CHANNEL_CLOSE after rejection #${attempt + 1}`);
        const afterClose = await cdp.evaluate(`(async () => {
          const wait = async (predicate, label, timeout = 30000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
              if (await predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Timed out: ' + label);
          };
          const id = ${JSON.stringify(hostB.id)};
          const localId = ${JSON.stringify(record.localId)};
          App.terminal.closeTerminal(localId);
          await wait(() => !App.terminal.panes.has(localId), 'rejected tab removed');
          return { tabCount: App.terminal.hosts.get(id).ids.length };
        })()`);
        const after = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
        rejectAttempts.push({
          before: { channelCloses: before.channelCloses, shells: before.shells },
          record, closedChannel: { channelCloses: closedChannel.channelCloses, shells: closedChannel.shells },
          afterClose, after: { channelCloses: after.channelCloses, shells: after.shells },
        });
      }
      secondFixture.send('reject-pty off');
      await sleep(200);
      const acceptedAgain = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(hostB.id)};
        document.getElementById('btn-terminal-new').click();
        const host = App.terminal.hosts.get(id);
        const localId = host.ids[host.ids.length - 1];
        await wait(() => {
          const pane = App.terminal.panes.get(localId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'terminal accepted after reset');
        window.__srsPane(localId).term.paste('echo after-reject\\r');
        await wait(() => window.__srsRead(localId).includes('after-reject'), 'accepted echo');
        return { localId, status: App.terminal.panes.get(localId).status,
          tabCount: host.ids.length, text: window.__srsRead(localId) };
      })()`);
      const serverRejected = await secondFixture.request('terminal-state', 'terminal-state');
      terminal.reject = { rejectAttempts, serverRejected: serverRejected.terminal, acceptedAgain };
      result.checks.terminalRejectPty = rejectAttempts.length === 3
        && rejectAttempts.every((attempt) => attempt.record.status === 'closed'
          && attempt.record.noticeHidden === false
          && (attempt.record.noticeText.includes(attempt.record.expectedRejected)
            || attempt.record.noticeText.includes(attempt.record.failedPrefix))
          && !!attempt.record.buttonLabel
          && attempt.record.reason === 'rejected'
          && attempt.record.tabCount === 4 && attempt.afterClose.tabCount === 3)
        && serverRejected.terminal.rejected >= 3
        && acceptedAgain.status === 'ready' && acceptedAgain.tabCount === 4
        && acceptedAgain.text.includes('after-reject');
      result.checks.terminalRejectClosesChannel = rejectAttempts.length === 3
        && rejectAttempts.every((attempt) => attempt.after.channelCloses === attempt.before.channelCloses + 1
          && attempt.closedChannel.channelCloses === attempt.before.channelCloses + 1
          && attempt.after.shells === attempt.before.shells)
        && rejectAttempts[2].after.channelCloses === rejectAttempts[0].before.channelCloses + 3;
      const rejectedShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const rejectedShotPath = path.join(evidenceDir, 'window-terminal-rejected.png');
      fs.writeFileSync(rejectedShotPath, Buffer.from(rejectedShot.data, 'base64'));
      terminal.rejectedScreenshot = rejectedShotPath;

      // 10) P1: a close/disconnect racing a delayed PTY must not leave a live
      // orphan shell or a phantom tab.
      secondFixture.send('open-delay 1500');
      await sleep(200);
      const beforeCancelledClose = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const closedDuringOpen = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        const pane = App.terminal.createActive();
        if (!pane) throw new Error('could not create a tab for the cancel test');
        const localId = pane.localId;
        await new Promise((resolve) => setTimeout(resolve, 80));
        window.__srsCloseTab(localId);
        return { localId, tabCount: host.ids.length, hasPane: App.terminal.panes.has(localId),
          status: pane.status };
      })()`);
      await sleep(2600);
      const afterCancelledClose = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const afterCloseUi = await cdp.evaluate(`(() => {
        const host = App.terminal.hosts.get(${JSON.stringify(hostB.id)});
        return { tabCount: host.ids.length, panes: App.terminal.panes.size,
          orphan: App.terminal.panes.has(${JSON.stringify(closedDuringOpen.localId)}) };
      })()`);
      const beforeCancelledDrop = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const droppedDuringOpen = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(hostB.id)};
        const pane = App.terminal.createActive();
        if (!pane) throw new Error('could not create a tab for the disconnect test');
        const localId = pane.localId;
        await new Promise((resolve) => setTimeout(resolve, 80));
        await App.connections.disconnect(id);
        return { localId, paneCount: App.terminal.panes.size };
      })()`);
      await sleep(2600);
      const afterCancelledDrop = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const afterDropUi = await cdp.evaluate(`(() => {
        const id = ${JSON.stringify(hostB.id)};
        const host = App.terminal.hosts.get(id);
        return { ids: host.ids, needsRestore: host.needsRestore,
          bPanes: [...App.terminal.panes.values()].filter((pane) => pane.hostId === id).length,
          activeId: App.state.activeId };
      })()`);
      secondFixture.send('open-delay 0');
      await sleep(200);
      terminal.cancel = { beforeCancelledClose, closedDuringOpen, afterCancelledClose, afterCloseUi,
        beforeCancelledDrop, droppedDuringOpen, afterCancelledDrop, afterDropUi };
      result.checks.terminalCancelOpening = afterCancelledClose.shells === beforeCancelledClose.shells
        && afterCloseUi.tabCount === 4 && afterCloseUi.orphan === false
        && afterCancelledDrop.shells === 0
        && afterCancelledDrop.count === beforeCancelledDrop.count
        && afterDropUi.ids.length === 0 && afterDropUi.bPanes === 0 && afterDropUi.needsRestore === true;
      terminal.cancelInFlightPtyCounts = {
        close: [beforeCancelledClose.count, afterCancelledClose.count],
        drop: [beforeCancelledDrop.count, afterCancelledDrop.count],
      };

// 10b) Zero remembered tabs stay zero across a reconnect; only an explicit
      // New-terminal click creates one, and duplicate onSessionReady is inert.
      const zeroTabHostName = `B2 zero-tab host ${b2Stamp}`;
      const zeroTab = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const endpoint = ${JSON.stringify({ host: secondFixture.endpoint.host, port: secondFixture.endpoint.port, username: secondFixture.endpoint.username })};
        const name = ${JSON.stringify(zeroTabHostName)};
        let profile = (await window.api.connections.list()).find((item) => item.name === name);
        if (!profile) {
          profile = await window.api.connections.save({ name, host: endpoint.host, port: endpoint.port,
            username: endpoint.username, authType: 'password', password: 'testpass' });
        }
        await App.connections.refresh();
        const id = profile.id;
        await window.api.session.connect(id);
        App.connections.setState(id, 'connected');
        await App.connections.setActive(id, { force: true });
        await wait(() => App.state.activeId === id, 'zero-tab host active');
        let host = App.terminal.hosts.get(id);
        await wait(() => {
          const pane = host.activeId ? App.terminal.panes.get(host.activeId) : null;
          return host.ids.length === 1 && !!pane && pane.status === 'ready';
        }, 'zero-tab host first tab');
        // Close the only tab: the host now remembers zero.
        App.terminal.closeTerminal(host.ids[0]);
        await wait(() => host.ids.length === 0, 'zero tabs reached');
        const zeroBefore = { tabCount: host.ids.length, lastCount: host.lastCount };
        await App.connections.disconnect(id);
        await wait(() => !App.state.activeId, 'zero-tab host disconnected');
        await App.connections.connect(id);
        await wait(() => App.state.activeId === id, 'zero-tab host reconnected');
        host = App.terminal.hosts.get(id);
        await wait(() => host.ids.length === 0 && App.state.sessions[id]
          && App.state.sessions[id].state === 'connected', 'zero tabs after reconnect');
        const empty = { tabCount: host.ids.length, lastCount: host.lastCount,
          emptyHidden: document.getElementById('terminal-empty').hidden,
          emptyNewHidden: document.getElementById('btn-terminal-empty-new').hidden,
          labels: window.__srsTabLabels(),
          emptyTitle: document.getElementById('terminal-empty-title').textContent };
        document.getElementById('btn-terminal-empty-new').click();
        await wait(() => host.ids.length === 1, 'zero-tab new terminal');
        const localId = host.ids[0];
        await wait(() => {
          const pane = App.terminal.panes.get(localId);
          return !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'zero-tab new terminal ready');
        window.__srsPane(localId).term.paste('echo zero-tab\\r');
        await wait(() => window.__srsRead(localId).includes('zero-tab'), 'zero-tab echo');
        // A repeated onSessionReady (manual retry + poll) must not add a tab.
        App.terminal.onSessionReady(id);
        await new Promise((resolve) => setTimeout(resolve, 600));
        const duplicate = { tabCount: host.ids.length, activeId: host.activeId,
          sameActive: host.activeId === localId };
        return { id, name, zeroBefore, empty,
          afterNew: { localId, status: App.terminal.panes.get(localId).status,
            text: window.__srsRead(localId) },
          duplicate };
      })()`);
      const zeroTabFixture = (await secondFixture.request('terminal-state', 'terminal-state')).terminal;
      const zeroTabCleanup = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(zeroTab.id)};
        try { await App.connections.disconnect(id); } catch { /* already gone */ }
        try { App.terminal.forget(id); } catch { /* already gone */ }
        try { await window.api.connections.delete(id); } catch { /* already gone */ }
        await App.connections.refresh();
        return { removed: !(await window.api.connections.list()).some((item) => item.id === id),
          activeId: App.state.activeId };
      })()`);
      terminal.zeroTab = { zeroTab, zeroTabFixture, zeroTabCleanup };
      result.checks.terminalZeroTabReconnect = zeroTab.zeroBefore.tabCount === 0
        && zeroTab.zeroBefore.lastCount === 0
        && zeroTab.empty.tabCount === 0 && zeroTab.empty.lastCount === 0
        && zeroTab.empty.emptyHidden === false && zeroTab.empty.emptyNewHidden === false
        && zeroTab.empty.labels.length === 0
        && zeroTab.afterNew.status === 'ready' && zeroTab.afterNew.text.includes('zero-tab')
        && zeroTab.duplicate.tabCount === 1 && zeroTab.duplicate.sameActive === true
        && zeroTabFixture.shells === 1
        && zeroTabCleanup.removed === true;

      // 11) Command page is gone, backend exec survives, and the throwaway
      // second host is removed again.
      const retained = await cdp.evaluate(`(async () => {
        const execId = ${JSON.stringify(mainId)};
        const result = await window.api.exec(execId, 'echo kept-exec');
        return {
          execTab: !!document.querySelector('.tab[data-tab="exec"]'),
          execView: !!document.getElementById('view-exec'),
          execCommand: !!document.getElementById('exec-command'),
          execLabelMissing: !hasText('tab.exec'),
          terminalLabel: hasText('tab.terminal'),
          terminalText: (document.querySelector('.tab[data-tab="terminal"]') || { textContent: '' }).textContent.trim(),
          execStdout: result.stdout, execCode: result.code,
        };
      })()`);
      const cleanupB = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(hostB.id)};
        try { App.terminal.forget(id); } catch { /* already gone */ }
        try { await window.api.connections.delete(id); } catch { /* already gone */ }
        await App.connections.refresh();
        const idA = ${JSON.stringify(mainId)};
        if (App.state.activeId !== idA) await App.connections.setActive(idA, { force: true });
        document.querySelector('.tab[data-tab="files"]').click();
        return { removed: !(await window.api.connections.list()).some((item) => item.id === id),
          activeId: App.state.activeId };
      })()`);
      terminal.retained = { retained, cleanupB };
      result.checks.terminalReplacesCommandPage = retained.execTab === false && retained.execView === false
        && retained.execCommand === false && retained.execLabelMissing === true
        && retained.terminalLabel === true && retained.terminalText.length > 0;
      result.checks.backendExecRetained = retained.execCode === 0 && retained.execStdout === 'kept-exec\n'
        && cleanupB.removed === true;
    } catch (error) {
      terminal.error = String(error && error.stack ? error.stack : error);
      // Best effort: reset fixture controls, remove the throwaway host, and
      // leave the workspace on the first host.
      try { secondFixture.send('reject-pty off'); secondFixture.send('open-delay 0'); } catch { /* gone */ }
      try {
        await cdp.evaluate(`(async () => {
          const name = ${JSON.stringify(terminalSecondHostName)};
          const extra = (await window.api.connections.list()).find((item) => item.name === name);
          if (extra) {
            try { await window.api.session.disconnect(extra.id); } catch { /* already gone */ }
            try { App.terminal.forget(extra.id); } catch { /* ignore */ }
            try { await window.api.connections.delete(extra.id); } catch { /* already gone */ }
            try { await App.connections.refresh(); } catch { /* non-fatal */ }
          }
          const id = ${JSON.stringify(mainId)};
          if (App.state.activeId !== id) {
            try { await App.connections.setActive(id, { force: true }); } catch { /* non-fatal */ }
          }
          document.querySelector('.tab[data-tab="files"]').click();
          return true;
        })()`);
      } catch { /* the page may be unusable; the data root is still removed */ }
    }

    // ---- ProxyJump: real two-hop chain through the WebView2 UI --------------
    // Every hop is an independent SSH server with its own username, password,
    // root and host key, so a chain that silently falls back to a direct dial
    // cannot pass the wrong-password and host-key rejection stages.
    const proxyJump = { startedAt: new Date().toISOString() };
    newCoverage.proxyJump = proxyJump;
    const jumpStamp = Date.now();
    const jumpTarget = { host: fixture.endpoint.host, port: fixture.endpoint.port,
      username: fixture.endpoint.username, password: fixture.endpoint.password };
    const jumpHops = fixture.endpoint.jumps.map((hop) => ({ host: hop.host, port: hop.port,
      username: hop.username, password: hop.password, root: hop.root }));
    const jumpProfileName = `B2 jump chain ${jumpStamp}`;
    const jumpRouteFor = (hops) => `${hops.map((hop) => `${hop.username}@${hop.host}:${hop.port}`).join(' → ')} → ${jumpTarget.host}:${jumpTarget.port}`;
    const jumpSecretName = (id, hop, field = 'password') => jumpCredentialName(id, hop.host, hop.username, hop.port, field);
    proxyJump.hops = jumpHops.map((hop) => ({ host: hop.host, port: hop.port, username: hop.username }));

    // 1) New connection through the UI: two password hops, ordered outermost
    // first, with a live route preview. The saved profile must reopen with the
    // per-hop has_* flags and order intact while IPC and config.json carry no
    // hop plaintext.
    let jumpEditorOpen = null;
    let jumpEditorSaved = null;
    let jumpConfigProfile = null;
    let jumpConfigText = '';
    try {
      jumpEditorOpen = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 15000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(jumpProfileName)};
        const target = ${JSON.stringify(jumpTarget)};
        const hops = ${JSON.stringify(jumpHops.map((hop) => ({ host: hop.host, port: hop.port,
          username: hop.username, password: hop.password })))};
        const overlay = document.getElementById('modal-overlay');
        document.getElementById('btn-add-conn').click();
        await wait(() => !overlay.hidden, 'jump form open');
        const modal = document.getElementById('modal');
        const setValue = (input, value) => {
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const textInputs = [...modal.querySelectorAll('input[type="text"]')];
        setValue(textInputs[0], name);
        setValue(textInputs[1], target.host);
        setValue(textInputs[2], target.username);
        setValue(modal.querySelector('input[type="number"]'), String(target.port));
        // Set the target password before the hop rows exist: after that the
        // first password input in the DOM belongs to Jump host 1.
        const targetPassword = modal.querySelector('input[type="password"]');
        if (!targetPassword) throw new Error('target password input missing');
        targetPassword.value = target.password;
        const add = modal.querySelector('.jump-add');
        add.click();
        add.click();
        const rows = [...modal.querySelectorAll('.jump-list .jump-row')];
        if (rows.length !== 2) throw new Error('jump row count after add: ' + rows.length);
        const rowState = rows.map((row, index) => {
          const hop = hops[index];
          setValue(row.querySelector('.jump-host'), hop.host);
          setValue(row.querySelector('.jump-port'), String(hop.port));
          setValue(row.querySelector('.jump-username'), hop.username);
          row.querySelector('.jump-password').value = hop.password;
          return { host: row.querySelector('.jump-host').value,
            port: Number(row.querySelector('.jump-port').value),
            username: row.querySelector('.jump-username').value,
            passwordValueSet: row.querySelector('.jump-password').value === hop.password,
            passwordType: row.querySelector('.jump-password').type,
            passwordPlaceholder: row.querySelector('.jump-password').placeholder,
            authChecked: row.querySelector('.jump-auth-password').classList.contains('checked'),
            authLabelCount: row.querySelectorAll('.jump-auth').length };
        });
        const route = modal.querySelector('.jump-route').textContent;
        const expectedRoute = t('conn.jump.route', { route: ${JSON.stringify(jumpRouteFor(jumpHops))} });
        return { name, route, expectedRoute, rowState, addDisabled: add.disabled,
          expectedPlaceholder: t('ph.password') };
      })()`);
      proxyJump.editorOpen = jumpEditorOpen;
      const jumpEditorShot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const jumpEditorShotPath = path.join(evidenceDir, 'window-jump-editor.png');
      fs.writeFileSync(jumpEditorShotPath, Buffer.from(jumpEditorShot.data, 'base64'));
      proxyJump.editorScreenshot = jumpEditorShotPath;

      jumpEditorSaved = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const name = ${JSON.stringify(jumpProfileName)};
        const overlay = document.getElementById('modal-overlay');
        let modal = document.getElementById('modal');
        const save = [...modal.querySelectorAll('.modal-foot button')]
          .find((button) => button.textContent.trim() === t('conn.save'));
        if (!save) throw new Error('jump save button missing');
        save.click();
        await wait(() => overlay.hidden, 'jump form close');
        await wait(() => App.state.connections.some((item) => item.name === name), 'jump profile listed');
        const profile = App.state.connections.find((item) => item.name === name);
        const ipcProfile = (await window.api.connections.list()).find((item) => item.id === profile.id);
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('jump sidebar row missing');
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !overlay.hidden, 'jump edit form open');
        modal = document.getElementById('modal');
        const editRows = [...modal.querySelectorAll('.jump-list .jump-row')];
        const reopened = editRows.map((editRow) => ({
          title: editRow.querySelector('.jump-row-title').textContent,
          host: editRow.querySelector('.jump-host').value,
          port: Number(editRow.querySelector('.jump-port').value),
          username: editRow.querySelector('.jump-username').value,
          passwordValue: editRow.querySelector('.jump-password').value,
          passwordPlaceholder: editRow.querySelector('.jump-password').placeholder,
          hasClearPassword: !!editRow.querySelector('.jump-clear-password'),
          authChecked: editRow.querySelector('.jump-auth-password').classList.contains('checked'),
        }));
        const reopenedRoute = modal.querySelector('.jump-route').textContent;
        [...modal.querySelectorAll('.modal-foot button')]
          .find((button) => button.textContent.trim() === t('cancel')).click();
        await wait(() => overlay.hidden, 'jump edit form close');
        return { profile, ipcProfile, reopened, reopenedRoute,
          expectedSavedPlaceholder: t('ph.password.saved'),
          expectedTitles: [t('conn.jump') + ' 1', t('conn.jump') + ' 2'] };
      })()`);
      proxyJump.editorSaved = jumpEditorSaved;
      jumpProfileIds.push(jumpEditorSaved.profile.id);
      proxyJump.profileId = jumpEditorSaved.profile.id;
      proxyJump.hopSecrets = jumpHops.map((hop) => jumpSecretName(jumpEditorSaved.profile.id, hop));

      const jumpConfigPath = findFile(dataRoot, 'config.json');
      if (!jumpConfigPath) throw new Error('config.json is missing after the jump profile save');
      jumpConfigText = fs.readFileSync(jumpConfigPath, 'utf8');
      const jumpConfig = JSON.parse(jumpConfigText);
      jumpConfigProfile = jumpConfig.connections.find((item) => item.id === jumpEditorSaved.profile.id) || null;
      proxyJump.config = { path: jumpConfigPath, profile: jumpConfigProfile,
        containsHop1Password: jumpConfigText.includes(jumpHops[0].password),
        containsHop2Password: jumpConfigText.includes(jumpHops[1].password),
        containsInlineKey: jumpConfigText.includes('BEGIN OPENSSH PRIVATE KEY') };
    } catch (error) {
      proxyJump.editorError = String(error && error.stack ? error.stack : error);
    }
    {
      const first = jumpEditorOpen;
      const saved = jumpEditorSaved;
      const hopFlagClean = (hop) => !!hop && hop.hasPassword === true
        && !Object.prototype.hasOwnProperty.call(hop, 'password')
        && !Object.prototype.hasOwnProperty.call(hop, 'passphrase')
        && !Object.prototype.hasOwnProperty.call(hop, 'privateKey');
      result.checks.proxyJumpUiEditorRoundTrip = !!first && !!saved
        && first.rowState.length === 2
        && first.rowState.every((row, index) => row.host === jumpHops[index].host
          && row.port === jumpHops[index].port && row.username === jumpHops[index].username
          && row.passwordValueSet === true && row.passwordType === 'password'
          && row.passwordPlaceholder === first.expectedPlaceholder
          && row.authChecked === true && row.authLabelCount === 3)
        && first.route === first.expectedRoute && first.addDisabled === false
        && saved.reopened.length === 2
        && saved.reopened.every((row, index) => row.host === jumpHops[index].host
          && row.port === jumpHops[index].port && row.username === jumpHops[index].username
          && row.passwordValue === '' && row.passwordPlaceholder === saved.expectedSavedPlaceholder
          && row.hasClearPassword === true && row.authChecked === true
          && row.title === saved.expectedTitles[index])
        && saved.reopenedRoute === first.expectedRoute
        && saved.profile.hasPassword === true
        && saved.profile.jump.length === 2
        && saved.profile.jump.every((hop, index) => hop.host === jumpHops[index].host
          && hop.port === jumpHops[index].port && hop.hasPassword === true
          && hop.has_password === true && hopFlagClean(hop))
        && !!saved.ipcProfile && saved.ipcProfile.jump.length === 2
        && saved.ipcProfile.jump.every((hop, index) => hop.host === jumpHops[index].host
          && hop.port === jumpHops[index].port && hop.has_password === true && hopFlagClean(hop))
        && !JSON.stringify(saved.ipcProfile).includes(jumpHops[0].password)
        && !JSON.stringify(saved.ipcProfile).includes(jumpHops[1].password)
        && !!jumpConfigProfile && jumpConfigProfile.jump.length === 2
        && jumpConfigProfile.jump.every((hop, index) => hop.host === jumpHops[index].host
          && hop.port === jumpHops[index].port && hop.username === jumpHops[index].username
          && hop.hasPassword === true && hopFlagClean(hop))
        && !jumpConfigText.includes(jumpHops[0].password)
        && !jumpConfigText.includes(jumpHops[1].password)
        && !jumpConfigText.includes('BEGIN OPENSSH PRIVATE KEY');
    }

    // 2) Connect the saved chain through its sidebar row: the session reports
    // connected over two hops and SFTP lists the target's hello.txt.
    try {
      const jumpConnect = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 40000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(proxyJump.profileId || '')};
        if (!id) throw new Error('jump profile id missing');
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
        if (!row) throw new Error('jump connection row missing');
        row.click();
        await wait(() => {
          const state = App.state.sessions[id] && App.state.sessions[id].state;
          if (state === 'error') throw new Error('jump chain connect failed');
          return App.state.activeId === id && state === 'connected';
        }, 'jump chain connected');
        await wait(() => !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'jump chain file tree');
        const status = (await window.api.session.status()).find((item) => item.id === id) || null;
        const entries = (await window.api.fs.list(id, '/')).entries.map((entry) => entry.path);
        const profile = (await window.api.connections.list()).find((item) => item.id === id) || null;
        return { id, activeId: App.state.activeId, uiState: App.state.sessions[id]?.state || null, status,
          cwd: App.state.cwd, entries, profileJump: profile ? profile.jump : null };
      })()`);
      proxyJump.connect = jumpConnect;
      result.checks.proxyJumpChainConnectAndSftp = jumpConnect.uiState === 'connected'
        && jumpConnect.activeId === jumpConnect.id
        && jumpConnect.status?.state === 'connected'
        && jumpConnect.cwd === '/' && jumpConnect.entries.includes('/hello.txt')
        && Array.isArray(jumpConnect.profileJump) && jumpConnect.profileJump.length === 2
        && jumpConnect.profileJump.every((hop, index) => hop.host === jumpHops[index].host
          && hop.port === jumpHops[index].port);
    } catch (error) {
      proxyJump.connectError = String(error && error.stack ? error.stack : error);
      proxyJump.connectSession = await sessionBinding(cdp);
      result.checks.proxyJumpChainConnectAndSftp = false;
    }

    // 3) The terminal over the chain session runs echo, and the retained backend
    // exec keeps working for internal callers. The stage pins
    // App.state.activeId to the jump profile and records the ids actually used,
    // so a direct session left active by an earlier stage fails the binding
    // instead of passing silently.
    const jumpTermText = `jump-chain-term-${jumpStamp}`;
    const jumpExecText = `jump-chain-exec-${jumpStamp}`;
    try {
      const shellsBeforeChain = (await fixture.request('terminal-state', 'terminal-state')).terminal.shells;
      const chainTerminal = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 60000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        window.__srsTermRead = window.__srsTermRead || ((pane) => {
          const buffer = pane.term.buffer.active;
          const lines = [];
          for (let index = 0; index < buffer.length; index += 1) {
            const line = buffer.getLine(index);
            if (line) lines.push(line.translateToString(true));
          }
          return lines.join('\\n');
        });
        const id = ${JSON.stringify(proxyJump.profileId || '')};
        if (!id) throw new Error('jump profile id missing');
        let bound = false;
        try {
          await wait(() => App.state.activeId === id, 'jump session active before terminal', 20000);
          bound = true;
        } catch { /* recorded as a mismatch below instead of hiding the evidence */ }
        const sessionsBefore = await window.api.session.status();
        const statusBefore = sessionsBefore.find((item) => item.id === id) || null;
        const activeIdBefore = App.state.activeId;
        if (!bound || !statusBefore || statusBefore.state !== 'connected') {
          return { id, ran: false, activeIdBefore, statusBefore,
            sessionsBefore: sessionsBefore.map((item) => ({ id: item.id, state: item.state })),
            mismatch: { expectedActiveId: id, activeId: activeIdBefore, expectedState: 'connected',
              actualState: statusBefore ? statusBefore.state : null } };
        }
        document.querySelector('.tab[data-tab="terminal"]').click();
        await wait(() => !document.getElementById('view-terminal').hidden, 'jump terminal tab visible');
        await wait(() => {
          const host = App.terminal.hosts.get(id);
          const pane = host && host.activeId ? App.terminal.panes.get(host.activeId) : null;
          return !!host && host.ids.length === 1 && !!pane && pane.status === 'ready' && !!pane.backendId;
        }, 'jump terminal ready');
        const host = App.terminal.hosts.get(id);
        const pane = App.terminal.panes.get(host.activeId);
        const read = () => (window.__srsRead ? window.__srsRead(pane.localId) : window.__srsTermRead(pane));
        pane.term.focus();
        await wait(() => read().includes('Test shell ready'), 'jump terminal prompt');
        const command = 'echo ' + ${JSON.stringify(jumpTermText)};
        pane.term.paste(command + '\\r');
        await wait(() => read().includes(${JSON.stringify(jumpTermText)}), 'jump terminal echo');
        return { id, ran: true, activeIdBefore, activeIdAfter: App.state.activeId,
          statusBefore, terminalBackendId: pane.backendId, localId: pane.localId,
          status: pane.status, text: read(), command };
      })()`);
      const chainExec = await cdp.evaluate(`(async () => {
        const id = ${JSON.stringify(proxyJump.profileId || '')};
        const result = await window.api.exec(id, ${JSON.stringify(`echo ${jumpExecText}`)});
        return { stdout: result.stdout, code: result.code, truncated: result.truncated,
          sessionState: (await window.api.session.status()).find((item) => item.id === id)?.state || null };
      })()`);
      const shellsAfterChain = (await fixture.request('terminal-state', 'terminal-state')).terminal.shells;
      proxyJump.terminal = { chainTerminal, chainExec, shellsBeforeChain, shellsAfterChain };
      result.checks.proxyJumpExecThroughChain = chainTerminal.ran === true
        && chainTerminal.activeIdBefore === chainTerminal.id
        && chainTerminal.activeIdAfter === chainTerminal.id
        && chainTerminal.statusBefore?.state === 'connected'
        && chainTerminal.status === 'ready' && typeof chainTerminal.terminalBackendId === 'string'
        && chainTerminal.text.includes(jumpTermText)
        && shellsBeforeChain >= 1
        // The terminal shell may already be open when the chain connects, but more
        // than one additional shell still means duplicate terminal creation.
        && shellsAfterChain >= 1 && shellsAfterChain <= shellsBeforeChain + 1
        && chainExec.code === 0 && chainExec.truncated === false
        && chainExec.stdout === `${jumpExecText}\n` && chainExec.sessionState === 'connected';
    } catch (error) {
      proxyJump.execError = String(error && error.stack ? error.stack : error);
      proxyJump.execSession = await sessionBinding(cdp);
      result.checks.proxyJumpExecThroughChain = false;
    }

    // 4) Chunked upload over the chain lands byte-identical in the target root.
    const jumpUploadName = `jump-upload-${jumpStamp}.bin`;
    const jumpUploadBytes = deterministicBytes(1536 * 1024 + 13, 41);
    try {
      jumpUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-accept-jump-upload-'));
      jumpUploadFile = path.join(jumpUploadDir, jumpUploadName);
      fs.writeFileSync(jumpUploadFile, jumpUploadBytes);
      const jumpFilesRoot = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 20000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(proxyJump.profileId || '')};
        if (!id) throw new Error('jump profile id missing');
        // The file tree, cwd and the upload itself all follow the active
        // session, so the stage refuses to arm the file input unless the jump
        // chain is the active, connected session.
        let bound = false;
        try {
          await wait(() => App.state.activeId === id, 'jump session active before upload', 20000);
          bound = true;
        } catch { /* recorded as a mismatch below instead of hiding the evidence */ }
        const sessions = await window.api.session.status();
        const status = sessions.find((item) => item.id === id) || null;
        const activeId = App.state.activeId;
        if (!bound || !status || status.state !== 'connected') {
          return { id, bound: false, activeId, status,
            sessions: sessions.map((item) => ({ id: item.id, state: item.state })),
            mismatch: { expectedActiveId: id, activeId, expectedState: 'connected',
              actualState: status ? status.state : null } };
        }
        document.querySelector('.tab[data-tab="files"]').click();
        const pathInput = document.getElementById('path-input');
        pathInput.value = '/';
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'jump files root');
        const entries = (await window.api.fs.list(id, '/')).entries.map((entry) => entry.path);
        window.__srsJumpUpload = { toasts: [], original: App.toast };
        App.toast = (message, options = {}) => {
          window.__srsJumpUpload.toasts.push({ message: String(message), type: options.type || 'info' });
          return window.__srsJumpUpload.original(message, options);
        };
        return { id, bound: true, activeId, status, cwd: App.state.cwd, entries };
      })()`);
      proxyJump.uploadSession = jumpFilesRoot;
      if (!jumpFilesRoot.bound) {
        throw new Error(`upload session mismatch: expected activeId=${jumpFilesRoot.id} `
          + `got activeId=${jumpFilesRoot.activeId} (${JSON.stringify(jumpFilesRoot.mismatch || null)})`);
      }
      const jumpDocument = await cdp.send('DOM.getDocument', { depth: 1 });
      const jumpInput = await cdp.send('DOM.querySelector', { nodeId: jumpDocument.root.nodeId, selector: '#upload-input' });
      if (!jumpInput.nodeId) throw new Error('#upload-input was not found for the jump upload');
      await cdp.send('DOM.setFileInputFiles', { files: [jumpUploadFile], nodeId: jumpInput.nodeId });
      const jumpUpload = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 90000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(proxyJump.profileId || '')};
        const name = ${JSON.stringify(jumpUploadName)};
        try {
          await wait(() => !!document.querySelector('.tree-node[data-path="/' + CSS.escape(name) + '"]'), 'jump upload tree entry');
          await wait(() => !App.files._uploading, 'jump upload finished');
        } finally {
          const state = window.__srsJumpUpload;
          App.toast = state.original;
        }
        const status = (await window.api.session.status()).find((item) => item.id === id) || null;
        const listed = (await window.api.fs.list(id, '/')).entries.map((entry) => entry.path);
        return { id, treePaths: [...document.querySelectorAll('#tree .tree-node')].map((node) => node.dataset.path),
          hasEntry: !!document.querySelector('.tree-node[data-path="/' + CSS.escape(name) + '"]'),
          listed, activeIdAfter: App.state.activeId,
          toasts: window.__srsJumpUpload.toasts, sessionState: status ? status.state : null,
          uploading: App.files._uploading };
      })()`);
      const jumpUploadDisk = path.join(fixture.endpoint.root, jumpUploadName);
      const jumpDiskBytes = fs.existsSync(jumpUploadDisk) ? fs.readFileSync(jumpUploadDisk) : null;
      proxyJump.upload = { name: jumpUploadName, localBytes: jumpUploadBytes.length,
        localSha256: sha256Buffer(jumpUploadBytes),
        remoteBytes: jumpDiskBytes ? jumpDiskBytes.length : null,
        remoteSha256: jumpDiskBytes ? sha256Buffer(jumpDiskBytes) : null,
        root: jumpFilesRoot, ui: jumpUpload };
      result.checks.proxyJumpUploadReachesServer = !!jumpDiskBytes
        && jumpDiskBytes.length === jumpUploadBytes.length
        && sha256Buffer(jumpDiskBytes) === sha256Buffer(jumpUploadBytes)
        && jumpFilesRoot.bound === true && jumpFilesRoot.activeId === jumpFilesRoot.id
        && jumpFilesRoot.status?.state === 'connected' && jumpFilesRoot.entries.includes('/hello.txt')
        && jumpUpload.id === jumpFilesRoot.id
        && jumpUpload.activeIdAfter === jumpUpload.id && jumpUpload.sessionState === 'connected'
        && jumpUpload.listed.includes(`/${jumpUploadName}`)
        && jumpUpload.hasEntry === true && jumpUpload.uploading === false
        && jumpUpload.toasts.some((toast) => toast.type === 'success');
    } catch (error) {
      proxyJump.uploadError = String(error && error.stack ? error.stack : error);
      proxyJump.uploadSessionAfterError = await sessionBinding(cdp);
      result.checks.proxyJumpUploadReachesServer = false;
    }

    // 5) A wrong hop password fails at Jump host 1: the sidebar shows the error
    // state, the message names the hop, no session is registered or persisted,
    // and deleting the profile removes the hop secret.
    try {
      const wrongName = `B2 jump wrong password ${jumpStamp}`;
      const wrongHop = jumpHops[0];
      // The save is a separate step so the harness learns the profile id even
      // if the failure stage below breaks; cleanup can then still sweep the
      // hop credential.
      const wrongProfile = await cdp.evaluate(`(async () => {
        const target = ${JSON.stringify(jumpTarget)};
        const hop = ${JSON.stringify({ host: wrongHop.host, port: wrongHop.port, username: wrongHop.username })};
        const profile = await window.api.connections.save({ name: ${JSON.stringify(wrongName)},
          host: target.host, port: target.port, username: target.username, authType: 'password',
          password: target.password, hostKeyPolicy: 'tofu',
          jump: [{ host: hop.host, port: hop.port, username: hop.username, authType: 'password',
            password: 'srs-wrong-jump-password' }] });
        await App.connections.refresh();
        const secretName = ${JSON.stringify(jumpSecretName('__ID__', wrongHop))}.replace('__ID__', profile.id);
        const credentialBefore = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        return { id: profile.id, secretName, credentialBefore };
      })()`);
      jumpProfileIds.push(wrongProfile.id);
      proxyJump.wrongProfile = wrongProfile;
      const wrong = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 40000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const id = ${JSON.stringify(wrongProfile.id)};
        const secretName = ${JSON.stringify(wrongProfile.secretName)};
        const credentialBefore = ${JSON.stringify(wrongProfile.credentialBefore)};
        const toasts = [];
        const originalToast = App.toast;
        App.toast = (message, options = {}) => {
          toasts.push({ message: String(message), type: options.type || 'info', title: options.title || '' });
          return originalToast(message, options);
        };
        try {
          const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
          if (!row) throw new Error('wrong-password connection row missing');
          row.click();
          await wait(() => App.state.sessions[id]?.state === 'error', 'wrong jump password error state');
          await new Promise((resolve) => setTimeout(resolve, 300));
        } finally { App.toast = originalToast; }
        const statusAfter = await window.api.session.status();
        const uiState = App.state.sessions[id] ? App.state.sessions[id].state : null;
        let directError = null;
        try {
          await window.api.session.connect(id);
        } catch (error) {
          directError = { code: App.errCode(error), message: App.errFrom(error).message };
        }
        await window.api.connections.delete(id);
        await App.connections.refresh();
        const credentialAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: secretName });
        const remaining = (await window.api.connections.list()).map((item) => item.id);
        return { id, name: ${JSON.stringify(wrongName)}, secretName, credentialBefore, credentialAfter,
          toasts, uiState, directError,
          sessionAfter: statusAfter.find((item) => item.id === id) || null,
          remaining };
      })()`);
      proxyJump.wrongPassword = wrong;
      const wrongConfig = JSON.parse(fs.readFileSync(findFile(dataRoot, 'config.json'), 'utf8'));
      proxyJump.wrongPassword.activeSessions = wrongConfig.settings.activeSessions || [];
      result.checks.proxyJumpWrongPasswordRejected = wrong.toasts.some((toast) => toast.type === 'error'
          && /Jump host 1/.test(toast.message) && toast.message.includes(`${wrongHop.host}:${wrongHop.port}`))
        && wrong.directError?.code === 'authentication'
        && /Jump host 1/.test(wrong.directError?.message || '')
        && wrong.directError?.message.includes(`${wrongHop.host}:${wrongHop.port}`)
        && wrong.sessionAfter?.state === 'disconnected' && !wrong.activeSessions.includes(wrong.id)
        && wrong.credentialBefore === true && wrong.credentialAfter === false
        && !wrong.remaining.includes(wrong.id);
    } catch (error) {
      proxyJump.wrongPasswordError = String(error && error.stack ? error.stack : error);
      result.checks.proxyJumpWrongPasswordRejected = false;
    }

    // 6) An unsaved chain of five hops is rejected as validation before any
    // socket is opened; the running sessions are untouched.
    try {
      const activeSessionsBefore = JSON.parse(fs.readFileSync(findFile(dataRoot, 'config.json'), 'utf8'))
        .settings.activeSessions || [];
      const tooMany = await cdp.evaluate(`(async () => {
        const target = ${JSON.stringify(jumpTarget)};
        const hops = Array.from({ length: 5 }, (_, index) => ({ host: 'hop' + (index + 1) + '.acceptance.invalid',
          port: 22, username: 'jump', authType: 'password', password: 'srs-validation-password' }));
        const before = await window.api.session.status();
        let error = null;
        try {
          await window.__TAURI_INTERNALS__.invoke('session_connect', { request: { host: target.host,
            port: target.port, username: target.username, authType: 'password', password: target.password,
            hostKeyPolicy: 'accept', jump: hops } });
        } catch (caught) {
          error = { code: App.errCode(caught), message: App.errFrom(caught).message };
        }
        const after = await window.api.session.status();
        return { hopCount: hops.length, error, before, after };
      })()`);
      const activeSessionsAfter = JSON.parse(fs.readFileSync(findFile(dataRoot, 'config.json'), 'utf8'))
        .settings.activeSessions || [];
      proxyJump.tooMany = { ...tooMany, activeSessionsBefore, activeSessionsAfter };
      result.checks.proxyJumpTooManyHopsRejected = tooMany.hopCount === 5
        && tooMany.error?.code === 'validation'
        && /must not exceed 4 hops/.test(tooMany.error?.message || '')
        && tooMany.after.length === tooMany.before.length
        && tooMany.after.every((session) => tooMany.before.some((item) => item.id === session.id && item.state === session.state))
        && activeSessionsAfter.length === activeSessionsBefore.length
        && activeSessionsAfter.every((id) => activeSessionsBefore.includes(id));
    } catch (error) {
      proxyJump.tooManyError = String(error && error.stack ? error.stack : error);
      result.checks.proxyJumpTooManyHopsRejected = false;
    }

    // 7) Each hop verifies its own host key. A tampered pin on the inner hop
    // fails the chain at Jump host 2 before the target is contacted; deleting
    // the tampered pin lets the same request connect again.
    try {
      const innerHop = jumpHops[1];
      const hostKeyName = hostKeyTargetName(innerHop.host, innerHop.port);
      const preseed = writeHostKeyTarget(hostKeyName, 'SHA256:deliberate-acceptance-tamper');
      const listedBefore = hostKeyTargetListed(hostKeyName);
      const tampered = await cdp.evaluate(`(async () => {
        const target = ${JSON.stringify(jumpTarget)};
        const jumps = ${JSON.stringify(jumpHops.map((hop) => ({ host: hop.host, port: hop.port,
          username: hop.username, authType: 'password', password: hop.password })))};
        const before = await window.api.session.status();
        let error = null;
        try {
          await window.__TAURI_INTERNALS__.invoke('session_connect', { request: { host: target.host,
            port: target.port, username: target.username, authType: 'password', password: target.password,
            hostKeyPolicy: 'tofu', jump: jumps } });
        } catch (caught) {
          error = { code: App.errCode(caught), message: App.errFrom(caught).message };
        }
        const after = await window.api.session.status();
        return { error, before, after };
      })()`);
      const removed = deleteCredentialTarget(hostKeyName);
      const listedAfter = hostKeyTargetListed(hostKeyName);
      const recovered = await cdp.evaluate(`(async () => {
        const target = ${JSON.stringify(jumpTarget)};
        const jumps = ${JSON.stringify(jumpHops.map((hop) => ({ host: hop.host, port: hop.port,
          username: hop.username, authType: 'password', password: hop.password })))};
        const id = await window.__TAURI_INTERNALS__.invoke('session_connect', { request: { host: target.host,
          port: target.port, username: target.username, authType: 'password', password: target.password,
          hostKeyPolicy: 'tofu', jump: jumps } });
        const entries = (await window.api.fs.list(id, '/')).entries.map((entry) => entry.path);
        const exec = await window.api.exec(id, 'echo recovered-jump-chain');
        let disconnectError = null;
        try {
          await window.__TAURI_INTERNALS__.invoke('ssh_disconnect', { connectionId: id });
        } catch (caught) { disconnectError = String(caught && caught.message != null ? caught.message : caught); }
        return { id, entries, exec, disconnectError };
      })()`);
      proxyJump.hostKey = { innerHop: { host: innerHop.host, port: innerHop.port }, hostKeyName,
        preseed, listedBefore, tampered, removed, listedAfter, recovered };
      result.checks.proxyJumpHostKeyPerHopRejected = preseed.status === 0 && listedBefore.listed === true
        && tampered.error?.code === 'host_key'
        && /Jump host 2/.test(tampered.error?.message || '')
        && tampered.error?.message.includes(`${innerHop.host}:${innerHop.port}`)
        && /host key/i.test(tampered.error?.message || '')
        && tampered.after.length === tampered.before.length
        && removed.status === 0 && listedAfter.listed === false
        && recovered.entries.includes('/hello.txt')
        && recovered.exec?.code === 0 && recovered.exec?.stdout === 'recovered-jump-chain\n'
        && recovered.disconnectError === null;
    } catch (error) {
      proxyJump.hostKeyError = String(error && error.stack ? error.stack : error);
      result.checks.proxyJumpHostKeyPerHopRejected = false;
    }

    // 8) Removing every hop row and saving through "Save & connect" rebuilds
    // the session as a direct dial, and the removed hops' stored passwords are
    // deleted with the profile edit.
    try {
      const clearName = `B2 jump clear ${jumpStamp}`;
      const clearProfile = await cdp.evaluate(`(async () => {
        const wait = async (predicate, label, timeout = 40000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error('Timed out: ' + label);
        };
        const target = ${JSON.stringify(jumpTarget)};
        const hops = ${JSON.stringify(jumpHops.map((hop) => ({ host: hop.host, port: hop.port,
          username: hop.username, authType: 'password', password: hop.password })))};
        const profile = await window.api.connections.save({ name: ${JSON.stringify(clearName)},
          host: target.host, port: target.port, username: target.username, authType: 'password',
          password: target.password, hostKeyPolicy: 'tofu', jump: hops });
        await App.connections.refresh();
        const secretNames = ${JSON.stringify(jumpHops.map((hop) => jumpSecretName('__ID__', hop)))}.map((name) => name.replace('__ID__', profile.id));
        const secretsBefore = {};
        for (const name of secretNames) secretsBefore[name] = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name });
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(profile.id) + '"]');
        if (!row) throw new Error('clear-hops connection row missing');
        row.click();
        await wait(() => App.state.sessions[profile.id]?.state === 'connected'
          && App.state.activeId === profile.id, 'clear-hops chain connected and active');
        await wait(() => !!document.querySelector('.tree-node[data-path="/hello.txt"]'), 'clear-hops chain tree');
        const chainedState = App.state.sessions[profile.id].state;
        row.querySelector('.icon-btn:not(.danger)').click();
        await wait(() => !document.getElementById('modal-overlay').hidden, 'clear-hops edit modal');
        const modal = document.getElementById('modal');
        let remove = modal.querySelector('.jump-remove');
        while (remove) {
          remove.click();
          remove = modal.querySelector('.jump-remove');
        }
        const rowsAfterRemove = modal.querySelectorAll('.jump-list .jump-row').length;
        const routeAfterRemove = modal.querySelector('.jump-route').textContent;
        const expectedDirectRoute = t('conn.jump.route', { route: target.host + ':' + target.port });
        // Save & connect tears the chain session down and rebuilds it from the
        // hop-less profile. Record every renderer transition so a fast direct
        // reconnect cannot hide the teardown.
        window.__srsClearHopsStates = [];
        const originalSetState = App.connections.setState;
        App.connections.setState = (sessionId, state) => {
          if (sessionId === profile.id) window.__srsClearHopsStates.push(state);
          return originalSetState.call(App.connections, sessionId, state);
        };
        try {
          [...modal.querySelectorAll('.modal-foot button')]
            .find((button) => button.textContent.trim() === t('conn.saveConnect')).click();
          await wait(() => document.getElementById('modal-overlay').hidden, 'clear-hops modal close');
          await wait(() => window.__srsClearHopsStates.includes('connecting'), 'clear-hops reconnect started');
          await wait(() => App.state.sessions[profile.id]?.state === 'connected', 'clear-hops direct connected');
        } finally { App.connections.setState = originalSetState; }
        await wait(() => App.state.activeId === profile.id
          && App.state.sessions[profile.id]?.state === 'connected', 'clear-hops direct active');
        await wait(() => App.state.cwd === '/' && !!document.querySelector('.tree-node[data-path="/hello.txt"]'),
          'clear-hops direct tree');
        const savedProfile = (await window.api.connections.list()).find((item) => item.id === profile.id) || null;
        const secretsAfter = {};
        for (const name of secretNames) secretsAfter[name] = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name });
        const status = (await window.api.session.status()).find((item) => item.id === profile.id) || null;
        return { id: profile.id, activeId: App.state.activeId, chainedState, rowsAfterRemove, routeAfterRemove,
          expectedDirectRoute,
          savedJump: savedProfile ? savedProfile.jump : null, secretsBefore, secretsAfter,
          stateHistory: window.__srsClearHopsStates,
          sessionState: status ? status.state : null, cwd: App.state.cwd,
          hasHello: !!document.querySelector('.tree-node[data-path="/hello.txt"]') };
      })()`);
      proxyJump.clearHops = clearProfile;
      jumpProfileIds.push(clearProfile.id);
      await cdp.evaluate(`(async () => {
        await window.api.connections.delete(${JSON.stringify(clearProfile.id)});
        await App.connections.refresh();
        await App.connections.setActive(${JSON.stringify(proxyJump.profileId)}, { force: true });
        return true;
      })()`);
      result.checks.proxyJumpClearHopsConnectsDirect = clearProfile.chainedState === 'connected'
        && clearProfile.activeId === clearProfile.id
        && clearProfile.rowsAfterRemove === 0
        && clearProfile.routeAfterRemove === clearProfile.expectedDirectRoute
        && Array.isArray(clearProfile.savedJump) && clearProfile.savedJump.length === 0
        && Array.isArray(clearProfile.stateHistory) && clearProfile.stateHistory.includes('connecting')
        && clearProfile.stateHistory[clearProfile.stateHistory.length - 1] === 'connected'
        && Object.values(clearProfile.secretsBefore).every((value) => value === true)
        && Object.values(clearProfile.secretsAfter).every((value) => value === false)
        && clearProfile.sessionState === 'connected' && clearProfile.cwd === '/'
        && clearProfile.hasHello === true;
    } catch (error) {
      proxyJump.clearHopsError = String(error && error.stack ? error.stack : error);
      result.checks.proxyJumpClearHopsConnectsDirect = false;
    }

    // Snapshot the config before the restart so check 9 can prove hop secrets
    // are absent on disk while the chain still restores from the credential
    // store (the password never reaches config.json).
    const jumpConfigBeforeRestart = JSON.parse(fs.readFileSync(findFile(dataRoot, 'config.json'), 'utf8'));
    const jumpConfigTextBeforeRestart = fs.readFileSync(findFile(dataRoot, 'config.json'), 'utf8');
    proxyJump.beforeRestart = { config: jumpConfigBeforeRestart.connections.find((item) => item.id === proxyJump.profileId) || null,
      containsHop1Password: jumpConfigTextBeforeRestart.includes(jumpHops[0].password),
      containsHop2Password: jumpConfigTextBeforeRestart.includes(jumpHops[1].password),
      containsInlineKey: jumpConfigTextBeforeRestart.includes('BEGIN OPENSSH PRIVATE KEY'),
      hopSecrets: proxyJump.hopSecrets };

    newCoverage.finishedAt = new Date().toISOString();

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
    result.firstExit = result.exit;

    child = spawn(exe, [], { cwd: path.dirname(exe), env, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    result.secondPid = child.pid;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (result.stdout.length < 65536) result.stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (result.stderr.length < 65536) result.stderr += chunk; });
    const secondTarget = await findPageTarget(child);
    secondCdp = new Cdp(secondTarget.webSocketDebuggerUrl);
    await secondCdp.connect();
    await secondCdp.send('Runtime.enable');
    await secondCdp.send('Page.enable');
    await secondCdp.send('Log.enable');
    const restored = await secondCdp.evaluate(`(async () => {
      const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
      const keyId = ${JSON.stringify(keyFormInteraction.profile.id)};
      const jumpId = ${JSON.stringify(proxyJump.profileId || '')};
      const jumpHopSecrets = ${JSON.stringify(proxyJump.hopSecrets || [])};
      const expectedConnections = jumpId ? 3 : 2;
      const wait = async (predicate, label, timeout = 25000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      await wait(() => window.App && App.state.connections.length === expectedConnections, 'persisted connections load');
      await wait(async () => (await window.api.session.status()).some((session) => session.id === passwordId && session.state === 'connected'), 'session restart recovery');
      let jumpRestore = null;
      if (jumpId) {
        // The restarted process must rebuild the hop chain from the stored
        // credentials; the target and both hops come back as one session.
        await wait(async () => (await window.api.session.status())
          .some((session) => session.id === jumpId && session.state === 'connected'), 'jump session restart recovery', 45000);
        const jumpEntries = (await window.api.fs.list(jumpId, '/')).entries.map((entry) => entry.path);
        const jumpExec = await window.api.exec(jumpId, 'echo restored-jump-chain');
        const jumpSecrets = {};
        for (const name of jumpHopSecrets) {
          jumpSecrets[name] = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name });
        }
        const jumpStatus = (await window.api.session.status()).find((session) => session.id === jumpId) || null;
        jumpRestore = { id: jumpId, status: jumpStatus, entries: jumpEntries, exec: jumpExec, secrets: jumpSecrets };
      }
      const theme = await window.api.settings.get('ui.theme');
      const lang = await window.api.settings.get('ui.lang');
      const recent = await window.api.settings.get('recentFiles', []);
      // restoreForwards is on (the default) and the earlier toggle stage left
      // it on, so all three saved definitions must come back active on their
      // own. Poll until each kind reports active instead of assuming replay is
      // synchronous.
      let forwards = [];
      let restoreWaitError = null;
      try {
        await wait(async () => {
          forwards = await window.api.forward.list(passwordId);
          return forwards.length === 3 && forwards.every((forward) => forward.status === 'active');
        }, 'restored forwards active', 30000);
      } catch (error) {
        restoreWaitError = String(error && error.message ? error.message : error);
      }
      forwards = await window.api.forward.list(passwordId);
      const windowState = await window.api.window.state();
      const sessions = await window.api.session.status();
      const passwordSecretName = 'srs-tauri:connection:' + passwordId + ':password';
      const keySecretName = 'srs-tauri:connection:' + keyId + ':privateKey';
      const passwordSecretBefore = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: passwordSecretName });
      const keySecretBefore = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: keySecretName });
      await App.connections.setActive(passwordId);
      document.querySelector('.tab[data-tab="ports"]').click();
      await App.ports.refresh();
      let rowsReady = false;
      try {
        await wait(() => ['local', 'remote', 'dynamic'].every((type) => (App.state.forwards || [])
          .some((forward) => forward.type === type && forward.status === 'active')), 'restored forward rows');
        rowsReady = true;
      } catch { rowsReady = false; }
      const activeForwardBeforeDelete = null;
      const sessionStatusBeforeDelete = await window.api.session.status();
      return { theme, lang, recent, forwards, windowState, sessions, passwordSecretBefore, keySecretBefore,
        jumpRestore, restoreWaitError, rowsReady, activeForwardBeforeDelete, sessionStatusBeforeDelete };
    })()`);
    const restartedConfigPath = findFile(dataRoot, 'config.json');
    const restartedConfig = JSON.parse(fs.readFileSync(restartedConfigPath, 'utf8'));
    const restartedPasswordConfig = restartedConfig.connections.find((item) => item.id === connectionInteraction.connectionId);
    const restartedKeyConfig = restartedConfig.connections.find((item) => item.id === keyFormInteraction.profile.id);
    const restartedJumpConfig = proxyJump.profileId
      ? restartedConfig.connections.find((item) => item.id === proxyJump.profileId) || null
      : null;
    const restartedConfigText = fs.readFileSync(restartedConfigPath, 'utf8');
    result.restartRecovery = { theme: restored.theme, lang: restored.lang,
      recent: restored.recent, windowState: restored.windowState, sessions: restored.sessions,
      forwards: restored.forwards.map((forward) => ({ id: forward.id, type: forward.type, status: forward.status,
        group: forward.group, bindPort: forward.bindPort, configuredBindPort: forward.configuredBindPort,
        destHost: forward.destHost, destPort: forward.destPort })),
      activeForwardBeforeDelete: restored.activeForwardBeforeDelete,
      sessionStatusBeforeDelete: restored.sessionStatusBeforeDelete,
      restoreWaitError: restored.restoreWaitError || null,
      rowsReady: restored.rowsReady === true,
      jumpRestore: restored.jumpRestore,
      restartedConfig: { path: restartedConfigPath, connectionCount: restartedConfig.connections.length,
        passwordHomeDir: restartedPasswordConfig?.homeDir || null,
        passwordForwardCount: restartedPasswordConfig?.forwards?.length ?? null,
        passwordForwardBindPorts: (restartedPasswordConfig?.forwards || []).map((forward) => forward.bindPort),
        passwordRestoreForwards: restartedPasswordConfig?.restoreForwards ?? null,
        keyAuthType: restartedKeyConfig?.authType || null,
        jumpHosts: restartedJumpConfig ? restartedJumpConfig.jump.map((hop) => ({ host: hop.host, port: hop.port,
          username: hop.username, hasPassword: hop.hasPassword })) : null } };
    const expectedForwardIds = [forwardInteraction.forward.id, remoteForwardInteraction.view.id,
      dynamicForwardInteraction.view?.id].filter(Boolean);
    result.checks.configCompleteAfterSaveAndRestart = restartedConfig.connections.length === 3
      && restartedPasswordConfig?.homeDir === configuredHomeDir
      && restartedPasswordConfig?.forwards?.length === 3
      && expectedForwardIds.every((id) => restartedPasswordConfig.forwards.some((forward) => forward.id === id))
      && restartedKeyConfig?.authType === 'key'
      && !!restartedJumpConfig && restartedJumpConfig.jump.length === 2;
    // Persisted jump credentials: the hop passwords live only in the platform
    // credential store. After the restart the chain is rebuilt from them, while
    // config.json still contains neither a hop password nor private key.
    {
      const jumpRestore = restored.jumpRestore;
      const hopSecretsPresent = jumpRestore && jumpHops.every((hop) =>
        jumpRestore.secrets[jumpCredentialName(proxyJump.profileId, hop.host, hop.username, hop.port, 'password')] === true);
      result.checks.proxyJumpSecretsNotPersistedInConfig = !!restartedJumpConfig
        && restartedConfigText.length > 0
        && !restartedConfigText.includes(jumpHops[0].password)
        && !restartedConfigText.includes(jumpHops[1].password)
        && !restartedConfigText.includes('BEGIN OPENSSH PRIVATE KEY')
        && restartedJumpConfig.jump.length === 2
        && restartedJumpConfig.jump.every((hop, index) => hop.host === jumpHops[index].host
          && hop.port === jumpHops[index].port && hop.username === jumpHops[index].username
          && hop.hasPassword === true
          && !Object.prototype.hasOwnProperty.call(hop, 'password')
          && !Object.prototype.hasOwnProperty.call(hop, 'passphrase')
          && !Object.prototype.hasOwnProperty.call(hop, 'privateKey'))
        && !!jumpRestore && jumpRestore.status?.state === 'connected'
        && jumpRestore.entries.includes('/hello.txt')
        && jumpRestore.exec?.code === 0 && jumpRestore.exec?.stdout === 'restored-jump-chain\n'
        && hopSecretsPresent === true;
    }
    // All three definitions keep their configured 0 after the restart while
    // the live rows report real ephemeral ports. A random port captured by a
    // list->save round-trip would surface in config.json here.
    const restoredForwardOf = (id) => restored.forwards.find((forward) => forward.id === id) || null;
    const restoredLocal = restoredForwardOf(forwardInteraction.forward.id);
    const restoredRemote = restoredForwardOf(remoteForwardInteraction.view.id);
    const restoredDynamic = restoredForwardOf(dynamicForwardInteraction.view?.id || '');
    const restoredKinds = ['local', 'remote', 'dynamic'];
    result.restoredForwards = { local: restoredLocal, remote: restoredRemote, dynamic: restoredDynamic,
      config: (restartedPasswordConfig?.forwards || []).map((forward) => ({ id: forward.id, type: forward.type,
        bindPort: forward.bindPort, group: forward.group })) };
    // Real traffic through every restored forward: the whole point of the
    // restore path is that the listener, the route and the session all came
    // back together after a full process restart.
    result.restoreEcho = {
      local: restoredLocal ? await echoThrough(restoredLocal.bindPort) : null,
      remote: restoredRemote ? await echoThrough(restoredRemote.bindPort) : null,
      socks: restoredDynamic
        ? await socks5Echo(restoredDynamic.bindPort, '127.0.0.1', fixture.endpoint.echoPort) : null,
    };
    result.restoreTraffic = {
      local: restoredLocal ? await forwardTrafficSample(secondCdp, connectionInteraction.connectionId,
        restoredLocal.id) : null,
      remote: restoredRemote ? await forwardTrafficSample(secondCdp, connectionInteraction.connectionId,
        restoredRemote.id) : null,
      dynamic: restoredDynamic ? await forwardTrafficSample(secondCdp, connectionInteraction.connectionId,
        restoredDynamic.id) : null,
    };
    result.checks.restoreForwardsAfterRestart = !!restoredLocal && !!restoredRemote && !!restoredDynamic
      && [restoredLocal, restoredRemote, restoredDynamic].every((forward, index) => forward.type === restoredKinds[index]
        && forward.status === 'active' && forward.configuredBindPort === 0
        && Number.isInteger(forward.bindPort) && forward.bindPort > 0)
      && restoredLocal.group === 'b145-group' && restoredRemote.group === 'b145-remote-group'
      && restoredDynamic.group === 'b145-dynamic-group'
      && result.restoreEcho.local === 'poc\n' && result.restoreEcho.remote === 'poc\n'
      && result.restoreEcho.socks?.replyCode === 0x00 && result.restoreEcho.socks?.echo === 'poc\n'
      && [result.restoreTraffic.local, result.restoreTraffic.remote, result.restoreTraffic.dynamic]
        .every((sample) => !!sample && sample.status === 'active' && sample.bytesUp >= 4 && sample.bytesDown >= 4);

    // Restore switch off: clearing the per-profile switch and reconnecting must
    // keep every saved definition stopped (no listener bound), and a manual
    // start from the row must still work. The local row stays active for the
    // deletion stage below, which is the definition whose port is held open.
    const switchOffInteraction = await secondCdp.evaluate(`(async () => {
      const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
      const echoPort = ${fixture.endpoint.echoPort};
      const wait = async (predicate, label, timeout = 30000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const checkbox = document.getElementById('chk-restore-forwards');
      if (!checkbox.checked) throw new Error('restoreForwards should be on before the switch-off stage');
      checkbox.checked = false;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(() => {
        const profile = App.state.connections.find((item) => item.id === passwordId);
        return !!profile && profile.restoreForwards === false;
      }, 'profile restoreForwards=false');
      const before = await window.api.forward.list(passwordId);
      for (const forward of before) {
        // A definition that failed to restore is already stopped; tunnel_stop
        // reports "not found" for it, which must not abort the stage.
        try { await window.api.forward.stop(passwordId, forward.id); } catch { /* already stopped */ }
      }
      await App.ports.refresh();
      const stopped = await window.api.forward.list(passwordId);
      if (!stopped.every((forward) => forward.status === 'stopped')) {
        throw new Error('Forward did not stop before reconnect: ' + JSON.stringify(stopped));
      }
      window.__srsAcceptanceForwardToasts = [];
      const originalToast = App.toast;
      App.toast = (message, options = {}) => {
        window.__srsAcceptanceForwardToasts.push({ message: String(message), type: options.type || 'info' });
        return originalToast(message, options);
      };
      try {
        await window.api.session.reconnect(passwordId);
        await wait(async () => (await window.api.session.status())
          .some((session) => session.id === passwordId && session.state === 'connected'), 'reconnect after switch off');
        // Give an (incorrectly) scheduled restore a chance to run before the
        // stopped state is judged.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await App.ports.refresh();
        // Stop must have released every listener: a reconnect cannot resurrect
        // a definition while the switch is off.
        const afterReconnect = await window.api.forward.list(passwordId);
        await App.ports.refresh();
        document.querySelector('.tab[data-tab="ports"]').click();
        return { before: before.map((forward) => ({ id: forward.id, type: forward.type, status: forward.status,
          bindPort: forward.bindPort, configuredBindPort: forward.configuredBindPort })),
        stopped: stopped.map((forward) => ({ id: forward.id, type: forward.type, status: forward.status,
          bindPort: forward.bindPort, configuredBindPort: forward.configuredBindPort })),
        afterReconnect: afterReconnect.map((forward) => ({ id: forward.id, type: forward.type,
          status: forward.status, bindPort: forward.bindPort, configuredBindPort: forward.configuredBindPort })),
        sessionState: (await window.api.session.status()).find((session) => session.id === passwordId)?.state || null,
        toasts: window.__srsAcceptanceForwardToasts.slice() };
      } finally { App.toast = originalToast; }
    })()`);
    const stoppedPorts = { local: restoredLocal?.bindPort || null, remote: restoredRemote?.bindPort || null,
      dynamic: restoredDynamic?.bindPort || null };
    const notRestored = { connected: null, error: null, blocked: 'forward was not restored' };
    const stoppedProbe = {
      local: stoppedPorts.local ? await probeClosed(stoppedPorts.local) : notRestored,
      remote: stoppedPorts.remote ? await probeClosed(stoppedPorts.remote) : notRestored,
      dynamic: stoppedPorts.dynamic ? await probeClosed(stoppedPorts.dynamic) : notRestored,
    };
    const manualStartInteraction = await secondCdp.evaluate(`(async () => {
      const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      document.querySelector('.tab[data-tab="ports"]').click();
      const groupFilter = document.getElementById('fwd-group-filter');
      if (groupFilter.value !== '__all__') {
        groupFilter.value = '__all__';
        groupFilter.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await App.ports.refresh();
      const localId = ${JSON.stringify(forwardInteraction.forward.id)};
      await wait(() => {
        const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(localId) + '"]');
        // A stopped row offers Start (plain) then Remove (danger); an active
        // row offers only Stop (danger).
        return !!row && !row.querySelector('.fwd-actions button').classList.contains('danger');
      }, 'local row start button');
      const row = document.querySelector('#ports-body tr[data-fid="' + CSS.escape(localId) + '"]');
      row.querySelector('.fwd-actions button').click();
      await wait(async () => (await window.api.forward.list(passwordId))
        .some((forward) => forward.id === localId && forward.status === 'active'), 'manual local start after switch off');
      await App.ports.refresh();
      const view = (await window.api.forward.list(passwordId)).find((forward) => forward.id === localId);
      if (!view) throw new Error('Manual start produced no local view');
      return { view, toasts: window.__srsAcceptanceForwardToasts || [] };
    })()`);
    result.restoreSwitchOff = { switchOff: switchOffInteraction, stoppedPorts, stoppedProbe,
      manualStart: manualStartInteraction.view, manualToasts: manualStartInteraction.toasts };
    result.manualStartEcho = await echoThrough(manualStartInteraction.view.bindPort);
    result.checks.restoreForwardsSwitchOffKeepsStopped = !!restoredLocal && !!restoredRemote && !!restoredDynamic
      && switchOffInteraction.sessionState === 'connected'
      && switchOffInteraction.before.length === 3
      && switchOffInteraction.before.every((forward) => forward.status === 'active')
      && switchOffInteraction.stopped.length === 3
      && switchOffInteraction.stopped.every((forward) => forward.status === 'stopped' && forward.configuredBindPort === 0)
      && switchOffInteraction.afterReconnect.length === 3
      && switchOffInteraction.afterReconnect.every((forward) => forward.status === 'stopped'
        && forward.configuredBindPort === 0)
      && [stoppedProbe.local, stoppedProbe.remote, stoppedProbe.dynamic]
        .every((probe) => probe.connected === false && probe.error?.code === 'ECONNREFUSED')
      && manualStartInteraction.view.type === 'local' && manualStartInteraction.view.status === 'active'
      && manualStartInteraction.view.configuredBindPort === 0
      && Number.isInteger(manualStartInteraction.view.bindPort) && manualStartInteraction.view.bindPort > 0
      && result.manualStartEcho === 'poc\n';

    // The persisted definition must still be 0 after a restart; a random
    // listener port captured during the earlier list->save round-trip would
    // show up here (and in the config.json read above).
    result.checks.autoPortConfiguredZeroAfterRestart = restartedPasswordConfig?.forwards?.length === 3
      && restartedPasswordConfig.forwards.every((forward) => forward.bindPort === 0)
      && restored.forwards.length === 3
      && restored.forwards.every((forward) => forward.configuredBindPort === 0
        && Number.isInteger(forward.bindPort) && forward.bindPort > 0 && forward.status === 'active')
      && !!restoredLocal && restoredLocal.type === 'local';

    // The switch-off stage left the local definition running again; that is the
    // live tunnel whose port the deletion stage holds open.
    restored.activeForwardBeforeDelete = manualStartInteraction.view;
    restored.sessionStatusBeforeDelete = await secondCdp.evaluate('window.api.session.status()');
    result.restartRecovery.activeForwardBeforeDelete = restored.activeForwardBeforeDelete;
    result.restartRecovery.sessionStatusBeforeDelete = restored.sessionStatusBeforeDelete;
    heldDeletionSocket = net.createConnection({ host: '127.0.0.1',
      port: restored.activeForwardBeforeDelete.bindPort });
    heldDeletionSocket.on('error', () => {});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Held deletion tunnel connection timed out')), 10000);
      heldDeletionSocket.once('connect', () => { clearTimeout(timer); resolve(); });
    });
    const deletionInteraction = await secondCdp.evaluate(`(async () => {
      const passwordId = ${JSON.stringify(connectionInteraction.connectionId)};
      const keyId = ${JSON.stringify(keyFormInteraction.profile.id)};
      const jumpId = ${JSON.stringify(proxyJump.profileId || '')};
      const jumpSecretNames = ${JSON.stringify(proxyJump.hopSecrets || [])};
      const wait = async (predicate, label, timeout = 20000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Timed out: ' + label);
      };
      const removeProfile = async (id) => {
        const row = document.querySelector('.conn-item[data-conn-id="' + CSS.escape(id) + '"]');
        if (!row) throw new Error('Connection row missing for deletion: ' + id);
        row.querySelector('.icon-btn.danger').click();
        const deleteButton = [...document.querySelectorAll('#modal button')].find((button) => button.textContent.trim() === 'Delete');
        if (!deleteButton) throw new Error('Delete confirmation button missing');
        deleteButton.click();
        await wait(() => !App.state.connections.some((item) => item.id === id), 'profile deletion');
      };
      await removeProfile(keyId);
      await removeProfile(passwordId);
      const jumpSecretsBefore = {};
      for (const name of jumpSecretNames) {
        jumpSecretsBefore[name] = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name });
      }
      if (jumpId) await removeProfile(jumpId);
      const remaining = await window.api.connections.list();
      const passwordSecretName = 'srs-tauri:connection:' + passwordId + ':password';
      const keySecretName = 'srs-tauri:connection:' + keyId + ':privateKey';
      const passwordSecretAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: passwordSecretName });
      const keySecretAfter = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name: keySecretName });
      const jumpSecretsAfter = {};
      for (const name of jumpSecretNames) {
        jumpSecretsAfter[name] = await window.__TAURI_INTERNALS__.invoke('credential_exists', { name });
      }
      const sessionStatusAfterDelete = await window.api.session.status();
      return { remaining, passwordSecretAfter, keySecretAfter, jumpId, jumpSecretsBefore, jumpSecretsAfter,
        sessionStatusAfterDelete };
    })()`);
    result.restartRecovery.remaining = deletionInteraction.remaining;
    result.restartRecovery.passwordSecretAfter = deletionInteraction.passwordSecretAfter;
    result.restartRecovery.keySecretAfter = deletionInteraction.keySecretAfter;
    result.restartRecovery.jumpSecretBefore = deletionInteraction.jumpSecretsBefore;
    result.restartRecovery.jumpSecretAfter = deletionInteraction.jumpSecretsAfter;
    result.restartRecovery.sessionStatusAfterDelete = deletionInteraction.sessionStatusAfterDelete;
    result.checks.settingsAndRecentPersist = restored.theme === 'daylight' && restored.lang === 'en'
      && restored.windowState.pinned === false
      && Array.isArray(restored.recent) && restored.recent.some((item) => (item.path || item) === '/ui.md');
    result.checks.sessionRestartRecovery = restored.sessions.some((session) => session.id === connectionInteraction.connectionId
      && session.state === 'connected');
    result.checks.forwardDefinitionPersists = restored.forwards.length === 3
      && !!restoredLocal && restoredLocal.group === 'b145-group' && restoredLocal.status === 'active'
      && !!restoredRemote && restoredRemote.group === 'b145-remote-group' && restoredRemote.status === 'active'
      && !!restoredDynamic && restoredDynamic.group === 'b145-dynamic-group' && restoredDynamic.status === 'active';
    result.checks.deletionCleanup = deletionInteraction.remaining.length === 0
      && restored.passwordSecretBefore === true && restored.keySecretBefore === true
      && deletionInteraction.passwordSecretAfter === false && deletionInteraction.keySecretAfter === false
      && Object.values(deletionInteraction.jumpSecretsBefore).every((value) => value === true)
      && Object.values(deletionInteraction.jumpSecretsAfter).every((value) => value === false);
    const deletedForwardId = restored.activeForwardBeforeDelete.id;
    const deletedPort = restored.activeForwardBeforeDelete.bindPort;
    const heldSocketClosed = await Promise.race([
      heldDeletionSocket.closed ? true : new Promise((resolve) => heldDeletionSocket.once('close', () => resolve(true))),
      sleep(5000).then(() => false),
    ]);
    const deletedPortProbe = await probeTcp(deletedPort);
    const deletedPortRebind = await rebindTcp(deletedPort);
    heldDeletionSocket.destroy();
    const configAfterDelete = JSON.parse(fs.readFileSync(restartedConfigPath, 'utf8'));
    result.activeTunnelDeletion = { connectionId: connectionInteraction.connectionId,
      forwardId: deletedForwardId, port: deletedPort, activeBeforeDelete: restored.activeForwardBeforeDelete.status,
      heldSocketClosed, deletedPortProbe, deletedPortRebind,
      sessionBefore: restored.sessionStatusBeforeDelete, sessionAfter: deletionInteraction.sessionStatusAfterDelete,
      configAfterDelete: { connectionCount: configAfterDelete.connections.length,
        containsConnection: configAfterDelete.connections.some((item) => item.id === connectionInteraction.connectionId),
        containsForward: JSON.stringify(configAfterDelete).includes(deletedForwardId) },
      credentialsAfterDelete: { password: deletionInteraction.passwordSecretAfter, privateKey: deletionInteraction.keySecretAfter,
        jumpHops: deletionInteraction.jumpSecretsAfter },
      remainingProfiles: deletionInteraction.remaining };
    result.checks.activeTunnelDeletedFromSessionStatus = restored.activeForwardBeforeDelete.status === 'active'
      && restored.sessionStatusBeforeDelete.some((session) => session.id === connectionInteraction.connectionId
        && session.state === 'connected')
      && !deletionInteraction.sessionStatusAfterDelete.some((session) => session.id === connectionInteraction.connectionId);
    result.checks.deletedForwardPortReleasedAndRebindable = heldSocketClosed
      && deletedPortProbe.connected === false && deletedPortRebind.rebound === true
      && deletedPortRebind.port === deletedPort;
    result.checks.deletedConnectionConfigAndCredentialsRemovedNoOrphans = configAfterDelete.connections.length === 0
      && !result.activeTunnelDeletion.configAfterDelete.containsConnection
      && !result.activeTunnelDeletion.configAfterDelete.containsForward
      && deletionInteraction.passwordSecretAfter === false && deletionInteraction.keySecretAfter === false
      && Object.values(deletionInteraction.jumpSecretsAfter).every((value) => value === false)
      && deletionInteraction.remaining.length === 0;
    const secondProcess = processInfo(child.pid);
    result.secondProcess = secondProcess;
    result.checks.secondLaunchRealWindow = secondProcess.found && secondProcess.mainWindowHandle > 0 && secondProcess.responding;
    const secondScreenshot = await secondCdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const secondScreenshotPath = path.join(evidenceDir, 'window-restarted.png');
    fs.writeFileSync(secondScreenshotPath, Buffer.from(secondScreenshot.data, 'base64'));
    result.restartScreenshot = secondScreenshotPath;
    result.restartScreenshotSha256 = sha256(secondScreenshotPath);
    closeWindow(secondProcess.mainWindowHandle);
    result.exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Restarted application did not exit within 15 seconds after WM_CLOSE')), 15000);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    result.checks.secondGracefulClose = result.exit.code === 0 && result.exit.signal === null;
    result.console = cdp.console;
    result.exceptions = cdp.exceptions;
    result.logs = cdp.logs;
    result.console.push(...secondCdp.console);
    result.exceptions.push(...secondCdp.exceptions);
    result.logs.push(...secondCdp.logs);
    result.cdpErrors.push(...cdp.cdpErrors, ...secondCdp.cdpErrors);

    result.dataRootExistsAfter = fs.existsSync(dataRoot);
    result.webViewDataDirExistsAfter = fs.existsSync(path.join(dataRoot, 'EBWebView'));
    result.checks.automaticDataDirectoryCreation = result.dataRootExistsAfter && result.webViewDataDirExistsAfter;
    result.checks.noRuntimeExceptions = result.exceptions.length === 0;
    result.checks.noRendererConsoleErrors = result.console.every((item) => item.type !== 'error');
  } catch (error) {
    result.error = error instanceof Error ? error.stack : String(error);
    if (cdp) {
      result.console = cdp.console;
      result.exceptions = cdp.exceptions;
      result.logs = cdp.logs;
      result.cdpErrors = cdp.cdpErrors;
    }
    if (secondCdp) {
      result.console = result.console || [];
      result.exceptions = result.exceptions || [];
      result.logs = result.logs || [];
      result.cdpErrors = result.cdpErrors || [];
      result.console.push(...secondCdp.console);
      result.exceptions.push(...secondCdp.exceptions);
      result.logs.push(...secondCdp.logs);
      result.cdpErrors.push(...secondCdp.cdpErrors);
    }
    // The failure can happen after the first app exited. Cleanup must use the
    // CDP connection that still belongs to the running child, and it must never
    // wait forever on a closed page target.
    const cleanupCdp = [secondCdp, cdp].find((candidate) => candidate && candidate.isOpen());
    if (cleanupCdp && child && child.exitCode === null && child.signalCode === null) {
      try {
        result.forwardStartToasts = await Promise.race([
          cleanupCdp.evaluate('window.__srsAcceptanceForwardToasts || []'),
          sleep(5000).then(() => null),
        ]);
      } catch (diagnosticError) {
        result.forwardStartToastsError = String(diagnosticError);
      }
      try {
        const deleted = await Promise.race([
          cleanupCdp.evaluate(`window.__TAURI_INTERNALS__.invoke('credential_delete', { name: ${JSON.stringify(credentialName)} })`).then(() => true),
          sleep(10000).then(() => false),
        ]);
        result.credentialCleanupAttempted = deleted;
      } catch (cleanupError) {
        result.credentialCleanupAttempted = false;
        result.credentialCleanupError = String(cleanupError);
      }
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        const currentProcess = processInfo(child.pid);
        if (currentProcess.mainWindowHandle) closeWindow(currentProcess.mainWindowHandle);
        await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
      } catch { /* best effort */ }
      if (child.exitCode === null) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      }
    }
    result.exit ||= child && child.exitCode !== null ? { code: child.exitCode, signal: child.signalCode } : null;
  } finally {
    if (heldDeletionSocket) heldDeletionSocket.destroy();
    if (cdp) cdp.close();
    if (secondCdp) secondCdp.close();
    if (previousAutoStart) {
      try { restoreAutoStart(previousAutoStart); result.autoStartRestored = autoStartValue(); }
      catch (error) { result.autoStartRestoreError = String(error); }
    }
    if (fixture) {
      const targets = [credentialName,
        `srs-tauri-internal:hostkey:v1:${fixture.endpoint.host}:${fixture.endpoint.port}`];
      if (secondFixture) targets.push(`srs-tauri-internal:hostkey:v1:${secondFixture.endpoint.host}:${secondFixture.endpoint.port}`);
      if (thirdFixture) targets.push(`srs-tauri-internal:hostkey:v1:${thirdFixture.endpoint.host}:${thirdFixture.endpoint.port}`);
      // Each hop owns a host key pin at its own host:port; no jump pin may
      // outlive this run (the tamper stage in particular writes one).
      const fixtureJumps = (fixture.endpoint && fixture.endpoint.jumps) || [];
      for (const hop of fixtureJumps) targets.push(hostKeyTargetName(hop.host, hop.port));
      for (const profile of [result.connectionInteraction?.profile, result.keyFormInteraction?.profile]) {
        if (!profile || !profile.id) continue;
        for (const field of ['password', 'passphrase', 'privateKey']) targets.push(`srs-tauri:connection:${profile.id}:${field}`);
      }
      for (const id of result.newCoverage?.profileIds || []) {
        for (const field of ['password', 'passphrase', 'privateKey']) targets.push(`srs-tauri:connection:${id}:${field}`);
      }
      // Jump credentials are namespaced by hop identity; every profile created
      // by the ProxyJump stages gets the same sweep so a failed stage cannot
      // leave a hop secret behind.
      for (const id of jumpProfileIds) {
        for (const field of ['password', 'passphrase', 'privateKey']) targets.push(`srs-tauri:connection:${id}:${field}`);
        for (const hop of fixtureJumps) {
          for (const field of ['password', 'passphrase', 'privateKey']) {
            targets.push(jumpCredentialName(id, hop.host, hop.username, hop.port, field));
          }
        }
      }
      if (result.rsaLogin) {
        const rsaIds = new Set();
        if (result.rsaLogin.attempt?.profile?.id) rsaIds.add(result.rsaLogin.attempt.profile.id);
        for (const id of result.rsaLogin.cleanup?.leftoverIds || []) rsaIds.add(id);
        for (const id of rsaIds) {
          for (const field of ['password', 'passphrase', 'privateKey']) targets.push(`srs-tauri:connection:${id}:${field}`);
        }
      }
      result.credentialCleanup = [...new Set(targets)].map(deleteCredentialTarget);
      try { fixture.child.kill(); } catch { /* best effort */ }
      try { fs.rmSync(fixture.endpoint.root, { recursive: true, force: true }); } catch { /* best effort */ }
      // Jump roots live beside the target root, not under it.
      const jumpRootCleanup = [];
      for (const hop of fixtureJumps) {
        try { fs.rmSync(hop.root, { recursive: true, force: true }); } catch { /* best effort */ }
        jumpRootCleanup.push({ root: hop.root, removed: !fs.existsSync(hop.root) });
      }
      result.jumpRootCleanup = jumpRootCleanup;
    }
    if (secondFixture) {
      try { secondFixture.child.kill(); } catch { /* best effort */ }
      try { fs.rmSync(secondFixture.endpoint.root, { recursive: true, force: true }); } catch { /* best effort */ }
      // A second/third fixture also starts two hop servers; their roots sit
      // beside the target root, so each run must remove them as well.
      for (const hop of secondFixture.endpoint.jumps || []) {
        try { fs.rmSync(hop.root, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
    if (thirdFixture) {
      try { thirdFixture.child.kill(); } catch { /* best effort */ }
      try { fs.rmSync(thirdFixture.endpoint.root, { recursive: true, force: true }); } catch { /* best effort */ }
      for (const hop of thirdFixture.endpoint.jumps || []) {
        try { fs.rmSync(hop.root, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
    if (tempKeyDir) {
      try { fs.rmSync(tempKeyDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    if (tempUploadDir) {
      try { fs.rmSync(tempUploadDir, { recursive: true, force: true }); } catch { /* best effort */ }
      result.uploadSourceCleanup = { dir: tempUploadDir, removed: !fs.existsSync(tempUploadDir) };
    }
    if (jumpUploadDir) {
      try { fs.rmSync(jumpUploadDir, { recursive: true, force: true }); } catch { /* best effort */ }
      result.jumpUploadSourceCleanup = { dir: jumpUploadDir, removed: !fs.existsSync(jumpUploadDir) };
    }
    // The downloaded bytes are hashed into summary.json, so the temporary local
    // copies can go without losing evidence.
    try {
      if (fs.existsSync(downloadDir)) fs.rmSync(downloadDir, { recursive: true, force: true });
      result.downloadCleanup = { dir: downloadDir, removed: !fs.existsSync(downloadDir) };
    } catch (error) {
      result.downloadCleanup = { dir: downloadDir, removed: false, error: String(error) };
    }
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
      'localStartupEntry',
      'localStartupClosed',
      'localFilesRoundTrip',
      'bilingualThemeInteraction',
      'authAndHostKeyControls',
      'fileOperationsEnabled',
      'passwordConnectionUi',
      'sftpTreeEditSave',
      'sftpWriteReachedServer',
      'markdownMermaidSafePreview',
      'localForwardUiAndGroupBatch',
      'localForwardEcho',
      'liveForwardTraffic',
      'miniWindowRoundTrip',
      'privateKeyFormPersistsReference',
      'proxyJumpUiEditorRoundTrip',
      'proxyJumpChainConnectAndSftp',
      'proxyJumpExecThroughChain',
      'proxyJumpUploadReachesServer',
      'proxyJumpWrongPasswordRejected',
      'proxyJumpTooManyHopsRejected',
      'proxyJumpHostKeyPerHopRejected',
      'proxyJumpClearHopsConnectsDirect',
      'proxyJumpSecretsNotPersistedInConfig',
      'autoStartRegistryEnabled',
      'autoStartRegistryDisabled',
      'secretsNotPersistedInConfig',
      'cspBlocksInlineScript',
      'stableForFiveSeconds',
      'gracefulClose',
      'secondLaunchRealWindow',
      'settingsAndRecentPersist',
      'sessionRestartRecovery',
      'forwardDefinitionPersists',
      'deletionCleanup',
      'secondGracefulClose',
      'automaticDataDirectoryCreation',
      'noRuntimeExceptions',
      'noRendererConsoleErrors',
      'dataDirectoryCleaned',
      'customHomeDirInitialCwdAndTree',
      'homeDirTildeAndRelativeNavigation',
      'saveNoFailureToastOrCdpEvaluateErrors',
      'saveEditorMetadataUpdated',
      'saveServerContentCorrect',
      'restoreForwardsToggleEnabled',
      'remoteForwardUiAndEcho',
      'dynamicSocksUiProxy',
      'remoteForwardStopReleasesPort',
      'forwardExposureWarnings',
      'restoreForwardsAfterRestart',
      'restoreForwardsSwitchOffKeepsStopped',
      'persistentForwardTrafficBeforeClose',
      'configCompleteAfterSaveAndRestart',
      'sftpRealpathStatContractRoundTrip',
      'activeTunnelDeletedFromSessionStatus',
      'deletedForwardPortReleasedAndRebindable',
      'deletedConnectionConfigAndCredentialsRemovedNoOrphans',
      'rsaPrivateKeyUiLogin',
      'saveConflictDialogAndCancelPreservesRemote',
      'saveConflictOverwriteWritesUiContent',
      'autoPortViewShowsLivePortConfiguredZero',
      'autoPortConfiguredZeroSurvivesGroupSave',
      'autoPortConfiguredZeroAfterRestart',
      'sftpRead20MiBMaxBytes',
      'f1DirectoryTreeExpandAndDescend',
      'f2SaveConnectRebuildsSessionTarget',
      'f2PlainClickKeepsConnectedSession',
      'f3ServerCloseMarksDisconnectedAndDeactivates',
      'f3ReconnectRestoresConnected',
      'f4ClearSavedPassword',
      'f4InlineKeyClearedWhenPathSaved',
      'f5FileTitlesMatchCurrentLanguage',
      'f6ActiveDisconnectedClickRebuilds',
      'f7ReconnectBannerManualRetry',
      'f8FileTitleLocaleStrictAcrossSwitches',
      'directoryMaintenanceRoundTrip',
      'terminalTabsCreate',
      'terminalOwnsShortcuts',
      'terminalCtrlC',
      'terminalTabClose',
      'terminalTabLimit',
      'terminalHostIsolation',
      'terminalBackgroundRebuildIsolation',
      'terminalReconnectRestore',
      'terminalExitReopenPerTab',
      'terminalLargeOutput',
      'terminalResizePerTab',
      'terminalRejectPty',
      'terminalRejectClosesChannel',
      'terminalCancelOpening',
      'terminalZeroTabReconnect',
      'terminalReplacesCommandPage',
      'backendExecRetained',
      'uploadViaFileInput',
      'downloadWritesLocalFile',
      'symlinkRemoveKeepsTarget',
      'f9BrowseKeyFileResaveKeepsInlineKey',
      'f9ChangedKeyPathClearsInlineKey',
      'f10ManualReconnectSingleFlight',
      'f11DeleteClearsDisconnectedAndReapedSessions',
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
