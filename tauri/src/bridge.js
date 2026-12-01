'use strict';
// Tauri compatibility layer for the shared Electron renderer. Only
// capabilities implemented by the backend are exposed; pending B3 forwarding
// fails explicitly. Uploads read the picked <input type=file> Files in the
// renderer and stream 1 MiB chunks; downloads land in the backend download
// directory instead of a save dialog.
(() => {
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const fail = (message) => { throw new Error(JSON.stringify({ __srs: 1, code: 'unsupported', message })); };
  // Coded error with the same envelope App.errFrom() unwraps; details become
  // interpolation params (size/maxBytes) for localized messages.
  const coded = (code, message, details = {}) => new Error(JSON.stringify({ __srs: 1, code, message, ...details }));
  const UPLOAD_CHUNK_BYTES = 1024 * 1024;
  const MAX_TRANSFER_BYTES = 512 * 1024 * 1024;
  const encodeBytes = (bytes) => {
    let binary = '';
    // String.fromCharCode.apply() over a whole 1 MiB chunk overflows the call
    // stack, so feed it in small windows.
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  };
  const encodeText = (text) => encodeBytes(new TextEncoder().encode(String(text || '')));
  const mapEntries = (entries) => entries.map((entry) => ({
    name: entry.name,
    path: entry.path,
    // The backend lists with lstat semantics, so a link is its own type and the
    // renderer never treats it as the directory it points at.
    type: entry.isSymlink ? 'symlink' : entry.isDir ? 'dir' : 'file',
    size: entry.len,
  }));
  const baseName = (value) => String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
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

  // Chunked upload driven by a File from the renderer's <input type=file>.
  // The backend stages into a sibling `.part` file and renames on finish, so a
  // failure (or an explicit abort) never truncates the existing destination.
  async function uploadFile(id, remotePath, file, options = {}) {
    if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) {
      throw coded('EINVAL', 'Upload requires a local file with a numeric size');
    }
    if (file.size > MAX_TRANSFER_BYTES) {
      throw coded('ETOOLARGE', `File is ${file.size} bytes; the upload limit is ${MAX_TRANSFER_BYTES} bytes`, {
        size: file.size,
        maxBytes: MAX_TRANSFER_BYTES,
      });
    }
    const { uploadId } = await invoke('sftp_upload_begin', {
      connectionId: id,
      path: remotePath,
      size: file.size,
      overwrite: !!options.overwrite,
    });
    const report = typeof options.onProgress === 'function' ? options.onProgress : null;
    try {
      let sent = 0;
      while (sent < file.size) {
        const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
        const buffer = await file.slice(sent, end).arrayBuffer();
        await invoke('sftp_upload_chunk', {
          connectionId: id,
          uploadId,
          base64: encodeBytes(new Uint8Array(buffer)),
        });
        sent = end;
        if (report) report(sent, file.size);
      }
      return await invoke('sftp_upload_finish', { connectionId: id, uploadId });
    } catch (error) {
      // Abort is idempotent on the backend, so a lost race with finish only
      // costs an extra no-op call while the original failure stays reported.
      try { await invoke('sftp_upload_abort', { connectionId: id, uploadId }); } catch { /* best-effort cleanup */ }
      throw error;
    }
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
        mode: options.mode ?? null,
      }),
      mkdir: (id, path, options = {}) => invoke('sftp_mkdir', {
        connectionId: id,
        path,
        recursive: !!options.recursive,
      }),
      rename: (id, oldPath, newPath, options = {}) => invoke('sftp_rename', {
        connectionId: id,
        oldPath,
        newPath,
        overwrite: !!options.overwrite,
      }),
      remove: (id, path, options = {}) => invoke('sftp_remove', {
        connectionId: id,
        path,
        recursive: !!options.recursive,
      }),
      // Chunked upload primitives. The renderer reads the picked File and
      // sends 1 MiB base64 chunks; upload() is the wired entry point used by
      // the file toolbar.
      uploadBegin: (id, path, size, overwrite = false) => invoke('sftp_upload_begin', {
        connectionId: id,
        path,
        size,
        overwrite,
      }),
      uploadChunk: (id, uploadId, base64) => invoke('sftp_upload_chunk', {
        connectionId: id,
        uploadId,
        base64,
      }),
      uploadFinish: (id, uploadId) => invoke('sftp_upload_finish', { connectionId: id, uploadId }),
      uploadAbort: (id, uploadId) => invoke('sftp_upload_abort', { connectionId: id, uploadId }),
      upload: uploadFile,
      // Downloads never cross IPC: the backend streams the remote file into
      // the download directory and returns only its path. The caller confirms
      // an overwrite itself, so EEXIST surfaces as a retryable error.
      downloadDir: () => invoke('local_download_dir'),
      download: async (id, remotePath, options = {}) => {
        const dir = await invoke('local_download_dir');
        const result = await invoke('sftp_download', {
          connectionId: id,
          remotePath,
          fileName: options.fileName || baseName(remotePath),
          overwrite: !!options.overwrite,
        });
        return { localPath: result.localPath, size: result.size, dir: dir.dir };
      },
    },
    exec: (id, command, opts = {}) => invoke('exec', { connectionId: id, command, timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes }),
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
