'use strict';
// Tauri compatibility layer for the shared renderer. Local (-L),
// remote (-R) and dynamic SOCKS (-D) forwards, exec and SFTP are served by the
// backend. Uploads read the picked <input type=file> Files in the renderer and
// stream 1 MiB chunks; downloads land in the backend download directory instead
// of a save dialog.
(() => {
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const fail = (message) => { throw new Error(JSON.stringify({ __srs: 1, code: 'unsupported', message })); };
  // Coded error with the same envelope App.errFrom() unwraps; details become
  // interpolation params (size/maxBytes) for localized messages.
  const coded = (code, message, details = {}) => new Error(JSON.stringify({ __srs: 1, code, message, ...details }));
  const UPLOAD_CHUNK_BYTES = 1024 * 1024;
  const isLocal = (id) => id === 'local';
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
  // Base64 -> bytes. `Uint8Array.from(atob(s), mapper)` invokes a JS callback
  // per byte, which costs ~1s for a 7 MB file in WebView2; the native path or
  // a plain assignment loop is an order of magnitude faster.
  const decodeBase64 = (text) => {
    const raw = String(text || '');
    if (typeof Uint8Array.fromBase64 === 'function') {
      try { return Uint8Array.fromBase64(raw); } catch { /* fall through */ }
    }
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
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
  // every other field untouched. Jump hops carry the same flags per hop.
  const normalizeHop = (hop) => ({
    ...hop,
    has_password: !!hop.hasPassword,
    has_private_key: !!hop.hasPrivateKey,
    has_passphrase: !!hop.hasPassphrase,
  });
  const normalizeProfile = (profile) => ({
    ...profile,
    has_password: !!profile.hasPassword,
    has_private_key: !!profile.hasPrivateKey,
    has_passphrase: !!profile.hasPassphrase,
    jump: Array.isArray(profile.jump) ? profile.jump.map(normalizeHop) : [],
  });
  // A null secret field is the renderer's "remove the stored credential"
  // sentinel; the backend expects the matching clear_* flag instead. Hops use
  // the same convention and keep camelCase metadata as-is.
  const normalizeHopInput = (hop) => {
    const normalized = { ...hop };
    if (normalized.password === null) { normalized.clearPassword = true; delete normalized.password; }
    if (normalized.passphrase === null) { normalized.clearPassphrase = true; delete normalized.passphrase; }
    if (normalized.privateKey === null) { normalized.clearPrivateKey = true; delete normalized.privateKey; }
    return normalized;
  };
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
    const result = isLocal(id)
      ? await invoke('local_fs_read', { path, maxBytes: options.maxBytes, truncate: options.truncate })
      : await invoke('sftp_read', {
        connectionId: id,
        path,
        maxBytes: options.maxBytes,
        truncate: options.truncate,
      });
    // The backend snapshots the full size before the bounded read. Older
    // backends only return bytes, so every totalSize consumer must fall back.
    const totalSize = result.totalSize ?? result.total_size ?? result.bytes;
    const metadata = {
      size: totalSize,
      totalSize,
      bytes: result.bytes,
      truncated: result.truncated === true,
      mtime: result.mtime,
      mode: result.mode,
    };
    if (options.encoding === 'base64') {
      return {
        ...metadata,
        content: result.base64,
        encoding: 'base64',
        binary: false,
        bom: false,
        truncatedChar: false,
      };
    }
    const bytes = decodeBase64(result.base64);
    if (bytes.includes(0)) return { ...metadata, binary: true };
    const bom = bytes.length >= 3
      && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    try {
      return {
        ...metadata,
        content: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        binary: false,
        bom,
        truncatedChar: false,
      };
    } catch {
      // A bounded read can cut a multi-byte UTF-8 character in half. Only then
      // retry without the 1-3 trailing bytes; arbitrary corruption stays binary.
      if (result.truncated === true) {
        for (let cut = 1; cut <= 3 && cut < bytes.length; cut += 1) {
          try {
            return {
              ...metadata,
              content: new TextDecoder('utf-8', { fatal: true })
                .decode(bytes.subarray(0, bytes.length - cut)),
              binary: false,
              bom,
              truncatedChar: true,
            };
          } catch { /* try a shorter tail */ }
        }
      }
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
    return mapStat(isLocal(id)
      ? await invoke('local_fs_stat', { path })
      : await invoke('sftp_stat', { connectionId: id, path }));
  }

  async function listForwards(id) {
    // Every forward kind is implemented: the backend owns the local/remote/
    // dynamic flow and reports status, counters and the last error per row.
    return invoke('forwards_list', { id });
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
    const local = isLocal(id);
    const { uploadId } = local
      ? await invoke('local_fs_upload_begin', {
        path: remotePath,
        size: file.size,
        overwrite: !!options.overwrite,
      })
      : await invoke('sftp_upload_begin', {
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
        const chunk = encodeBytes(new Uint8Array(buffer));
        await (local
          ? invoke('local_fs_upload_chunk', { uploadId, base64: chunk })
          : invoke('sftp_upload_chunk', { connectionId: id, uploadId, base64: chunk }));
        sent = end;
        if (report) report(sent, file.size);
      }
      return local
        ? await invoke('local_fs_upload_finish', { uploadId })
        : await invoke('sftp_upload_finish', { connectionId: id, uploadId });
    } catch (error) {
      // Abort is idempotent on the backend, so a lost race with finish only
      // costs an extra no-op call while the original failure stays reported.
      try {
        if (local) await invoke('local_fs_upload_abort', { uploadId });
        else await invoke('sftp_upload_abort', { connectionId: id, uploadId });
      } catch { /* best-effort cleanup */ }
      throw error;
    }
  }

  // Local `<input type=file>` staging for the transfer station. The backend
  // owns the staging file and quota; this helper only slices the File into
  // 1 MiB base64 chunks and reports bytes received.
  async function stageLocalFile(file, options = {}) {
    if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) {
      throw coded('EINVAL', 'Staging requires a local file with a numeric size');
    }
    if (file.size > MAX_TRANSFER_BYTES) {
      throw coded('ETOOLARGE', `File is ${file.size} bytes; the staging limit is ${MAX_TRANSFER_BYTES} bytes`, {
        size: file.size,
        maxBytes: MAX_TRANSFER_BYTES,
      });
    }
    const { stagingId } = await invoke('transfer_stage_local_begin', {
      name: file.name,
      size: file.size,
    });
    const report = typeof options.onProgress === 'function' ? options.onProgress : null;
    try {
      let sent = 0;
      while (sent < file.size) {
        const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
        const buffer = await file.slice(sent, end).arrayBuffer();
        const chunk = encodeBytes(new Uint8Array(buffer));
        await invoke('transfer_stage_local_chunk', { stagingId, base64: chunk });
        sent = end;
        if (report) report(sent, file.size);
      }
      return await invoke('transfer_stage_local_finish', { stagingId });
    } catch (error) {
      try { await invoke('transfer_stage_local_abort', { stagingId }); } catch { /* best-effort */ }
      throw error;
    }
  }

  // Tauri event bridge. The frontend event API registers a callback and then
  // asks the event plugin to route raw events to it. Existing renderer calls
  // consume `event.payload`, so the adapter unwraps that envelope while leaving
  // a payload-less event as-is.
  function listenEvent(event, handler) {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.transformCallback !== 'function') return () => {};
    let cancelled = false;
    let eventId = null;
    let callbackId = null;
    try {
      callbackId = internals.transformCallback((raw) => {
        const payload = raw && typeof raw === 'object'
          && Object.prototype.hasOwnProperty.call(raw, 'payload') ? raw.payload : raw;
        try {
          handler(payload);
        } catch (error) {
          // A throwing listener must not poison the event plugin callback.
          setTimeout(() => { throw error; }, 0);
        }
      });
    } catch {
      return () => {};
    }
    invoke('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: callbackId,
    }).then((id) => {
      if (cancelled) {
        try { internals.unregisterCallback(callbackId); } catch { /* ignore */ }
        invoke('plugin:event|unlisten', { event, eventId: id }).catch(() => {});
        return;
      }
      eventId = id;
    }).catch(() => {
      try { internals.unregisterCallback(callbackId); } catch { /* ignore */ }
    });
    return () => {
      cancelled = true;
      if (eventId === null) return;
      try {
        const plugin = window.__TAURI_EVENT_PLUGIN_INTERNALS__;
        if (plugin && typeof plugin.unregisterListener === 'function') {
          plugin.unregisterListener(event, eventId);
        }
      } catch { /* ignore */ }
      invoke('plugin:event|unlisten', { event, eventId }).catch(() => {});
      eventId = null;
    };
  }

  // Start one saved definition. forward_start is the single entry point for
  // local (-L), remote (-R) and dynamic (-D): it validates against the saved
  // definition (so an auto-port row keeps its configured 0) and returns the
  // live view.
  async function startForward(id, forward) {
    return invoke('forward_start', { connectionId: id, forwardId: forward.id });
  }

  // Minimal counterpart of the official Tauri `Channel`. `withGlobalTauri` is
  // disabled, but every Tauri 2 webview exposes transformCallback /
  // unregisterCallback on __TAURI_INTERNALS__, and an object carrying
  // __TAURI_TO_IPC_KEY__ serializes to the `__CHANNEL__:<id>` argument the
  // backend expects. `index` keeps Rust sends ordered even when the webview
  // delivers callbacks out of order; `end` unregisters the callback.
  const SERIALIZE_TO_IPC_KEY = '__TAURI_TO_IPC_KEY__';
  class IpcChannel {
    constructor(onmessage) {
      this._onmessage = typeof onmessage === 'function' ? onmessage : () => {};
      this._next = 0;
      this._pending = [];
      this._endIndex = undefined;
      this._cleaned = false;
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.transformCallback !== 'function') {
        throw coded('internal', 'Tauri channel support is unavailable');
      }
      this.id = internals.transformCallback((raw) => this.receive(raw));
    }

    [SERIALIZE_TO_IPC_KEY]() {
      return `__CHANNEL__:${this.id}`;
    }

    // Also covers JSON.stringify without the IPC replacer (tests, tooling).
    toJSON() {
      return this[SERIALIZE_TO_IPC_KEY]();
    }

    receive(raw) {
      if (!raw || typeof raw !== 'object') return;
      const index = raw.index;
      if (raw.end) {
        if (index === this._next) this.cleanup();
        else this._endIndex = index;
        return;
      }
      if (index === this._next) {
        this.deliver(raw.message);
        this._next += 1;
        while (this._pending[this._next] !== undefined) {
          const message = this._pending[this._next];
          delete this._pending[this._next];
          this.deliver(message);
          this._next += 1;
        }
        if (this._next === this._endIndex) this.cleanup();
      } else {
        this._pending[index] = raw.message;
      }
    }

    deliver(message) {
      try {
        this._onmessage(message);
      } catch (error) {
        // A throwing listener must not stall the channel index.
        setTimeout(() => { throw error; }, 0);
      }
    }

    cleanup() {
      if (this._cleaned) return;
      this._cleaned = true;
      try { window.__TAURI_INTERNALS__.unregisterCallback(this.id); } catch { /* already gone */ }
    }
  }

  // PTY-backed terminals (up to 8 per connection). Rust sends raw bytes through
  // `onData` (InvokeResponseBody::Raw -> ArrayBuffer) and lifecycle events
  // through `onControl`; the renderer must keep the returned channels alive
  // for the lifetime of the terminal.
  const openTerminal = (id, cols, rows, handlers = {}) => {
    const onData = new IpcChannel(handlers.onData);
    const onControl = new IpcChannel(handlers.onControl);
    return invoke('terminal_open', { connectionId: id, cols, rows, onData, onControl })
      .then(
        (result) => ({ ...result, onData, onControl }),
        (error) => {
          // A rejected open never reaches the backend registry: release both
          // callbacks instead of leaking them until the next reload.
          onData.cleanup();
          onControl.cleanup();
          throw error;
        },
      );
  };

  // Local PTY: the backend chooses the shell/cwd; the renderer only supplies
  // dimensions and the same two channels as an SSH terminal.
  const openLocalTerminal = (cols, rows, handlers = {}) => {
    const onData = new IpcChannel(handlers.onData);
    const onControl = new IpcChannel(handlers.onControl);
    return invoke('local_terminal_open', { cols, rows, onData, onControl })
      .then(
        (result) => ({ ...result, onData, onControl }),
        (error) => {
          onData.cleanup();
          onControl.cleanup();
          throw error;
        },
      );
  };

  // Normalize a failed batch item to the same { code, message } envelope the
  // commands reject with, so the renderer can localize every entry uniformly.
  const failure = (id, error) => ({
    id,
    error: { code: errorCode(error) || 'internal', message: error && error.message ? error.message : String(error) },
  });

  const api = {
    connections: {
      list: async () => (await invoke('connections_list')).map(normalizeProfile),
      save: (input) => {
        const normalized = { ...input, homeDir: input.homeDir || '' };
        if (normalized.password === null) { normalized.clearPassword = true; delete normalized.password; }
        if (normalized.passphrase === null) { normalized.clearPassphrase = true; delete normalized.passphrase; }
        if (normalized.privateKey === null) { normalized.clearPrivateKey = true; delete normalized.privateKey; }
        if (Array.isArray(normalized.jump)) normalized.jump = normalized.jump.map(normalizeHopInput);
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
      home: (id) => (isLocal(id)
        ? invoke('local_fs_home')
        : invoke('sftp_realpath', { connectionId: id, path: '.' })),
      realpath: (id, path) => (isLocal(id)
        ? invoke('local_fs_realpath', { path })
        : invoke('sftp_realpath', { connectionId: id, path })),
      list: async (id, path) => ({
        entries: mapEntries(isLocal(id)
          ? await invoke('local_fs_list', { path })
          : await invoke('sftp_list', { connectionId: id, path })),
      }),
      stat: statFile,
      read: readFile,
      write: (id, path, content, options = {}) => {
        const args = {
          path,
          base64: encodeText(content),
          // Undefined (or omitted) keeps the unconditional overwrite path; a
          // millisecond mtime turns stale saves into ECONFLICT.
          expectedMtime: options.expectedMtime ?? null,
          mode: options.mode ?? null,
        };
        return isLocal(id)
          ? invoke('local_fs_write', args)
          : invoke('sftp_write', { connectionId: id, ...args });
      },
      mkdir: (id, path, options = {}) => (isLocal(id)
        ? invoke('local_fs_mkdir', { path, recursive: !!options.recursive })
        : invoke('sftp_mkdir', { connectionId: id, path, recursive: !!options.recursive })),
      rename: (id, oldPath, newPath, options = {}) => (isLocal(id)
        ? invoke('local_fs_rename', { oldPath, newPath, overwrite: !!options.overwrite })
        : invoke('sftp_rename', { connectionId: id, oldPath, newPath, overwrite: !!options.overwrite })),
      remove: (id, path, options = {}) => (isLocal(id)
        ? invoke('local_fs_remove', { path, recursive: !!options.recursive })
        : invoke('sftp_remove', { connectionId: id, path, recursive: !!options.recursive })),
      // Chunked upload primitives. The renderer reads the picked File and
      // sends 1 MiB base64 chunks; upload() is the wired entry point used by
      // the file toolbar.
      uploadBegin: (id, path, size, overwrite = false) => (isLocal(id)
        ? invoke('local_fs_upload_begin', { path, size, overwrite })
        : invoke('sftp_upload_begin', { connectionId: id, path, size, overwrite })),
      uploadChunk: (id, uploadId, base64) => (isLocal(id)
        ? invoke('local_fs_upload_chunk', { uploadId, base64 })
        : invoke('sftp_upload_chunk', { connectionId: id, uploadId, base64 })),
      uploadFinish: (id, uploadId) => (isLocal(id)
        ? invoke('local_fs_upload_finish', { uploadId })
        : invoke('sftp_upload_finish', { connectionId: id, uploadId })),
      uploadAbort: (id, uploadId) => (isLocal(id)
        ? invoke('local_fs_upload_abort', { uploadId })
        : invoke('sftp_upload_abort', { connectionId: id, uploadId })),
      upload: uploadFile,
      // Downloads never cross IPC: the backend streams the remote file into
      // the download directory and returns only its path. The caller confirms
      // an overwrite itself, so EEXIST surfaces as a retryable error.
      downloadDir: () => invoke('local_download_dir'),
      download: async (id, remotePath, options = {}) => {
        const dir = await invoke('local_download_dir');
        const result = isLocal(id)
          ? await invoke('local_fs_download', {
            path: remotePath,
            fileName: options.fileName || baseName(remotePath),
            overwrite: !!options.overwrite,
          })
          : await invoke('sftp_download', {
            connectionId: id,
            remotePath,
            fileName: options.fileName || baseName(remotePath),
            overwrite: !!options.overwrite,
          });
        return { localPath: result.localPath, size: result.size, dir: dir.dir };
      },
    },
    transfer: {
      snapshot: () => invoke('transfer_snapshot'),
      subscribe: async (onmessage) => {
        const channel = new IpcChannel(onmessage);
        try {
          await invoke('transfer_subscribe', { channel });
          return channel;
        } catch (error) {
          channel.cleanup();
          throw error;
        }
      },
      settingsGet: () => invoke('transfer_settings_get'),
      settingsSet: (stationDir, quotaBytes) => invoke('transfer_settings_set', {
        stationDir: stationDir ?? null,
        quotaBytes: quotaBytes ?? null,
      }),
      addRemote: (connectionId, paths) => invoke('transfer_add_remote', { connectionId, paths }),
      addLocalNative: (paths) => invoke('transfer_add_local_native', { paths }),
      addLocalVirtual: (paths) => invoke('transfer_add_local_virtual', { paths }),
      stageBegin: (name, size) => invoke('transfer_stage_local_begin', { name, size }),
      stageChunk: (stagingId, base64) => invoke('transfer_stage_local_chunk', { stagingId, base64 }),
      stageFinish: (stagingId) => invoke('transfer_stage_local_finish', { stagingId }),
      stageAbort: (stagingId) => invoke('transfer_stage_local_abort', { stagingId }),
      stageFile: stageLocalFile,
      planSend: (connectionId, targetDir, entryIds) => invoke('transfer_plan_send', { connectionId, targetDir, entryIds }),
      executeSend: (planId, decisions) => invoke('transfer_execute_send', { planId, decisions }),
      cancelJob: (jobId) => invoke('transfer_cancel_job', { jobId }),
      cancelBatch: (batchId) => invoke('transfer_cancel_batch', { batchId }),
      retryFetch: (entryId) => invoke('transfer_retry_fetch', { entryId }),
      removeEntry: (entryId) => invoke('transfer_remove_entry', { entryId }),
      clear: (cancelRunning) => invoke('transfer_clear', { cancelRunning: !!cancelRunning }),
    },
    exec: (id, command, opts = {}) => invoke('exec', { connectionId: id, command, timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes }),
    // M1b-4b: the bridge/CLI owns the approval files; the renderer only lists
    // what is pending and answers one. A decision never deletes the pending
    // request — the bridge does that after it observes the decision.
    approvals: {
      list: () => invoke('approvals_list'),
      decide: (id, allow, reason) => invoke('approvals_decide', {
        id,
        allow: !!allow,
        reason: reason == null ? null : String(reason),
      }),
    },
    // M1b-5b/M1b-6: agent tasks run on the bridge host, which keeps the policy
    // gate and the approval queue. Starting a task is mutating, and so is
    // cancelling one, but a cancel is not an approval decision: the bridge
    // applies the policy itself (read-only refuses, ask does not park it).
    // The page never decides an approval and never opens its own SSH channel.
    agents: {
      start: (request) => invoke('agent_start', { request }),
      cancel: (taskId) => invoke('agent_task_cancel', { taskId: String(taskId) }),
      tasks: (limit) => invoke('agent_tasks_list', { limit: limit ?? 50 }),
      log: (taskId, maxBytes) => invoke('agent_task_log', {
        taskId,
        maxBytes: maxBytes ?? 65536,
      }),
      // Structured events (stage 2) live in the task's events.jsonl. `since` is
      // the `next` of the previous page; the first poll omits it. The answer is
      // { events, next, truncated, available }. Older backends lack the command,
      // so the caller treats an unknown-command rejection as "unsupported".
      events: (taskId, since) => invoke('agent_task_events', {
        taskId: String(taskId),
        since: since == null ? null : Number(since),
      }),
      // Local-only record delete (terminal states); the remote detached dir is
      // cleaned by the backend retention policy. Older backends lack the
      // command, so the caller treats an unknown-command rejection as
      // "unsupported" and keeps the list intact.
      deleteTask: (taskId) => invoke('agent_task_delete', { taskId: String(taskId) }),
    },
    // Agent Profiles live in <data>/agent-profiles.json: a stored identity and
    // default configuration a dispatch can name instead of repeating every
    // field. `save` answers the stored profile (with its generated id and new
    // revision); `remove` answers `false` for an id that is already gone, which
    // is not an error.
    profiles: {
      list: () => invoke('agent_profiles_list'),
      save: (profile) => invoke('agent_profile_save', { profile }),
      remove: (profileId) => invoke('agent_profile_delete', { profileId: String(profileId) }),
    },
    // Custom runtimes live in <data>/agent-runtimes.json. Only the custom list
    // is persisted here; the known CLIs and their capabilities are the backend's
    // descriptor table (`inventory`), and a probe is a backend detection run on
    // the host id. `probeLocal` detects this machine from the same fixed table
    // (no caller command, no general local exec).
    runtimes: {
      list: () => invoke('agent_runtimes_list'),
      // The descriptor table (`builtins` + `runtimes`) is backend-owned: the page
      // renders whatever the backend knows about instead of keeping its own copy.
      inventory: () => invoke('agent_runtimes_inventory'),
      // Detect one host's CLIs. `hostId` is a saved host id/name; the backend
      // resolves a name to its profile id, applies the host/policy gates and
      // audit, then runs its fixed detection scripts. Answers
      // `{hostId, entries}` with `hostId` being the resolved profile id.
      probe: (hostId) => invoke('agent_runtimes_probe', { hostId: String(hostId) }),
      // Detects this machine from the same fixed table; answers `{hostId:
      // "local", entries}`. Gated by the local host switch and policy audit.
      probeLocal: () => invoke('agent_runtimes_probe_local'),
      // Real model list of one runtime on one host (`hostId` is a saved host
      // id/name or `local`; `agent` is `codex`/`pi`/`cursor-agent`/
      // `qoderclicn`). A host name resolves to its profile id; the answer is
      // `{hostId, agent, models: [{id, label, provider?}]}` where `hostId` is
      // that resolved profile id (or `local`). The backend applies the host
      // policy gates and audit, then runs one fixed command and caches
      // nothing; the page owns the 30-minute cache keyed by `host|agent`.
      models: (hostId, agent) =>
        invoke('agent_runtime_models', { hostId: String(hostId), agent: String(agent) }),
      save: (runtime) => invoke('agent_runtime_save', { runtime }),
      remove: (id) => invoke('agent_runtime_delete', { runtimeId: String(id) }),
    },
    terminal: {
      open: openTerminal,
      write: (terminalId, data) => invoke('terminal_write', { terminalId, data }),
      resize: (terminalId, cols, rows) => invoke('terminal_resize', { terminalId, cols, rows }),
      // Idempotent on the backend, so a dropped transport or a pane that never
      // opened can be closed without a separate existence check.
      close: (terminalId) => invoke('terminal_close', { terminalId }),
      closeAll: () => invoke('terminal_close_all'),
    },
    localTerminal: {
      open: openLocalTerminal,
    },
    forward: {
      list: listForwards,
      // Start one saved definition by id. The backend owns the per-kind flow:
      // local/remote/dynamic all go through forward_start, which is idempotent
      // for an already active row.
      start: (id, fid) => invoke('forward_start', { connectionId: id, forwardId: fid }),
      add: async (id, definition) => {
        const forwards = await listForwards(id);
        const withId = { ...definition, id: definition.id || `fwd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
        await saveForwards(id, [...forwards, withId]);
        try {
          return await startForward(id, withId);
        } catch (error) {
          // The definition is saved before the start so forward_start can
          // validate the persisted value. A failed start must not leave that
          // half-created row behind: roll it back (best effort) and keep the
          // original start error, which the form/row localizes.
          try { await saveForwards(id, forwards); } catch { /* keep the original error */ }
          throw error;
        }
      },
      stop: (id, fid) => invoke('tunnel_stop', { tunnelId: fid }),
      restart: (id, fid) => startForward(id, { id: fid }),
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
          } catch (error) { failed.push(failure(forward.id, error)); }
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
      minimize: () => invoke('window_minimize'),
      toggleMaximize: () => invoke('window_toggle_maximize'),
      close: () => invoke('window_close'),
    },
    agentService: {
      status: () => invoke('agent_service_status'),
      start: () => invoke('agent_service_start'),
      stop: () => invoke('agent_service_stop'),
    },
    on: (event, handler) => listenEvent(event, handler),
  };
  window.api = Object.freeze(api);
  // Shared by files.js for base64 reads; the api facade stays frozen.
  window.SrsBase64 = Object.freeze({ decode: decodeBase64 });
})();
