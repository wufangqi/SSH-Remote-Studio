'use strict';
// Tauri compatibility layer for the shared Electron renderer. Only capabilities
// implemented by B1/B4/B5 are exposed; pending B2/B3 operations fail explicitly.
(() => {
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const fail = (message) => { throw new Error(JSON.stringify({ __srs: 1, code: 'unsupported', message })); };
  const encodeText = (text) => {
    const bytes = new TextEncoder().encode(String(text || ''));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  const mapEntries = (entries) => entries.map((entry) => ({
    name: entry.name,
    path: entry.path,
    type: entry.isDir ? 'dir' : 'file',
    size: entry.len,
  }));
  const unsupported = (feature) => async () => fail(`${feature} is not available until its migration batch is complete`);
  // The backend serializes ConnectionProfile as camelCase, but the shared
  // renderer's connection editor reads snake_case credential flags to show the
  // "saved" placeholders and the clear-credential rows. Normalize here and keep
  // every other field untouched.
  const normalizeProfile = (profile) => ({
    ...profile,
    has_password: !!profile.hasPassword,
    has_private_key: !!profile.hasPrivateKey,
    has_passphrase: !!profile.hasPassphrase,
  });
  // invoke() rejects with the serialized AppError ({ code, message }); the
  // envelope form is tolerated in case a wrapper stringifies it.
  const errorCode = (error) => {
    if (error && typeof error.code === 'string') return error.code;
    const raw = error && error.message != null ? String(error.message) : '';
    if (raw.startsWith('{"__srs":1,')) {
      try { return JSON.parse(raw).code || null; } catch { return null; }
    }
    return null;
  };

  async function readFile(id, path, options = {}) {
    const result = await invoke('sftp_read', { connectionId: id, path, maxBytes: options.maxBytes });
    const metadata = { size: result.bytes, mtime: result.mtime, mode: result.mode };
    if (options.encoding === 'base64') {
      return { ...metadata, content: result.base64, encoding: 'base64', binary: false };
    }
    const bytes = Uint8Array.from(atob(result.base64), (character) => character.charCodeAt(0));
    if (bytes.includes(0)) return { ...metadata, binary: true };
    try {
      return { ...metadata, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), binary: false };
    } catch {
      return { ...metadata, binary: true };
    }
  }

  const mapStat = (metadata) => ({
    type: metadata.isDir ? 'dir' : 'file',
    size: metadata.size,
    mtime: metadata.mtime,
    mode: metadata.mode,
  });
  async function statFile(id, path) {
    return mapStat(await invoke('sftp_stat', { connectionId: id, path }));
  }

  async function listForwards(id) {
    const forwards = await invoke('forwards_list', { id });
    return forwards.map((forward) => forward.status === 'unsupported'
      ? { ...forward, error: 'This forward requires the B3 migration batch' }
      : forward);
  }

  // A running auto-port forward reports the real listener port in bindPort and
  // the persisted value in configuredBindPort. Saving the listed objects back
  // must keep the configured value (usually 0) instead of pinning the random
  // port that happened to be allocated.
  const normalizeForwardForSave = (forward) => {
    const { configuredBindPort, ...rest } = forward;
    return {
      ...rest,
      bindPort: Number.isInteger(configuredBindPort) ? configuredBindPort : forward.bindPort,
    };
  };

  async function saveForwards(id, forwards) {
    return invoke('forwards_save', { id, forwards: forwards.map(normalizeForwardForSave) });
  }

  async function startForward(id, forward) {
    if (forward.type !== 'local' || !['127.0.0.1', 'localhost', '::1'].includes(forward.bindHost)) {
      fail('Remote, dynamic and non-loopback forwards are not available until B3 is complete');
    }
    // tunnel_start validates the runtime parameters against the saved
    // definition, which stores 0 for an auto-port forward. A listed row reports
    // the live port in bindPort, so always prefer the configured value.
    const localPort = Number.isInteger(forward.configuredBindPort) ? forward.configuredBindPort : forward.bindPort;
    return invoke('tunnel_start', {
      connectionId: id,
      localPort,
      remoteHost: forward.destHost,
      remotePort: forward.destPort,
      forwardId: forward.id,
    });
  }

  const api = {
    connections: {
      list: async () => (await invoke('connections_list')).map(normalizeProfile),
      save: (input) => {
        const normalized = { ...input, homeDir: input.homeDir || '' };
        if (normalized.password === null) { normalized.clearPassword = true; delete normalized.password; }
        if (normalized.passphrase === null) { normalized.clearPassphrase = true; delete normalized.passphrase; }
        if (normalized.privateKey === null) { normalized.clearPrivateKey = true; delete normalized.privateKey; }
        return invoke('connection_save', { input: normalized });
      },
      delete: (id) => invoke('connection_delete', { id }),
      setRestoreForwards: (id, enabled) => invoke('connection_set_restore_forwards', { id, enabled }),
    },
    sshconfig: {
      preview: () => invoke('ssh_config_preview'),
      import: (names) => invoke('ssh_config_import', { names }),
    },
    session: {
      connect: (configOrId) => invoke('session_connect', {
        request: typeof configOrId === 'string' ? { connectionId: configOrId } : configOrId,
      }),
      disconnect: (id) => invoke('ssh_disconnect', { connectionId: id }),
      // A reconnect must authenticate again: a live handle would otherwise
      // short-circuit session_connect and keep stale host/credentials.
      reconnect: async (id) => {
        try { await invoke('ssh_disconnect', { connectionId: id }); }
        catch (error) { if (errorCode(error) !== 'not_found') throw error; }
        return api.session.connect(id);
      },
      status: () => invoke('session_status'),
    },
    fs: {
      home: (id) => invoke('sftp_realpath', { connectionId: id, path: '.' }),
      realpath: (id, path) => invoke('sftp_realpath', { connectionId: id, path }),
      list: async (id, path) => ({ entries: mapEntries(await invoke('sftp_list', { connectionId: id, path })) }),
      stat: statFile,
      read: readFile,
      write: (id, path, content, options = {}) => invoke('sftp_write', {
        connectionId: id,
        path,
        base64: encodeText(content),
        // Undefined (or omitted) keeps the unconditional overwrite path; a
        // millisecond mtime turns stale saves into ECONFLICT.
        expectedMtime: options.expectedMtime ?? null,
      }),
      mkdir: unsupported('Directory creation'),
      rename: unsupported('Rename'),
      remove: unsupported('Delete'),
      upload: unsupported('Upload'),
      download: unsupported('Download'),
    },
    exec: unsupported('Remote command execution'),
    forward: {
      list: listForwards,
      add: async (id, definition) => {
        const forwards = await listForwards(id);
        const withId = { ...definition, id: definition.id || `fwd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
        await saveForwards(id, [...forwards, withId]);
        await startForward(id, withId);
        return (await listForwards(id)).find((forward) => forward.id === withId.id);
      },
      stop: (id, fid) => invoke('tunnel_stop', { tunnelId: fid }),
      restart: async (id, fid) => {
        const forwards = await listForwards(id);
        const forward = forwards.find((candidate) => candidate.id === fid);
        if (!forward) throw new Error('Forward not found');
        await startForward(id, forward);
        return (await listForwards(id)).find((candidate) => candidate.id === fid);
      },
      remove: async (id, fid) => {
        try { await invoke('tunnel_stop', { tunnelId: fid }); } catch { /* already stopped */ }
        const forwards = await listForwards(id);
        await saveForwards(id, forwards.filter((forward) => forward.id !== fid));
      },
      checkHealth: async (id) => (await listForwards(id)).find((forward) => forward.status === 'active') || null,
      setGroup: async (id, fid, group) => {
        const forwards = await listForwards(id);
        await saveForwards(id, forwards.map((forward) => forward.id === fid ? { ...forward, group } : forward));
        return (await listForwards(id)).find((forward) => forward.id === fid);
      },
      batch: async (id, input) => {
        let succeeded = 0;
        const failed = [];
        let forwards = await listForwards(id);
        const targets = input.ids ? forwards.filter((forward) => input.ids.includes(forward.id))
          : forwards.filter((forward) => input.group === '__ungrouped__' ? !forward.group : forward.group === input.group);
        for (const forward of targets) {
          try {
            if (input.action === 'start') await startForward(id, forward);
            else await invoke('tunnel_stop', { tunnelId: forward.id });
            succeeded++;
          } catch (error) { failed.push({ id: forward.id, error: error.message }); }
        }
        forwards = await listForwards(id);
        return { forwards, succeeded, failed };
      },
    },
    settings: {
      get: (key, fallback) => invoke('settings_get', {
        key: key === 'ui.theme' ? 'theme' : key === 'ui.lang' ? 'language' : key,
        default: fallback ?? null,
      }),
      set: (key, value) => invoke('settings_set', {
        key: key === 'ui.theme' ? 'theme' : key === 'ui.lang' ? 'language' : key,
        value,
      }),
    },
    dialog: {
      openFile: unsupported('File picker upload'),
      openDirectory: unsupported('Directory picker'),
      saveFile: unsupported('File picker download'),
    },
    app: {
      info: async () => ({ ...(await invoke('app_info')), encryptionAvailable: true }),
      rebuildMenu: async () => {},
    },
    window: {
      setMini: (mini, pinned) => invoke('window_set_mini', { mini, pinned }),
      state: () => invoke('window_state'),
    },
    on: () => () => {},
  };
  window.api = Object.freeze(api);
})();
