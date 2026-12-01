'use strict';
// IPC bridge: thin handlers over RemoteManager/Store + dialogs, and pushes
// manager events to the renderer. All request handlers return {ok,data|error}
// so error codes survive Electron's serialization.
const { ipcMain, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSshConfig, buildImportProfiles } = require('../core/ssh-config');

// SRS_SSH_CONFIG is an explicit test/automation override; normal runs always
// read the user's own ~/.ssh/config.
function sshConfigPath() {
  return process.env.SRS_SSH_CONFIG || path.join(os.homedir(), '.ssh', 'config');
}

function readSshConfig() {
  const file = sshConfigPath();
  try {
    return { text: fs.readFileSync(file, 'utf8'), file, exists: true };
  } catch (e) {
    if (e.code === 'ENOENT') return { text: '', file, exists: false };
    throw e;
  }
}

function buildSshConfigProfiles() {
  const read = readSshConfig();
  const parsed = parseSshConfig(read.text);
  const built = buildImportProfiles(parsed, { homeDir: os.homedir() });
  return { ...read, ...built };
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const data = await fn(...args, event);
      return { ok: true, data: data === undefined ? null : data };
    } catch (e) {
      // Numeric detail survives serialization so the UI can interpolate it
      // into a localized message (file size limits, remote mtime, ...).
      const detail = {};
      for (const k of ['size', 'maxBytes', 'remoteMtime']) {
        if (e[k] !== undefined) detail[k] = e[k];
      }
      return { ok: false, error: { message: e.friendly || e.message || String(e), code: e.code || null, ...detail } };
    }
  });
}

function registerIpc({ manager, store, getWindow, rebuildMenu }) {
  const send = (channel, payload) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  // ---- manager events -> renderer ----
  manager.on('state', (p) => send('event:state', p));
  manager.on('session-error', (p) => send('event:session-error', p));
  manager.on('close', (p) => send('event:close', p));
  manager.on('ready', (p) => send('event:ready', p));
  manager.on('reconnect', (p) => send('event:reconnect', p));
  manager.on('hostkey-new', (p) => send('event:hostkey-new', p));
  manager.on('hostkey-mismatch', (p) => send('event:hostkey-mismatch', p));
  manager.on('forward-added', (p) => send('event:forward-added', p));
  manager.on('forward-removed', (p) => send('event:forward-removed', p));
  // Errors are flattened at the serialization boundary: EventEmitter payloads
  // cross webContents.send as structured clones that drop Error properties.
  const errPayload = (e) => ({
    message: (e && (e.friendly || e.message)) || String(e || ''),
    code: (e && e.code) || null,
  });
  manager.on('forward-error', (p) => send('event:forward-error', { id: p.id, error: errPayload(p.error) }));
  manager.on('forward-health', (p) => send('event:forward-health', p));
  manager.on('forward-changed', (p) => send('event:forward-changed', p));

  // ---- connections ----
  handle('connections:list', () => manager.listConnections());
  handle('connections:save', (conn) => manager.saveConnection(conn));
  handle('connections:delete', (id) => manager.deleteConnection(id));
  handle('connections:setRestoreForwards', (id, enabled) => manager.setRestoreForwards(id, enabled));

  // ---- ~/.ssh/config import ----
  handle('sshconfig:preview', () => {
    const { file, exists, hosts, warnings } = buildSshConfigProfiles();
    return {
      path: file,
      exists,
      warnings,
      hosts: hosts.map((h) => ({
        name: h.name,
        host: h.host,
        port: h.port,
        username: h.username,
        authType: h.authType,
        hasKey: !!h.privateKeyPath,
        jump: (h.jump || []).map((j) => ({ host: j.host, port: j.port, username: j.username })),
        forwards: (h.forwards || []).length,
      })),
    };
  });
  handle('sshconfig:import', (names) => {
    if (!Array.isArray(names) || !names.length) return [];
    const { hosts } = buildSshConfigProfiles();
    const wanted = new Set(names.map(String));
    const picked = hosts.filter((h) => wanted.has(h.name));
    return manager.importConnections(picked);
  });

  // ---- sessions ----
  handle('session:connect', (configOrId) => manager.connect(configOrId));
  handle('session:disconnect', (id) => manager.disconnect(id));
  handle('session:reconnect', (id) => manager.reconnectNow(id));
  handle('session:status', () => manager.status());

  // ---- filesystem ----
  handle('fs:home', (id) => manager.home(id));
  handle('fs:realpath', (id, p) => manager.realpath(id, p));
  handle('fs:list', (id, p) => manager.list(id, p));
  handle('fs:stat', (id, p) => manager.stat(id, p));
  handle('fs:read', (id, p, opts) => manager.readFile(id, p, opts));
  handle('fs:write', (id, p, content, opts) => manager.writeFile(id, p, content, opts));
  handle('fs:mkdir', (id, p, opts) => manager.mkdir(id, p, opts));
  handle('fs:rename', (id, oldP, newP) => manager.rename(id, oldP, newP));
  handle('fs:remove', (id, p, opts) => manager.remove(id, p, opts));
  handle('fs:upload', (id, local, remote) => manager.upload(id, local, remote));
  handle('fs:download', (id, remote, local) => manager.download(id, remote, local));
  handle('exec', (id, cmd, opts) => manager.exec(id, cmd, opts));

  // ---- forwarding ----
  handle('forward:add', (id, def) => manager.addForward(id, def));
  handle('forward:stop', (id, fid) => manager.stopForward(id, fid));
  handle('forward:restart', (id, fid) => manager.restartForward(id, fid));
  handle('forward:remove', (id, fid) => manager.removeForward(id, fid));
  handle('forward:list', (id) => manager.listForwards(id));
  handle('forward:checkHealth', (id) => manager.checkForwardHealth(id));
  handle('forward:setGroup', (id, fid, group) => manager.setForwardGroup(id, fid, group));
  handle('forward:batch', (id, input) => manager.batchForwards(id, input));

  // ---- settings ----
  handle('settings:get', (key, def) => store.getSetting(key, def));
  handle('settings:set', (key, val) => store.setSetting(key, val));

  // ---- dialogs ----
  handle('dialog:openFile', async (opts = {}) => {
    const win = getWindow();
    const res = await dialog.showOpenDialog(win, {
      title: opts.title || '选择文件',
      properties: ['openFile'],
      filters: opts.filters || [],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('dialog:openDirectory', async (opts = {}) => {
    const win = getWindow();
    const res = await dialog.showOpenDialog(win, {
      title: opts.title || '选择目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('dialog:saveFile', async (opts = {}) => {
    const win = getWindow();
    const res = await dialog.showSaveDialog(win, {
      title: opts.title || '保存文件',
      defaultPath: opts.defaultName || 'download',
      filters: opts.filters || [],
    });
    return res.canceled ? null : res.filePath;
  });

  // ---- window / mini mode ----
  // Mini mode shrinks the same window into a compact always-on-top tunnel
  // monitor; full mode restores the previous bounds. State survives renderer
  // reloads because it lives on the BrowserWindow, not in the page.
  handle('window:setMini', (mini, pinned = true) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return { mini: false, pinned: true };
    const { screen } = require('electron');
    if (mini) {
      if (!win._mini) {
        win._fullBounds = win.getBounds();
        win._mini = true;
      }
      win._miniPinned = pinned !== false;
      const b = win.getBounds();
      const area = screen.getDisplayMatching(b).workArea;
      const w = 380, h = 560;
      const x = Math.min(Math.max(b.x, area.x), Math.max(area.x, area.x + area.width - w));
      const y = Math.min(Math.max(b.y, area.y), Math.max(area.y, area.y + area.height - h));
      win.setMinimumSize(320, 420);
      win.setBounds({ x, y, width: w, height: h });
      win.setAlwaysOnTop(win._miniPinned);
      win.setMenuBarVisibility(false);
    } else {
      win._mini = false;
      win.setAlwaysOnTop(false);
      win.setMenuBarVisibility(true);
      win.setMinimumSize(960, 600);
      if (win._fullBounds) win.setBounds(win._fullBounds);
    }
    return { mini: !!win._mini, pinned: win._miniPinned !== false };
  });
  handle('window:state', () => {
    const win = getWindow();
    return { mini: !!(win && win._mini), pinned: win ? win._miniPinned !== false : true };
  });

  // ---- app info ----
  handle('app:info', async () => {
    const { encryptionAvailable } = require('./safe-storage');
    return {
      version: require('electron').app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      encryptionAvailable: await encryptionAvailable(),
    };
  });
  handle('app:rebuildMenu', () => {
    if (typeof rebuildMenu === 'function') rebuildMenu();
    return null;
  });
}

module.exports = { registerIpc };
